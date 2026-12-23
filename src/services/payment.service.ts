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

    const existingTransaction = await this.transactions.findByBookingId(bookingId, "Pending");
    if (existingTransaction) {
      return {
        gatewayUrl: existingTransaction.gatewayUrl ?? "",
        transaction: existingTransaction,
        booking: booking as any,
        reused: true,
      };
    }

    const transactionId = `CPTX-${booking._id}-${Date.now().toString(36).toUpperCase()}`;
    const reserved = await this.bookings.reservePayment(
      String(booking._id),
      transactionId
    );
    if (!reserved) {
      const currentBooking = await this.bookings.findById(bookingId);
      if (!currentBooking) {
        throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      }
      if (currentBooking.paymentStatus === "Paid") {
        throw new AppError(409, "Booking is already paid", "ALREADY_PAID");
      }
      const pendingTransaction = await this.transactions.findByBookingId(
        bookingId,
        "Pending"
      );
      if (pendingTransaction) {
        return {
          gatewayUrl: pendingTransaction.gatewayUrl ?? "",
          transaction: pendingTransaction,
          booking: currentBooking as any,
          reused: true,
        };
      }
      throw new AppError(
        409,
        "Another payment initiation is already in progress",
        "PAYMENT_INITIATION_IN_PROGRESS"
      );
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
        transactionId,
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
        paymentMethod: "SSLCommerz",
        status: "Failed",
        gatewayUrl: "",
        gatewaySessionKey: undefined,
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // Update booking payment status to Failed
      await this.bookings.setPayment(String(booking._id), "Failed", failedTransaction.transactionId);
      // Throw 502 error which route handler will convert to HTTP 502
      throw new AppError(502, "Payment gateway rejected the payment request", "PAYMENT_GATEWAY_ERROR");
    }

    const sessionKey = gatewayResult.sessionKey;

    const transactionCreated = await this.transactions.create({
      transactionId,
      bookingId: String(booking._id),
      bookingCode: booking.bookingCode,
      customerId: String(actor.id),
      managerId: String(booking.managerId),
      amount: booking.totalAmount,
      currency: "BDT",
      paymentMethod: "SSLCommerz",
      status: "Pending",
      gatewayUrl: gatewayResult.gatewayUrl,
      gatewaySessionKey: sessionKey || undefined,
      failureReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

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

    let paid: TransactionDocument | null;
    try {
      paid = await this.transactions.markPaid(String(transaction._id), valId);
    } catch {
      throw new AppError(503, "Payment processing is temporarily unavailable", "PAYMENT_TEMPORARY_FAILURE");
    }
    if (!paid) {
      const current = await this.transactions.findById(String(transaction._id));
      if (current?.status === "Paid") {
        const currentBooking = await this.bookings.findById(transaction.bookingId);
        return this.ensureIpnBookingPaid(current, currentBooking);
      }
      throw new AppError(409, "Payment was already processed", "DUPLICATE_PAYMENT");
    }
    let updatedBooking: Awaited<ReturnType<BookingRepository["setPayment"]>>;
    try {
      updatedBooking = await this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId);
    } catch {
      throw new AppError(503, "Payment processing is temporarily unavailable", "PAYMENT_TEMPORARY_FAILURE");
    }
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
    if (booking.status !== "Completed") {
      throw new AppError(409, "Payment is available only after the event is Completed", "PAYMENT_NOT_AVAILABLE");
    }
    if (transaction.amount !== booking.totalAmount) {
      throw new AppError(409, "Stored payment amount does not match the booking total", "AMOUNT_MISMATCH");
    }
    if (booking.paymentStatus === "Paid") {
      return {
        transaction,
        booking,
        alreadyPaid: true,
      };
    }
    let updatedBooking: Awaited<ReturnType<BookingRepository["setPayment"]>>;
    try {
      updatedBooking = await this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId);
    } catch {
      throw new AppError(503, "Payment processing is temporarily unavailable", "PAYMENT_TEMPORARY_FAILURE");
    }
    if (!updatedBooking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return {
      transaction,
      booking: updatedBooking ?? booking,
      alreadyPaid: false,
    };
  }

  async handleIpn(payload: Record<string, unknown>): Promise<PaymentVerificationResult> {
    const valId = requiredField(payload, "val_id");

    if (!valId) {
      throw new AppError(400, "Validation ID is required in IPN payload", "VALIDATION_ID_REQUIRED");
    }

    const transaction = await this.transactions.findByTransactionId(
      requiredField(payload, "tran_id") || ""
    );
    if (!transaction) {
      throw new AppError(404, "Transaction not found", "PAYMENT_NOT_FOUND");
    }

    const booking = await this.bookings.findById(transaction.bookingId);
    if (transaction.status === "Paid") {
      return this.ensureIpnBookingPaid(transaction, booking);
    }
    return this.finalize(transaction, booking, valId, true);
  }
}