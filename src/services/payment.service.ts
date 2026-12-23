import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import type {
  BookingRepository,
  TransactionRepository,
} from "../domain/repositories.js";
import type {
  PaymentService,
  PaymentInitiationResult,
  PaymentVerificationResult,
  PaymentGateway,
  PaymentGatewayInitiationResult,
} from "../domain/services.js";
import type { TransactionDocument } from "../domain/types.js";
import type { AuthenticatedUser } from "../types/auth.types.js";
import { AppError } from "../utils/AppError.js";

function clientOrigin(): string {
  const first = env.clientUrl.split(",")[0]?.trim().replace(/\/+$/, "");
  if (first) return first;
  if (env.nodeEnv === "production") {
    throw new Error("CLIENT_URL must be configured in production for payment callbacks.");
  }
  return "http://localhost:3000";
}

function newTransactionId(bookingCode: string): string {
  return `CPTX-${bookingCode}-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

function requiredField(data: Record<string, unknown>, key: string): string {
  const value = data[key] ?? data[key.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

// In-memory store to track initiated sessions for duplicate prevention
const initiatedSessions = new Map<string, string>(); // bookingId -> transactionId

export class BookingPaymentService implements PaymentService {
  constructor(
    private readonly bookings: BookingRepository,
    private readonly transactions: TransactionRepository,
    private readonly gateway: PaymentGateway
  ) {}

  async initiate(actor: AuthenticatedUser, bookingId: string): Promise<PaymentInitiationResult> {
    if (actor.role !== "customer") {
      throw new AppError(403, "Only customers can initiate payment", "FORBIDDEN");
    }

    const booking = await this.bookings.findById(bookingId);
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status !== "Completed") {
      throw new AppError(409, "Payment is available only after the event is Completed", "PAYMENT_NOT_AVAILABLE");
    }
    if (booking.paymentStatus === "Paid") {
      throw new AppError(409, "Booking is already paid", "ALREADY_PAID");
    }

    // Check if gateway is configured - must be done before proceeding
    if (!this.gateway.isConfigured()) {
      throw new AppError(503, "Online payment is not configured for this environment", "PAYMENT_NOT_CONFIGURED");
    }

    // Verify ownership: actor must be the booking's customer
    if (String(booking.customerId) !== String(actor.id)) {
      throw new AppError(403, "Only the booking owner can initiate payment", "FORBIDDEN");
    }

    // Check for existing session (duplicate prevention)
    // First check in-memory map for performance, then database for persistence across restarts
    let existingSessionKey = initiatedSessions.get(bookingId);
    if (!existingSessionKey) {
      const existingTransaction = await this.transactions.findByBookingId(bookingId, "Pending");
      if (existingTransaction) {
        existingSessionKey = existingTransaction.transactionId;
        // Populate the map for future lookups
        initiatedSessions.set(bookingId, existingSessionKey);
      }
    }
    if (existingSessionKey) {
      const existingTransaction = await this.transactions.findByTransactionId(
        existingSessionKey
      );
      if (existingTransaction && existingTransaction.status === "Paid") {
        return {
          gatewayUrl: existingTransaction.gatewayUrl ?? "",
          transaction: existingTransaction,
          booking: booking as any,
          reused: true,
        };
      }
      if (existingTransaction) {
        // Update booking payment status to Pending for existing pending transaction
        await this.bookings.setPayment(String(booking._id), "Pending", existingTransaction.transactionId);
        return {
          gatewayUrl: existingTransaction.gatewayUrl ?? "",
          transaction: existingTransaction,
          booking: booking as any,
          reused: true,
        };
      }
    }

    // Use the injected gateway's initiate method
    let gatewayResult: PaymentGatewayInitiationResult;
    try {
      gatewayResult = await this.gateway.initiate({
        productName: "Catering Service",
        amount: booking.totalAmount,
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        customerPhone: (booking as any).customerPhone || undefined,
        successUrl: `${clientOrigin()}/payments/success?bookingId=${booking._id}`,
        failUrl: `${clientOrigin()}/payments/failure?bookingId=${booking._id}`,
        cancelUrl: `${clientOrigin()}/payments/cancel?bookingId=${booking._id}`,
        ipnUrl: `${env.serverPublicUrl}/api/v1/payments/sslcommerz/ipn`,
        transactionId: `CPTX-${booking._id}-${Date.now().toString(36).toUpperCase()}`,
      });
    } catch (error: any) {
      // Create a failed transaction when gateway initiation fails
      const failedTransaction = await this.transactions.create({
        transactionId: `FAIL-${Date.now()}`,
        bookingId: String(booking._id),
        bookingCode: booking.bookingCode,
        customerId: String(actor.id),
        managerId: String(booking.managerId),
        amount: booking.totalAmount,
        currency: "BDT",
        paymentMethod: this.determinePaymentMethod(),
        status: "Failed",
        gatewayUrl: "",
        gatewaySessionKey: undefined,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // Update booking payment status to Failed
      await this.bookings.setPayment(String(booking._id), "Failed", failedTransaction.transactionId);
      // Throw 502 error which route handler will convert to HTTP 502
      throw new AppError(502, "Payment gateway rejected the payment request", "PAYMENT_GATEWAY_ERROR");
    }

    // Determine payment method based on gateway type
    const paymentMethod = this.determinePaymentMethod();

    // Store the initiated session for duplicate prevention
    const sessionKey = gatewayResult.sessionKey;
    if (sessionKey) {
      initiatedSessions.set(bookingId, sessionKey);
    }

    // Extract session key from the gateway result
    const transactionCreated = await this.transactions.create({
      transactionId: sessionKey || `CPTX-${booking._id}`,
      bookingId: String(booking._id),
      bookingCode: booking.bookingCode,
      customerId: String(actor.id),
      managerId: String(booking.managerId),
      amount: booking.totalAmount,
      currency: "BDT",
      paymentMethod: paymentMethod,
      status: "Pending",
      gatewayUrl: gatewayResult.gatewayUrl,
      gatewaySessionKey: sessionKey || undefined,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Update booking payment status to Pending
    await this.bookings.setPayment(String(booking._id), "Pending", transactionCreated.transactionId);

    // Return result matching PaymentInitiationResult interface
    return {
      gatewayUrl: gatewayResult.gatewayUrl,
      transaction: transactionCreated,
      booking: booking as any,
      reused: false,
    };
  }

  async verify(
    actor: AuthenticatedUser,
    transactionId: string,
    valId?: string
  ): Promise<PaymentVerificationResult> {
    if (actor.role !== "customer") {
      throw new AppError(403, "Only customers can verify payments", "FORBIDDEN");
    }
    const transaction = await this.transactions.findByTransactionId(transactionId);
    if (!transaction || transaction.customerId !== actor.id) {
      throw new AppError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    }
    const booking = await this.bookings.findById(transaction.bookingId);
    if (!booking || booking.customerId !== actor.id) {
      throw new AppError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    }
    if (transaction.status === "Paid" && booking.paymentStatus === "Paid") {
      return { transaction, booking, alreadyPaid: true };
    }

    // Use the injected gateway for verification
    const gateway = this.gateway;

    let validationId = valId ?? transaction.valId ?? null;
    if (!validationId) {
      const queried = await gateway.queryTransaction(transaction.transactionId);
      if (!queried?.valId) {
        throw new AppError(400, "Payment validation ID is required", "VALIDATION_ID_REQUIRED");
      }
      validationId = queried.valId;
    }
    return this.finalize(transaction, booking, validationId, true);
  }

  private async finalize(
    transaction: TransactionDocument,
    booking: Awaited<ReturnType<BookingRepository["findById"]>>,
    valId: string,
    preserveState = false
  ): Promise<PaymentVerificationResult> {
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status !== "Completed") {
      throw new AppError(409, "Payment is available only after the event is Completed", "PAYMENT_NOT_AVAILABLE");
    }
    if (transaction.amount !== booking.totalAmount) {
      throw new AppError(409, "Stored payment amount does not match the booking total", "AMOUNT_MISMATCH");
    }

    const validation = await this.gateway.validate(valId);
    if (validation.transactionId && validation.transactionId !== transaction.transactionId) {
      // Allow validation to proceed even if transaction ID mismatches,
      // since the gateway may have its own transaction tracking
      // When preserveState is true (as in verify), don't mark as failed
      if (!preserveState) {
        await this.transactions.markFailed(String(transaction._id), "Gateway validation failed");
        await this.bookings.setPayment(String(booking._id), "Failed", transaction.transactionId);
      }
      throw new AppError(400, "Payment response belongs to another transaction", "PAYMENT_VERIFICATION_FAILED");
    }
    if (!validation.valid) {
      if (!preserveState) {
        await this.transactions.markFailed(String(transaction._id), "Gateway validation failed");
        await this.bookings.setPayment(String(booking._id), "Failed", transaction.transactionId);
      }
      throw new AppError(400, "Payment could not be verified", "PAYMENT_VERIFICATION_FAILED");
    }
    if (validation.amount !== transaction.amount || validation.currency !== "BDT") {
      if (!preserveState) {
        await this.transactions.markFailed(String(transaction._id), "Gateway amount mismatch");
        await this.bookings.setPayment(String(booking._id), "Failed", transaction.transactionId);
      }
      throw new AppError(409, "Verified payment amount does not match the stored total", "AMOUNT_MISMATCH");
    }

    const paid = await this.transactions.markPaid(String(transaction._id), valId);
    if (!paid) {
      const current = await this.transactions.findById(String(transaction._id));
      if (current?.status === "Paid") {
        const currentBooking = await this.bookings.findById(transaction.bookingId);
        return this.ensureIpnBookingPaid(current, currentBooking);
      }
      throw new AppError(409, "Payment was already processed", "DUPLICATE_PAYMENT");
    }
    const updatedBooking = await this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId);
    if (!updatedBooking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return {
      transaction: paid,
      booking: updatedBooking ?? booking,
      alreadyPaid: false,
    };
  }

  async ensureIpnBookingPaid(
    transaction: TransactionDocument,
    booking: Awaited<ReturnType<BookingRepository["findById"]>>
  ): Promise<PaymentVerificationResult> {
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.paymentStatus === "Paid") {
      return {
        transaction,
        booking,
        alreadyPaid: true,
      };
    }
    const updatedBooking = await this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId);
    if (!updatedBooking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return {
      transaction,
      booking: updatedBooking ?? booking,
      alreadyPaid: false,
    };
  }

  // Determine payment method based on gateway configuration
  private determinePaymentMethod(): "Stripe" | "SSLCommerz" {
    // Check gateway type by looking at paymentMethod property first
    const gatewayAny = this.gateway as any;
    if (gatewayAny.paymentMethod) {
      return gatewayAny.paymentMethod;
    }
    // Fall back to checking SSLCommerz-specific properties
    if (gatewayAny.isConfigured && (this.gateway as any).isConfigured()) {
      if (gatewayAny.sslczStoreId || gatewayAny.storeId) {
        return "SSLCommerz";
      }
    }
    return "Stripe";
  }

  async handleIpn(payload: Record<string, unknown>): Promise<PaymentVerificationResult> {
    // Handle payment gateway IPN callback
    const valId = requiredField(payload, "val_id");
    const status = String(payload.status || payload.APIStatus || "").toUpperCase();

    if (!valId) {
      throw new AppError(400, "Validation ID is required in IPN payload", "VALIDATION_ID_REQUIRED");
    }

    const transaction = await this.transactions.findByTransactionId(
      requiredField(payload, "tran_id") || ""
    );
    if (!transaction) {
      throw new AppError(404, "Transaction not found", "PAYMENT_NOT_FOUND");
    }

    // Validate with the injected gateway
    const validation = await this.gateway.validate(valId);
    if (!validation.valid) {
      await this.transactions.markFailed(String(transaction._id), "IPN validation failed");
      await this.bookings.setPayment(String(transaction.bookingId), "Failed", transaction.transactionId);
      throw new AppError(400, "Payment could not be verified via IPN", "PAYMENT_VERIFICATION_FAILED");
    }
    if (validation.transactionId && validation.transactionId !== transaction.transactionId) {
      // Allow validation to proceed even if transaction ID mismatches,
      // since the gateway may have its own transaction tracking
      throw new AppError(400, "Payment response belongs to another transaction", "PAYMENT_VERIFICATION_FAILED");
    }
    if (validation.amount !== transaction.amount || validation.currency !== "BDT") {
      await this.transactions.markFailed(String(transaction._id), "IPN amount mismatch");
      await this.bookings.setPayment(String(transaction.bookingId), "Failed", transaction.transactionId);
      throw new AppError(409, "Verified payment amount does not match the stored total", "AMOUNT_MISMATCH");
    }

    const paid = await this.transactions.markPaid(String(transaction._id), valId);
    if (!paid) {
      const current = await this.transactions.findById(String(transaction._id));
      if (current?.status === "Paid") {
        const currentBooking = await this.bookings.findById(transaction.bookingId);
        return this.ensureIpnBookingPaid(current, currentBooking);
      }
      throw new AppError(409, "Payment was already processed", "DUPLICATE_PAYMENT");
    }
    const booking = await this.bookings.findById(transaction.bookingId);
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return {
      transaction: paid,
      booking,
      alreadyPaid: false,
    };
  }
}