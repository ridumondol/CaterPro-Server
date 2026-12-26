import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import type {
  BookingRepository,
  TransactionRepository,
} from "../domain/repositories.js";
import type {
  PaymentGateway,
  PaymentGatewayInfo,
  PaymentGatewayInitiationResult,
  PaymentInitiationResult,
  PaymentMethod,
  PaymentService,
  PaymentVerificationResult,
  PaymentWebhookResult,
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

type PaymentOutcome = "success" | "failure" | "cancel";

function paymentReturnUrl(
  origin: string,
  outcome: PaymentOutcome,
  bookingId: string,
  method: PaymentMethod,
  transactionId: string
): string {
  const query = new URLSearchParams({
    payment: outcome,
    bookingId,
    gateway: method,
    tran_id: transactionId,
  });
  const base = `${origin}/api/payments/return?${query.toString()}`;
  if (outcome === "success" && method === "Stripe") {
    // Stripe replaces this literal placeholder when redirecting the customer.
    return `${base}&session_id={CHECKOUT_SESSION_ID}`;
  }
  return base;
}

function requiredField(data: Record<string, unknown>, key: string): string {
  const value = data[key] ?? data[key.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function stripeWebhookTransactionId(session: Record<string, unknown>): string {
  const direct = requiredField(session, "client_reference_id");
  if (direct) return direct;
  const metadata = session.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>).transactionId;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

type GatewayCollection = Partial<Record<PaymentMethod, PaymentGateway>>;

const PAYABLE_BOOKING_STATUSES = new Set([
  "Confirmed",
  "Preparation",
  "In Progress",
  "Completed",
]);

function isPaymentEligibleStatus(status: string): boolean {
  return PAYABLE_BOOKING_STATUSES.has(status);
}

function isSingleGateway(value: PaymentGateway | GatewayCollection): value is PaymentGateway {
  return typeof (value as PaymentGateway).initiate === "function";
}

function gatewayMethod(gateway: PaymentGateway): PaymentMethod | null {
  if (gateway.method === "Stripe" || gateway.method === "SSLCommerz") return gateway.method;
  const legacy = (gateway as unknown as { paymentMethod?: unknown }).paymentMethod;
  return legacy === "Stripe" || legacy === "SSLCommerz" ? legacy : null;
}

const GATEWAY_DEFINITIONS: Array<{
  method: PaymentMethod;
  name: string;
  description: string;
}> = [
  {
    method: "SSLCommerz",
    name: "SSLCommerz",
    description: "Cards, mobile banking and internet banking in BDT via SSLCommerz secure checkout.",
  },
  {
    method: "Stripe",
    name: "Stripe",
    description: "Visa, Mastercard and American Express in BDT via Stripe Checkout.",
  },
];

export class BookingPaymentService implements PaymentService {
  private readonly gateways: GatewayCollection;

  constructor(
    private readonly bookings: BookingRepository,
    private readonly transactions: TransactionRepository,
    gateways: PaymentGateway | GatewayCollection,
    defaultMethod: PaymentMethod = "SSLCommerz"
  ) {
    if (isSingleGateway(gateways)) {
      const method = gatewayMethod(gateways) ?? defaultMethod;
      this.gateways = { [method]: gateways };
    } else {
      this.gateways = { ...gateways };
    }
  }

  listGateways(): PaymentGatewayInfo[] {
    return GATEWAY_DEFINITIONS.map((definition) => ({
      ...definition,
      available: Boolean(this.gateways[definition.method]?.isConfigured()),
    }));
  }

  private defaultConfiguredMethod(): PaymentMethod {
    for (const method of ["SSLCommerz", "Stripe"] as const) {
      if (this.gateways[method]?.isConfigured()) return method;
    }
    return "SSLCommerz";
  }

  private resolveGateway(method: PaymentMethod): PaymentGateway {
    const gateway = this.gateways[method];
    if (!gateway || !gateway.isConfigured()) {
      throw new AppError(
        503,
        `Online payment via ${method} is not configured for this environment`,
        "PAYMENT_NOT_CONFIGURED"
      );
    }
    return gateway;
  }

  async initiate(
    actor: AuthenticatedUser,
    bookingId: string,
    requestedMethod?: PaymentMethod
  ): Promise<PaymentInitiationResult> {
    if (actor.role !== "customer") {
      throw new AppError(403, "Only customers can initiate payment", "FORBIDDEN");
    }

    const booking = await this.bookings.findById(bookingId);
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (!isPaymentEligibleStatus(booking.status)) {
      throw new AppError(409, "Payment is available only after the booking is Confirmed", "PAYMENT_NOT_AVAILABLE");
    }
    if (booking.paymentStatus === "Paid") {
      throw new AppError(409, "Booking is already paid", "ALREADY_PAID");
    }
    if (booking.paymentStatus === "Refunded") {
      throw new AppError(409, "Refunded bookings cannot be paid again", "PAYMENT_NOT_AVAILABLE");
    }

    // Verify ownership: actor must be the booking's customer
    if (String(booking.customerId) !== String(actor.id)) {
      throw new AppError(403, "Only the booking owner can initiate payment", "FORBIDDEN");
    }

    // Resolve the requested/default gateway before inspecting pending attempts so
    // the returned checkout always belongs to the gateway the customer selected.
    const method = requestedMethod ?? this.defaultConfiguredMethod();
    const gateway = this.resolveGateway(method);

    const existingTransaction = await this.transactions.findPendingForBooking(bookingId);
    if (existingTransaction) {
      const existingUrl =
        typeof existingTransaction.gatewayUrl === "string"
          ? existingTransaction.gatewayUrl.trim()
          : "";

      if (!existingUrl && booking.paymentStatus === "Pending") {
        throw new AppError(
          409,
          "Another payment initiation is already in progress",
          "PAYMENT_INITIATION_IN_PROGRESS"
        );
      }

      if (existingTransaction.paymentMethod === method && existingUrl) {
        return {
          gatewayUrl: existingUrl,
          transaction: existingTransaction,
          booking: booking as any,
          reused: true,
        };
      }

      // Supersede an abandoned or other-gateway pending attempt before creating
      // a fresh attempt for the requested gateway.
      await this.transactions.markFailed(
        String(existingTransaction._id),
        "Superseded by a new payment attempt"
      );
      if (booking.paymentStatus === "Pending") {
        await this.bookings.setPayment(
          String(booking._id),
          "Failed",
          existingTransaction.transactionId
        );
      }
    } else if (booking.paymentStatus === "Pending") {
      // A previous failed initiation left the booking reserved without a pending
      // transaction. Release it so the customer can retry.
      await this.bookings.setPayment(String(booking._id), "Failed", null);
    }

    const transactionId = newTransactionId(booking.bookingCode);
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
      const pendingTransaction = await this.transactions.findPendingForBooking(bookingId);
      if (
        pendingTransaction &&
        pendingTransaction.paymentMethod === method &&
        typeof pendingTransaction.gatewayUrl === "string" &&
        pendingTransaction.gatewayUrl.trim()
      ) {
        return {
          gatewayUrl: pendingTransaction.gatewayUrl.trim(),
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

    let transaction: TransactionDocument;
    try {
      transaction = await this.transactions.create({
        transactionId,
        bookingId: String(booking._id),
        bookingCode: booking.bookingCode,
        customerId: String(actor.id),
        customerName: booking.customerName,
        managerId: String(booking.managerId),
        amount: booking.totalAmount,
        currency: "BDT",
        paymentMethod: method,
        status: "Pending",
        gatewayUrl: "",
        gatewaySessionKey: undefined,
        failureReason: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    } catch (error) {
      await this.bookings
        .setPayment(String(booking._id), "Failed", null)
        .catch(() => null);
      throw error;
    }

    const origin = clientOrigin();
    const successUrl = paymentReturnUrl(
      origin,
      "success",
      String(booking._id),
      method,
      transactionId
    );
    const failUrl = paymentReturnUrl(
      origin,
      "failure",
      String(booking._id),
      method,
      transactionId
    );
    const cancelUrl = paymentReturnUrl(
      origin,
      "cancel",
      String(booking._id),
      method,
      transactionId
    );
    const ipnUrl =
      method === "Stripe"
        ? `${env.serverPublicUrl}/api/v1/payments/stripe/webhook`
        : `${env.serverPublicUrl}/api/v1/payments/sslcommerz/ipn`;

    let gatewayResult: PaymentGatewayInitiationResult;
    try {
      gatewayResult = await gateway.initiate({
        productName: "Catering Service",
        amount: booking.totalAmount,
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        customerPhone: (booking as any).customerPhone || undefined,
        successUrl,
        failUrl,
        cancelUrl,
        ipnUrl,
        transactionId,
      });
      if (
        !gatewayResult.gatewayUrl ||
        !/^https?:\/\//i.test(gatewayResult.gatewayUrl)
      ) {
        throw new AppError(
          502,
          "Payment gateway rejected the payment request",
          "PAYMENT_GATEWAY_ERROR"
        );
      }
    } catch {
      await this.transactions
        .markFailed(
          String(transaction._id),
          "Payment gateway rejected the payment request"
        )
        .catch(() => null);
      await this.bookings
        .setPayment(String(booking._id), "Failed", transaction.transactionId)
        .catch(() => null);
      throw new AppError(
        502,
        "Payment gateway rejected the payment request",
        "PAYMENT_GATEWAY_ERROR"
      );
    }

    const sessionKey = gatewayResult.sessionKey ?? null;
    const attached = await this.transactions.attachGatewaySession(
      String(transaction._id),
      sessionKey,
      gatewayResult.gatewayUrl
    );
    const updatedTransaction: TransactionDocument = attached ?? {
      ...transaction,
      gatewayUrl: gatewayResult.gatewayUrl,
      gatewaySessionKey: sessionKey ?? undefined,
    };
    const updatedBooking = (await this.bookings.findById(bookingId)) ?? booking;

    return {
      gatewayUrl: gatewayResult.gatewayUrl,
      transaction: updatedTransaction,
      booking: updatedBooking as any,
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

    // Use the gateway that created this transaction, not the default one.
    const gateway = this.resolveGateway(transaction.paymentMethod);

    let validationId = valId ?? transaction.valId ?? null;
    if (!validationId) {
      const queried = await gateway.queryTransaction(transaction.transactionId);
      if (!queried?.valId) {
        throw new AppError(400, "Payment validation ID is required", "VALIDATION_ID_REQUIRED");
      }
      validationId = queried.valId;
    }
    return this.finalize(transaction, booking, validationId, true, gateway);
  }

  private async finalize(
    transaction: TransactionDocument,
    booking: Awaited<ReturnType<BookingRepository["findById"]>>,
    valId: string,
    preserveState: boolean,
    gateway: PaymentGateway
  ): Promise<PaymentVerificationResult> {
    if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    if (!isPaymentEligibleStatus(booking.status)) {
      throw new AppError(409, "Payment is available only after the booking is Confirmed", "PAYMENT_NOT_AVAILABLE");
    }
    if (transaction.amount !== booking.totalAmount) {
      throw new AppError(409, "Stored payment amount does not match the booking total", "AMOUNT_MISMATCH");
    }

    const validation = await gateway.validate(valId);
    if (!validation.valid) {
      if (!preserveState) {
        await this.transactions.markFailed(String(transaction._id), "Gateway validation failed");
        await this.bookings.setPayment(String(booking._id), "Failed", transaction.transactionId);
      }
      throw new AppError(400, "Payment could not be verified", "PAYMENT_VERIFICATION_FAILED");
    }
    if (validation.transactionId !== transaction.transactionId) {
      // When preserveState is true (as in verify), don't mark as failed
      if (!preserveState) {
        await this.transactions.markFailed(String(transaction._id), "Gateway validation failed");
        await this.bookings.setPayment(String(booking._id), "Failed", transaction.transactionId);
      }
      throw new AppError(400, "Payment response belongs to another transaction", "PAYMENT_VERIFICATION_FAILED");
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
    if (!isPaymentEligibleStatus(booking.status)) {
      throw new AppError(409, "Payment is available only after the booking is Confirmed", "PAYMENT_NOT_AVAILABLE");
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
    if (transaction.paymentMethod !== "SSLCommerz") {
      throw new AppError(400, "Payment could not be verified", "PAYMENT_VERIFICATION_FAILED");
    }
    const gateway = this.resolveGateway("SSLCommerz");
    if (transaction.status === "Paid") {
      return this.ensureIpnBookingPaid(transaction, booking);
    }
    return this.finalize(transaction, booking, valId, true, gateway);
  }

  async handleStripeWebhook(
    payload: Buffer | string,
    signature: string
  ): Promise<PaymentWebhookResult> {
    const gateway = this.gateways.Stripe;
    if (!gateway || !gateway.isConfigured() || typeof gateway.verifyWebhook !== "function") {
      throw new AppError(
        503,
        "Online payment is not configured for this environment",
        "PAYMENT_NOT_CONFIGURED"
      );
    }

    const event = gateway.verifyWebhook(payload, signature);
    const type = typeof event.type === "string" ? event.type : "";
    const data =
      event.data && typeof event.data === "object" && !Array.isArray(event.data)
        ? (event.data as Record<string, unknown>)
        : {};
    const session =
      data.object && typeof data.object === "object" && !Array.isArray(data.object)
        ? (data.object as Record<string, unknown>)
        : {};
    const sessionId = requiredField(session, "id");
    if (!sessionId) {
      throw new AppError(400, "Invalid payment webhook payload", "INVALID_WEBHOOK_PAYLOAD");
    }

    const paidEvent =
      type === "checkout.session.completed" ||
      type === "checkout.session.async_payment_succeeded";
    const failedEvent =
      type === "checkout.session.async_payment_failed" ||
      type === "checkout.session.expired";
    if (!paidEvent && !failedEvent) {
      return { received: true, processed: false };
    }
    // Checkout sessions for delayed payment methods complete before funds are
    // confirmed (payment_status=unpaid). Wait for async_payment_succeeded.
    if (type === "checkout.session.completed") {
      const paymentStatus = requiredField(session, "payment_status").toLowerCase();
      if (paymentStatus && paymentStatus !== "paid") {
        return { received: true, processed: false };
      }
    }

    const transactionId = stripeWebhookTransactionId(session);
    if (!transactionId) {
      throw new AppError(400, "Invalid payment webhook payload", "INVALID_WEBHOOK_PAYLOAD");
    }
    const transaction = await this.transactions.findByTransactionId(transactionId);
    if (!transaction) {
      throw new AppError(404, "Transaction not found", "PAYMENT_NOT_FOUND");
    }
    if (transaction.paymentMethod !== "Stripe") {
      throw new AppError(400, "Payment could not be verified", "PAYMENT_VERIFICATION_FAILED");
    }
    const booking = await this.bookings.findById(transaction.bookingId);
    if (!booking) {
      throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
    }

    if (failedEvent) {
      if (transaction.status !== "Pending") {
        return { received: true, processed: false, transaction, booking };
      }
      const failedTransaction = await this.transactions.markFailed(
        String(transaction._id),
        type === "checkout.session.expired"
          ? "Stripe checkout session expired"
          : "Stripe payment failed"
      );
      const updatedBooking =
        booking.paymentStatus === "Pending"
          ? await this.bookings.setPayment(
              String(booking._id),
              "Failed",
              transaction.transactionId
            )
          : booking;
      return {
        received: true,
        processed: true,
        transaction: failedTransaction ?? transaction,
        booking: updatedBooking ?? booking,
        alreadyPaid: false,
      };
    }

    if (transaction.status === "Paid") {
      const result = await this.ensureIpnBookingPaid(transaction, booking);
      return { received: true, processed: true, ...result };
    }

    const result = await this.finalize(transaction, booking, sessionId, true, gateway);
    return { received: true, processed: true, ...result };
  }
}
