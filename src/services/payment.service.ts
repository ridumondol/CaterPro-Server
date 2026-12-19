import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import type {
  BookingRepository,
  TransactionRepository,
} from "../domain/repositories.js";
import type {
  PaymentService,
  PaymentGateway,
  PaymentInitiationResult,
  PaymentVerificationResult,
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

export class BookingPaymentService implements PaymentService {
  constructor(
    private readonly bookings: BookingRepository,
    private readonly transactions: TransactionRepository,
    private readonly gateway: PaymentGateway
  ) {}

  async initiate(actor: AuthenticatedUser, bookingId: string): Promise<PaymentInitiationResult> {
    if (actor.role !== "customer") {
      throw new AppError(403, "Only the booking owner can initiate payment", "FORBIDDEN");
    }

    const booking = await this.bookings.findById(bookingId);
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.customerId !== actor.id) {
      throw new AppError(403, "Access denied: you do not own this booking", "FORBIDDEN_OWNERSHIP");
    }
    if (booking.status !== "Completed") {
      throw new AppError(
        409,
        "Payment is available only after the event is marked Completed",
        "PAYMENT_NOT_AVAILABLE"
      );
    }
    if (booking.paymentStatus === "Paid" || booking.paymentStatus === "Refunded") {
      throw new AppError(409, "This booking has already been settled", "DUPLICATE_PAYMENT");
    }

    const pending = await this.transactions.findPendingForBooking(String(booking._id));
    if (pending?.gatewayUrl) {
      return {
        transaction: pending,
        booking,
        gatewayUrl: pending.gatewayUrl,
        reused: true,
      };
    }
    if (pending) await this.transactions.markFailed(String(pending._id), "Payment session expired");
    if (!this.gateway.isConfigured()) {
      throw new AppError(503, "Online payment is not configured for this environment", "PAYMENT_NOT_CONFIGURED");
    }

    const transactionId = newTransactionId(booking.bookingCode);
    const origin = clientOrigin();
    const callbackBase = `${origin}/api/payments/return`;
    const transaction = await this.transactions.create({
      transactionId,
      bookingId: String(booking._id),
      bookingCode: booking.bookingCode,
      customerId: booking.customerId,
      managerId: booking.managerId,
      amount: booking.totalAmount,
      currency: "BDT",
      paymentMethod: "SSLCommerz",
      status: "Pending",
      gatewaySessionKey: null,
      gatewayUrl: null,
      failureReason: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      paidAt: null,
    });

    try {
      const session = await this.gateway.initiate({
        transactionId,
        amount: booking.totalAmount,
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        customerPhone: null,
        productName: booking.packageName,
        successUrl: `${callbackBase}?payment=success&tran_id=${encodeURIComponent(transactionId)}`,
        failUrl: `${callbackBase}?payment=failed&tran_id=${encodeURIComponent(transactionId)}`,
        cancelUrl: `${callbackBase}?payment=cancelled&tran_id=${encodeURIComponent(transactionId)}`,
        ipnUrl: `${env.serverPublicUrl.replace(/\/+$/, "")}/api/v1/payments/sslcommerz/ipn`,
      });
      const updated = await this.transactions.attachGatewaySession(
        String(transaction._id),
        session.sessionKey ?? null,
        session.gatewayUrl
      );
      await this.bookings.setPayment(String(booking._id), "Pending", transactionId);
      return {
        transaction: updated ?? { ...transaction, gatewayUrl: session.gatewayUrl },
        booking,
        gatewayUrl: session.gatewayUrl,
        reused: false,
      };
    } catch (error) {
      await this.transactions.markFailed(String(transaction._id), "Gateway initiation failed");
      await this.bookings.setPayment(String(booking._id), "Failed", transactionId);
      throw error;
    }
  }

  async verify(
    actor: AuthenticatedUser,
    transactionId: string,
    valId?: string
  ): Promise<PaymentVerificationResult> {
    if (actor.role !== "customer") {
      throw new AppError(403, "Only customers can verify payments", "FORBIDDEN");
    }
    const transaction = await this.ipnStorage(() =>
      this.transactions.findByTransactionId(transactionId)
    );
    if (!transaction || transaction.customerId !== actor.id) {
      throw new AppError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    }
    const booking = await this.ipnStorage(() => this.bookings.findById(transaction.bookingId));
    if (!booking || booking.customerId !== actor.id) {
      throw new AppError(404, "Payment not found", "PAYMENT_NOT_FOUND");
    }
    if (transaction.status === "Paid" && booking.paymentStatus === "Paid") {
      return { transaction, booking, alreadyPaid: true };
    }

    let validationId = valId ?? transaction.valId ?? null;
    if (!validationId) {
      const queried = await this.gateway.queryTransaction(transaction.transactionId);
      if (!queried?.valId) {
        throw new AppError(400, "Payment validation ID is required", "VALIDATION_ID_REQUIRED");
      }
      validationId = queried.valId;
    }
    return this.finalize(transaction, booking, validationId, true);
  }

  async handleIpn(payload: Record<string, unknown>): Promise<PaymentVerificationResult> {
    const transactionId =
      typeof payload.tran_id === "string" ? payload.tran_id.trim() : "";
    const valId = typeof payload.val_id === "string" ? payload.val_id.trim() : "";
    if (!transactionId || !valId) {
      throw new AppError(400, "Invalid payment gateway callback", "INVALID_IPN_PAYLOAD");
    }
    const transaction = await this.ipnStorage(() =>
      this.transactions.findByTransactionId(transactionId)
    );
    if (!transaction) throw new AppError(404, "Transaction not found", "TRANSACTION_NOT_FOUND");
    if (transaction.status === "Paid") {
      const booking = await this.ipnStorage(() => this.bookings.findById(transaction.bookingId));
      return this.ensureIpnBookingPaid(transaction, booking);
    }
    const booking = await this.ipnStorage(() => this.bookings.findById(transaction.bookingId));
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return this.finalize(transaction, booking, valId, true);
  }

  private async ipnStorage<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, "Payment storage is unavailable", "PAYMENT_STORAGE_UNAVAILABLE");
    }
  }

  private async ensureIpnBookingPaid(
    transaction: TransactionDocument,
    booking: Awaited<ReturnType<BookingRepository["findById"]>>
  ): Promise<PaymentVerificationResult> {
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (booking.paymentStatus === "Paid") return { transaction, booking, alreadyPaid: true };

    const repaired = await this.ipnStorage(() =>
      this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId)
    );
    if (!repaired) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return { transaction, booking: repaired, alreadyPaid: true };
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

    const paid = await this.ipnStorage(() =>
      this.transactions.markPaid(String(transaction._id), valId)
    );
    if (!paid) {
      const current = await this.ipnStorage(() =>
        this.transactions.findById(String(transaction._id))
      );
      if (current?.status === "Paid") {
        const currentBooking = await this.ipnStorage(() =>
          this.bookings.findById(transaction.bookingId)
        );
        return this.ensureIpnBookingPaid(current, currentBooking);
      }
      throw new AppError(409, "Payment was already processed", "DUPLICATE_PAYMENT");
    }
    const updatedBooking = await this.ipnStorage(() =>
      this.bookings.setPayment(String(booking._id), "Paid", transaction.transactionId)
    );
    if (!updatedBooking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    return {
      transaction: paid,
      booking: updatedBooking ?? booking,
      alreadyPaid: false,
    };
  }
}
