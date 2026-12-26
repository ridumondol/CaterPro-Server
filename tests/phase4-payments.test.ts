import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env.js";
import { BookingPaymentService } from "../src/services/payment.service.js";
import { AppError } from "../src/utils/AppError.js";
import {
  FakeGateway,
  createTestApp,
  makeBooking,
  makeCategory,
  makeManagerSnapshot,
  makePackage,
} from "./phase4-support.js";

const pkg = makePackage({
  _id: "pkg-pay",
  managerId: "manager-1",
  manager: makeManagerSnapshot("manager-1"),
  pricePerPerson: 600,
});
const category = makeCategory({ _id: "cat-wedding" });

function completedBooking(overrides: Record<string, unknown> = {}) {
  return makeBooking(pkg, {
    _id: "booking-completed",
    customerId: "customer-1",
    managerId: "manager-1",
    status: "Completed",
    paymentStatus: "Unpaid",
    guestCount: 20,
    totalAmount: 12000,
    ...overrides,
  });
}

function setup(role: "customer" | "manager" | "admin" | undefined, userId = "customer-1") {
  const booking = completedBooking();
  return {
    booking,
    ...createTestApp({
      role,
      userId,
      seed: { categories: [category], packages: [pkg], bookings: [booking] },
    }),
  };
}

async function initiate(app: ReturnType<typeof setup>["app"], overrides: Record<string, unknown> = {}) {
  return request(app).post("/api/v1/payments/initiate").send({ bookingId: "booking-completed", ...overrides });
}

function failingRepo<T extends object>(base: T, overrides: Partial<T>): T {
  return Object.assign(Object.create(base) as T, overrides) as T;
}

describe("Phase 4 pay-after-completion initiation", () => {
  it("uses the stored booking total and creates a pending transaction", async () => {
    const { app, store, gateway } = setup("customer");

    const res = await initiate(app);
    expect(res.status).toBe(200);
    expect(res.body.data.transaction).toMatchObject({
      amount: 12000,
      currency: "BDT",
      paymentMethod: "SSLCommerz",
      status: "Pending",
    });
    expect(res.body.data.gatewayUrl).toContain("https://pay.test/");
    expect(res.body.data.transaction.transactionId).toBe(gateway.lastInitiation?.transactionId);
    expect(res.body.data.transaction.gatewaySessionKey).toBe(
      `session-${gateway.lastInitiation?.transactionId}`
    );
    expect(store.bookings[0].paymentStatus).toBe("Pending");
    expect(store.transactions).toHaveLength(1);
    expect(res.body.data.transaction.customerName).toBe("Customer One");
  });

  it("allows payment after confirmation and blocks unconfirmed bookings and client-supplied amounts", async () => {
    const pendingEvent = setup("customer");
    pendingEvent.store.bookings[0].status = "Confirmed";
    const confirmedPayment = await initiate(pendingEvent.app);
    expect(confirmedPayment.status).toBe(200);
    expect(confirmedPayment.body.data.transaction.amount).toBe(12000);

    const unconfirmed = setup("customer");
    unconfirmed.store.bookings[0].status = "Pending";
    const early = await initiate(unconfirmed.app);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("PAYMENT_NOT_AVAILABLE");

    const tampered = await initiate(setup("customer").app, { amount: 1, totalAmount: 1 });
    expect(tampered.status).toBe(400);

    const unknownGateway = await initiate(setup("customer").app, {
      gateway: "paypal",
    });
    expect(unknownGateway.status).toBe(400);

    const unconfiguredStripe = await initiate(setup("customer").app, {
      gateway: "Stripe",
    });
    expect(unconfiguredStripe.status).toBe(503);
    expect(unconfiguredStripe.body.code).toBe("PAYMENT_NOT_CONFIGURED");
  });

  it("blocks cancelled, refunded, and already paid bookings", async () => {
    for (const status of ["Cancelled", "Rejected"]) {
      const cancelled = setup("customer");
      cancelled.store.bookings[0].status = status;
      const response = await initiate(cancelled.app);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe("PAYMENT_NOT_AVAILABLE");
    }

    for (const paymentStatus of ["Refunded", "Paid"]) {
      const booking = setup("customer");
      booking.store.bookings[0].paymentStatus = paymentStatus;
      const response = await initiate(booking.app);
      expect(response.status).toBe(409);
      expect(response.body.code).toBe(paymentStatus === "Paid" ? "ALREADY_PAID" : "PAYMENT_NOT_AVAILABLE");
    }
  });

  it("enforces customer ownership and authentication", async () => {
    const otherCustomer = setup("customer", "customer-2");
    const forbidden = await initiate(otherCustomer.app);
    expect(forbidden.status).toBe(403);

    const manager = setup("manager", "manager-1");
    const managerForbidden = await initiate(manager.app);
    expect(managerForbidden.status).toBe(403);

    const unauth = setup(undefined);
    const unauthorized = await initiate(unauth.app);
    expect(unauthorized.status).toBe(401);
  });

  it("reuses an active pending session instead of creating duplicates", async () => {
    const { app, store, gateway } = setup("customer");

    const first = await initiate(app);
    const second = await initiate(app);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message).toContain("Existing");
    expect(second.body.data.transaction.transactionId).toBe(first.body.data.transaction.transactionId);
    expect(second.body.data.gatewayUrl).toBe(first.body.data.gatewayUrl);
    expect(gateway.initiate).toHaveBeenCalledTimes(1);
    expect(store.transactions).toHaveLength(1);
  });

  it("returns a conflict while a pending transaction has no checkout URL yet", async () => {
    const { app, store, gateway, booking } = setup("customer");
    booking.paymentStatus = "Pending";
    booking.transactionId = "CPTX-IN-PROGRESS";
    store.bookings[0].paymentStatus = "Pending";
    store.bookings[0].transactionId = "CPTX-IN-PROGRESS";
    store.transactions.push({
      _id: "tx-in-progress",
      transactionId: "CPTX-IN-PROGRESS",
      bookingId: "booking-completed",
      bookingCode: booking.bookingCode,
      customerId: "customer-1",
      customerName: booking.customerName,
      managerId: "manager-1",
      amount: 12000,
      currency: "BDT",
      paymentMethod: "SSLCommerz",
      status: "Pending",
      gatewayUrl: "",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await initiate(app);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_INITIATION_IN_PROGRESS");
    expect(gateway.initiate).not.toHaveBeenCalled();
    expect(store.transactions).toHaveLength(1);
    expect(store.bookings[0].paymentStatus).toBe("Pending");
  });

  it("allows only one concurrent payment initiation for a booking", async () => {
    const { app, store, gateway } = setup("customer");
    const initiateSpy = vi.spyOn(gateway, "initiate");
    let continueInitiation!: () => void;
    const initiationGate = new Promise<void>((resolve) => {
      continueInitiation = resolve;
    });
    initiateSpy.mockImplementation(async (input) => {
      await initiationGate;
      return {
        gatewayUrl: `https://pay.test/${input.transactionId}`,
        sessionKey: `session-${input.transactionId}`,
      };
    });

    const firstResponsePromise = initiate(app);
    await vi.waitFor(() => expect(initiateSpy).toHaveBeenCalledTimes(1));
    const secondResponse = await initiate(app);

    expect(secondResponse.status).toBe(409);
    expect(secondResponse.body.code).toBe(
      "PAYMENT_INITIATION_IN_PROGRESS"
    );
    expect(initiateSpy).toHaveBeenCalledTimes(1);
    continueInitiation();
    const firstResponse = await firstResponsePromise;
    expect(firstResponse.status).toBe(200);
    expect(store.transactions).toHaveLength(1);
  });

  it("returns 503 when the gateway is not configured", async () => {
    const ctx = setup("customer");
    ctx.gateway.configured = false;
    const res = await initiate(ctx.app);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe("PAYMENT_NOT_CONFIGURED");
    expect(ctx.store.transactions).toHaveLength(0);
  });

  it("records a failed attempt when gateway initiation fails", async () => {
    const ctx = setup("customer");
    ctx.gateway.failInitiation = true;
    const res = await initiate(ctx.app);
    expect(res.status).toBe(502);
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions[0]).toMatchObject({
      customerName: "Customer One",
      status: "Failed",
      failureReason: "Payment gateway rejected the payment request",
    });
    expect(ctx.store.bookings[0].paymentStatus).toBe("Failed");
    expect(ctx.store.bookings[0].transactionId).toBe(
      ctx.store.transactions[0].transactionId
    );
  });

  it("builds callback URLs from SERVER_PUBLIC_URL and the first CLIENT_URL entry", async () => {
    const ctx = setup("customer");
    const original = {
      clientUrl: env.clientUrl,
      serverPublicUrl: env.serverPublicUrl,
      betterAuthUrl: env.betterAuthUrl,
      nodeEnv: env.nodeEnv,
    };

    Object.assign(env, {
      clientUrl: "https://app.example.invalid/, https://admin.example.invalid",
      serverPublicUrl: "https://api.example.invalid",
      betterAuthUrl: "https://auth.example.invalid",
      nodeEnv: "development",
    });

    try {
      const res = await initiate(ctx.app);
      expect(res.status).toBe(200);

      const input = ctx.gateway.lastInitiation;
      expect(input).not.toBeNull();
      const transactionId = input!.transactionId;
      expect(input).toMatchObject({
        ipnUrl: "https://api.example.invalid/api/v1/payments/sslcommerz/ipn",
      });

      for (const [field, outcome] of [
        ["successUrl", "success"],
        ["failUrl", "failure"],
        ["cancelUrl", "cancel"],
      ] as const) {
        const url = new URL(input![field]);
        expect(url.origin).toBe("https://app.example.invalid");
        expect(url.pathname).toBe("/api/payments/return");
        expect(Object.fromEntries(url.searchParams)).toEqual({
          payment: outcome,
          bookingId: "booking-completed",
          gateway: "SSLCommerz",
          tran_id: transactionId,
        });
      }
    } finally {
      Object.assign(env, original);
    }
  });
});

describe("Phase 4 payment verification and duplicate prevention", () => {
  async function paidFlow() {
    const ctx = setup("customer");
    const initiated = await initiate(ctx.app);
    expect(initiated.status).toBe(200);
    const transactionId = initiated.body.data.transaction.transactionId as string;
    return { ...ctx, transactionId };
  }

  function appWithPayments(
    ctx: ReturnType<typeof setup> & { transactionId: string },
    payments: BookingPaymentService
  ) {
    return createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: {
        categories: [category],
        packages: [pkg],
        bookings: [ctx.booking],
        transactions: ctx.store.transactions,
      },
      gateway: ctx.gateway,
      api: { payments },
    }).app;
  }

  it("marks transaction and booking Paid only after backend verification", async () => {
    const ctx = await paidFlow();
    ctx.booking.status = "Confirmed";

    const verified = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-123" });
    expect(verified.status).toBe(200);
    expect(verified.body.data.transaction.status).toBe("Paid");
    expect(verified.body.data.booking.paymentStatus).toBe("Paid");
    expect(verified.body.data.booking.awaitingPayment).toBe(false);
    expect(ctx.gateway.validate).toHaveBeenCalledWith("VAL-123");

    const second = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-123" });
    expect(second.status).toBe(200);
    expect(second.body.message).toContain("already");
    expect(ctx.store.transactions.filter((item) => item.status === "Paid")).toHaveLength(1);

    const reinitiate = await initiate(ctx.app);
    expect(reinitiate.status).toBe(409);
    expect(reinitiate.body.code).toBe("ALREADY_PAID");
  });

  it("rejects invalid gateway validation and amount mismatches", async () => {
    const invalid = await paidFlow();
    invalid.gateway.shouldValidate = false;
    const invalidRes = await request(invalid.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: invalid.transactionId, valId: "VAL-BAD" });
    expect(invalidRes.status).toBe(400);
    expect(invalid.store.transactions[0].status).toBe("Pending");
    expect(invalid.store.bookings[0].paymentStatus).not.toBe("Paid");

    const mismatch = await paidFlow();
    mismatch.gateway.validationAmountOverride = 1;
    const mismatchRes = await request(mismatch.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: mismatch.transactionId, valId: "VAL-MISMATCH" });
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.code).toBe("PAYMENT_VERIFICATION_FAILED");
    expect(mismatch.store.transactions[0].status).toBe("Pending");
    expect(mismatch.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("prevents other customers and managers from verifying payments", async () => {
    const ctx = await paidFlow();

    const other = createTestApp({
      role: "customer",
      userId: "customer-2",
      seed: { packages: [pkg], bookings: [ctx.booking], transactions: ctx.store.transactions },
    });
    const otherRes = await request(other.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-1" });
    expect(otherRes.status).toBe(404);
    expect(otherRes.body.code).toBe("PAYMENT_NOT_FOUND");

    for (const role of ["manager", "admin"] as const) {
      const blocked = createTestApp({
        role,
        userId: role === "manager" ? "manager-1" : "admin-1",
        seed: { packages: [pkg], bookings: [ctx.booking], transactions: ctx.store.transactions },
      });
      const blockedRes = await request(blocked.app)
        .post("/api/v1/payments/verify")
        .send({ transactionId: ctx.transactionId, valId: "VAL-1" });
      expect(blockedRes.status).toBe(403);
    }
    expect(ctx.store.transactions[0].status).toBe("Pending");
  });

  it("verifies without a browser val_id by querying the gateway with the stored tran_id", async () => {
    const ctx = await paidFlow();

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId });

    expect(res.status).toBe(200);
    expect(ctx.gateway.queryTransaction).toHaveBeenCalledWith(ctx.transactionId);
    expect(ctx.gateway.validate).toHaveBeenCalledWith(`VAL-QUERY-${ctx.transactionId}`);
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("rejects gateway validation for a different tran_id without changing state", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationTransactionIdOverride = "TX-OTHER";

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-WRONG-TRAN" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PAYMENT_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("rejects gateway validation without a tran_id", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationTransactionIdOverride = "";

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-MISSING-TRAN" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PAYMENT_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("rejects a currency mismatch without changing state", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationCurrencyOverride = "USD";

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-CURRENCY" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PAYMENT_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("rejects gateway status other than VALID without changing state", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationStatusOverride = "INVALID";

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-STATUS" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("PAYMENT_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("returns 200 after the IPN already marked the payment Paid without duplicate verification", async () => {
    const ctx = await paidFlow();
    const ipn = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-IPN-FIRST", status: "VALID" });
    expect(ipn.status).toBe(200);

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId });

    expect(res.status).toBe(200);
    expect(res.body.message).toContain("already");
    expect(ctx.gateway.validate).toHaveBeenCalledTimes(1);
    expect(ctx.gateway.queryTransaction).not.toHaveBeenCalled();
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions.filter((item) => item.status === "Paid")).toHaveLength(1);
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("returns 503 on a gateway timeout without changing state", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationError = new AppError(502, "gateway timeout", "PAYMENT_GATEWAY_ERROR");

    const res = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-TIMEOUT" });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("PAYMENT_TEMPORARY_FAILURE");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("returns 503 when the database fails while marking the transaction Paid", async () => {
    const ctx = await paidFlow();
    const failingTransactions = failingRepo(ctx.repos.transactions, {
      markPaid: async () => {
        throw new Error("database-unavailable-marker");
      },
    });
    const app = appWithPayments(
      ctx,
      new BookingPaymentService(ctx.repos.bookings, failingTransactions, ctx.gateway)
    );

    const res = await request(app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-DB-FAIL" });

    expect(res.status).toBe(503);
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("verify logs no val_id, store credential, internal message or request body", async () => {
    const ctx = await paidFlow();
    const fakeStorePasswordMarker = "test-only-value";
    const valIdMarker = "VAL-LOG-MARKER";
    const internalDetailMarker = "internal-detail-must-not-leak";
    const previousStorePassword = process.env.SSLCZ_STORE_PASSWD;
    process.env.SSLCZ_STORE_PASSWD = fakeStorePasswordMarker;
    ctx.gateway.validationError = new Error(internalDetailMarker);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const res = await request(ctx.app)
        .post("/api/v1/payments/verify")
        .send({ transactionId: ctx.transactionId, valId: valIdMarker });

      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(valIdMarker);
      expect(JSON.stringify(res.body)).not.toContain(internalDetailMarker);

      const logged = [...errorSpy.mock.calls, ...infoSpy.mock.calls]
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(logged).not.toContain(valIdMarker);
      expect(logged).not.toContain(fakeStorePasswordMarker);
      expect(logged).not.toContain(internalDetailMarker);
      expect(logged).toContain("verify.unexpected_error");
      expect(logged).toContain("500");
      expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
    } finally {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      if (previousStorePassword === undefined) delete process.env.SSLCZ_STORE_PASSWD;
      else process.env.SSLCZ_STORE_PASSWD = previousStorePassword;
    }
  });

  it("does not allow manual payment status changes", async () => {
    const ctx = await paidFlow();
    for (const role of ["customer", "manager", "admin"] as const) {
      const { app: testApp } = createTestApp({
        role,
        userId: role === "customer" ? "customer-1" : role === "manager" ? "manager-1" : "admin-1",
        seed: { packages: [pkg], bookings: [ctx.booking], transactions: ctx.store.transactions },
      });
      const res = await request(testApp)
        .patch(`/api/v1/payments/transactions/${ctx.transactionId}/status`)
        .send({ status: "Paid" });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe("MANUAL_PAYMENT_FORBIDDEN");
    }
  });

  it("handles gateway IPN callbacks and rejects invalid payloads safely", async () => {
    const ctx = await paidFlow();

    const ipn = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-IPN", status: "VALID" });
    expect(ipn.status).toBe(200);
    expect(ipn.body.verified).toBe(true);
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");

    const invalid = await request(ctx.app).post("/api/v1/payments/sslcommerz/ipn").send({});
    expect(invalid.status).toBe(400);
    expect(invalid.body.verified).toBe(false);
    expect(ctx.store.transactions.filter((item) => item.status === "Paid")).toHaveLength(1);
  });

  it("accepts a urlencoded IPN POST without an Authorization header", async () => {
    const ctx = await paidFlow();

    const ipn = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .type("form")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-FORM", status: "VALID" });

    expect(ipn.status).toBe(200);
    expect(ipn.body.verified).toBe(true);
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("does not change status twice or create a second payment when IPN is repeated", async () => {
    const ctx = await paidFlow();

    const first = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .type("form")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-REPEAT", status: "VALID" });
    expect(first.status).toBe(200);
    expect(first.body.verified).toBe(true);

    const paidAt = ctx.store.transactions[0].paidAt?.toISOString();

    const second = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .type("form")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-REPEAT-2", status: "VALID" });
    expect(second.status).toBe(200);
    expect(second.body.verified).toBe(true);

    expect(ctx.gateway.validate).toHaveBeenCalledTimes(1);
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions.filter((item) => item.status === "Paid")).toHaveLength(1);
    expect(ctx.store.transactions[0].valId).toBe("VAL-REPEAT");
    expect(ctx.store.transactions[0].paidAt?.toISOString()).toBe(paidAt);
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("returns 503 without recording a paid transaction when the gateway is unreachable", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationError = new AppError(502, "gateway unreachable", "PAYMENT_GATEWAY_ERROR");

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-NETWORK", status: "VALID" });

    expect(res.status).toBe(503);
    expect(res.body.verified).toBe(false);
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("returns 503 without marking the booking Paid when marking the transaction fails", async () => {
    const ctx = await paidFlow();
    const failingTransactions = failingRepo(ctx.repos.transactions, {
      markPaid: async () => {
        throw new Error("database-unavailable-marker");
      },
    });
    const app = appWithPayments(
      ctx,
      new BookingPaymentService(ctx.repos.bookings, failingTransactions, ctx.gateway)
    );

    const res = await request(app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-DB", status: "VALID" });

    expect(res.status).toBe(503);
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("repairs a booking left unpaid after a partial failure on the next IPN", async () => {
    const ctx = await paidFlow();
    let failBookingUpdate = true;
    const failingBookings = failingRepo(ctx.repos.bookings, {
      setPayment: async (...args: Parameters<typeof ctx.repos.bookings.setPayment>) => {
        if (failBookingUpdate) throw new Error("booking-update-unavailable");
        return ctx.repos.bookings.setPayment(...args);
      },
    });
    const failingApp = appWithPayments(
      ctx,
      new BookingPaymentService(failingBookings, ctx.repos.transactions, ctx.gateway)
    );

    const first = await request(failingApp)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-PARTIAL", status: "VALID" });
    expect(first.status).toBe(503);
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");

    failBookingUpdate = false;
    const retryApp = appWithPayments(
      ctx,
      new BookingPaymentService(ctx.repos.bookings, ctx.repos.transactions, ctx.gateway)
    );
    const retry = await request(retryApp)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-PARTIAL-RETRY", status: "VALID" });

    expect(retry.status).toBe(200);
    expect(retry.body.verified).toBe(true);
    expect(ctx.gateway.validate).toHaveBeenCalledTimes(1);
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions.filter((item) => item.status === "Paid")).toHaveLength(1);
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("returns 4xx without state changes when the verified amount or currency mismatches", async () => {
    const amountCtx = await paidFlow();
    amountCtx.gateway.validationAmountOverride = 1;
    const amountRes = await request(amountCtx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: amountCtx.transactionId, val_id: "VAL-AMOUNT", status: "VALID" });
    expect(amountRes.status).toBe(409);
    expect(amountCtx.store.transactions[0].status).toBe("Pending");
    expect(amountCtx.store.bookings[0].paymentStatus).not.toBe("Paid");

    const currencyCtx = await paidFlow();
    currencyCtx.gateway.validationCurrencyOverride = "USD";
    const currencyRes = await request(currencyCtx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: currencyCtx.transactionId, val_id: "VAL-CURRENCY", status: "VALID" });
    expect(currencyRes.status).toBe(409);
    expect(currencyCtx.store.transactions[0].status).toBe("Pending");
    expect(currencyCtx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("does not mark a payment paid if the booking is no longer completed", async () => {
    const ctx = await paidFlow();
    ctx.store.bookings[0].status = "Cancelled";

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-BOOKING-STATUS", status: "VALID" });

    expect(res.status).toBe(409);
    expect(res.body.verified).toBe(false);
    expect(ctx.gateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Pending");
  });

  it("does not mark a payment paid if its stored amount differs from the booking total", async () => {
    const ctx = await paidFlow();
    ctx.store.bookings[0].totalAmount += 1;

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-BOOKING-AMOUNT", status: "VALID" });

    expect(res.status).toBe(409);
    expect(res.body.verified).toBe(false);
    expect(ctx.gateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Pending");
  });

  it("returns 4xx without state changes when the gateway says the transaction is not VALID", async () => {
    const ctx = await paidFlow();
    ctx.gateway.shouldValidate = false;

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-INVALID", status: "FAILED" });

    expect(res.status).toBe(400);
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.transactions[0].failureReason).toBeNull();
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("returns 404 for an unknown tran_id without changing state", async () => {
    const ctx = await paidFlow();

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: "TX-UNKNOWN", val_id: "VAL-UNKNOWN", status: "VALID" });

    expect(res.status).toBe(404);
    expect(ctx.gateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("returns 400 for missing required fields without changing state", async () => {
    const ctx = await paidFlow();

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ status: "VALID" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("IPN_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
  });

  it("rejects IPN with mismatched gateway transaction ID", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationTransactionIdOverride = "TX-MISMATCHED";

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-MISMATCHED", status: "VALID" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("IPN_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
    expect(ctx.gateway.validate).toHaveBeenCalledWith("VAL-MISMATCHED");
  });

  it("returns 4xx when IPN has status FAILED and gateway validation is invalid", async () => {
    const ctx = await paidFlow();
    ctx.gateway.validationStatusOverride = "INVALID";

    const res = await request(ctx.app)
      .post("/api/v1/payments/sslcommerz/ipn")
      .send({ tran_id: ctx.transactionId, val_id: "VAL-FAILED", status: "FAILED" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("IPN_VERIFICATION_FAILED");
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");
    expect(ctx.gateway.validate).toHaveBeenCalledWith("VAL-FAILED");
  });

  it("returns 400 for a malformed body and logs no body or test-only secret", async () => {
    const ctx = await paidFlow();
    const fakeStorePasswordMarker = "test-only-secret-value";
    const bodyMarker = "MALFORMED-BODY-MARKER";
    const previousStorePassword = process.env.SSLCZ_STORE_PASSWD;
    process.env.SSLCZ_STORE_PASSWD = fakeStorePasswordMarker;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const res = await request(ctx.app)
        .post("/api/v1/payments/sslcommerz/ipn")
        .send([bodyMarker]);

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("IPN_VERIFICATION_FAILED");
      expect(JSON.stringify(res.body)).not.toContain(bodyMarker);
      expect(ctx.store.transactions[0].status).toBe("Pending");
      expect(ctx.store.bookings[0].paymentStatus).not.toBe("Paid");

      const logged = [...errorSpy.mock.calls, ...infoSpy.mock.calls]
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(logged).not.toContain(fakeStorePasswordMarker);
      expect(logged).not.toContain(bodyMarker);
      expect(logged).toContain("ipn.malformed_payload");
      expect(logged).toContain("400");
    } finally {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      if (previousStorePassword === undefined) delete process.env.SSLCZ_STORE_PASSWD;
      else process.env.SSLCZ_STORE_PASSWD = previousStorePassword;
    }
  });

  it("returns a generic 500 and logs no body or secret for an unexpected exception", async () => {
    const ctx = await paidFlow();
    const fakeStorePasswordMarker = "test-only-secret-value";
    const internalDetailMarker = "internal-detail-must-not-leak";
    const bodyMarker = "VAL-LOG-MARKER";
    const previousStorePassword = process.env.SSLCZ_STORE_PASSWD;
    process.env.SSLCZ_STORE_PASSWD = fakeStorePasswordMarker;
    ctx.gateway.validationError = new Error(internalDetailMarker);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const res = await request(ctx.app)
        .post("/api/v1/payments/sslcommerz/ipn")
        .send({ tran_id: ctx.transactionId, val_id: bodyMarker, status: "VALID" });

      expect(res.status).toBe(500);
      expect(res.body.code).toBe("INTERNAL_SERVER_ERROR");
      expect(res.body.message).toBe("Internal server error");
      expect(typeof res.body.requestId).toBe("string");
      expect(JSON.stringify(res.body)).not.toContain(internalDetailMarker);
      expect(JSON.stringify(res.body)).not.toContain(bodyMarker);

      const logged = [...errorSpy.mock.calls, ...infoSpy.mock.calls]
        .map((call) => call.map((part) => String(part)).join(" "))
        .join("\n");
      expect(logged).not.toContain(fakeStorePasswordMarker);
      expect(logged).not.toContain(bodyMarker);
      expect(logged).not.toContain(internalDetailMarker);
      expect(logged).toContain("ipn.unexpected_error");
      expect(logged).toContain("500");
    } finally {
      errorSpy.mockRestore();
      infoSpy.mockRestore();
      if (previousStorePassword === undefined) delete process.env.SSLCZ_STORE_PASSWD;
      else process.env.SSLCZ_STORE_PASSWD = previousStorePassword;
    }
  });
});

describe("Phase 4 multi-gateway payments (SSLCommerz and Stripe)", () => {
  function setupMulti(sslConfigured = true, stripeConfigured = true) {
    const booking = completedBooking();
    const sslGateway = new FakeGateway();
    sslGateway.paymentMethod = "SSLCommerz";
    sslGateway.configured = sslConfigured;
    const stripeGateway = new FakeGateway();
    stripeGateway.paymentMethod = "Stripe";
    stripeGateway.configured = stripeConfigured;
    const ctx = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { categories: [category], packages: [pkg], bookings: [booking] },
      gateways: { SSLCommerz: sslGateway, Stripe: stripeGateway },
    });
    return { ...ctx, booking, sslGateway, stripeGateway };
  }

  it("lists gateway availability for the customer", async () => {
    const ctx = setupMulti(true, false);
    const res = await request(ctx.app).get("/api/v1/payments/gateways");
    expect(res.status).toBe(200);
    expect(res.body.data.items).toEqual([
      expect.objectContaining({ method: "SSLCommerz", available: true }),
      expect.objectContaining({ method: "Stripe", available: false }),
    ]);

    const manager = createTestApp({ role: "manager", userId: "manager-1" });
    const forbidden = await request(manager.app).get("/api/v1/payments/gateways");
    expect(forbidden.status).toBe(403);
  });

  it("initiates Stripe checkout when Stripe is selected and configured", async () => {
    const ctx = setupMulti();
    const res = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "stripe" });

    expect(res.status).toBe(200);
    expect(res.body.data.transaction).toMatchObject({
      amount: 12000,
      currency: "BDT",
      paymentMethod: "Stripe",
      status: "Pending",
    });
    expect(ctx.stripeGateway.lastInitiation).not.toBeNull();
    expect(ctx.sslGateway.lastInitiation).toBeNull();
    expect(ctx.stripeGateway.lastInitiation?.successUrl).toContain(
      "gateway=Stripe"
    );
    expect(ctx.stripeGateway.lastInitiation?.successUrl).toContain(
      "session_id={CHECKOUT_SESSION_ID}"
    );
    expect(ctx.stripeGateway.lastInitiation?.ipnUrl).toBe(
      `${env.serverPublicUrl}/api/v1/payments/stripe/webhook`
    );
  });

  it("falls back to Stripe when SSLCommerz is not configured", async () => {
    const ctx = setupMulti(false, true);
    const res = await initiate(ctx.app);
    expect(res.status).toBe(200);
    expect(res.body.data.transaction.paymentMethod).toBe("Stripe");
    expect(ctx.stripeGateway.lastInitiation).not.toBeNull();
  });

  it("reuses a pending Stripe session when Stripe is requested again", async () => {
    const ctx = setupMulti();
    const first = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const second = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message).toContain("Existing");
    expect(second.body.data.transaction.transactionId).toBe(
      first.body.data.transaction.transactionId
    );
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.stripeGateway.initiate).toHaveBeenCalledTimes(1);
  });

  it("supersedes a pending session on another gateway and creates a new checkout", async () => {
    const ctx = setupMulti();
    const first = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const second = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "SSLCommerz" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message).toBe("Payment session created");
    expect(second.body.data.transaction.paymentMethod).toBe("SSLCommerz");
    expect(second.body.data.transaction.transactionId).not.toBe(
      first.body.data.transaction.transactionId
    );
    expect(ctx.store.transactions).toHaveLength(2);
    expect(ctx.store.transactions[0]).toMatchObject({
      status: "Failed",
      paymentMethod: "Stripe",
      failureReason: "Superseded by a new payment attempt",
    });
    expect(ctx.store.transactions[1]).toMatchObject({
      status: "Pending",
      paymentMethod: "SSLCommerz",
      customerName: "Customer One",
    });
    expect(ctx.sslGateway.initiate).toHaveBeenCalledTimes(1);
    expect(ctx.store.bookings[0].paymentStatus).toBe("Pending");
    expect(ctx.store.bookings[0].transactionId).toBe(
      second.body.data.transaction.transactionId
    );
  });

  it("uses the client return endpoint for Stripe callbacks", async () => {
    const ctx = setupMulti();
    const res = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    expect(res.status).toBe(200);
    const input = ctx.stripeGateway.lastInitiation!;
    const success = new URL(input.successUrl);
    expect(success.pathname).toBe("/api/payments/return");
    expect(success.searchParams.get("payment")).toBe("success");
    expect(success.searchParams.get("gateway")).toBe("Stripe");
    expect(success.searchParams.get("session_id")).toBe("{CHECKOUT_SESSION_ID}");

    for (const [field, outcome] of [
      ["failUrl", "failure"],
      ["cancelUrl", "cancel"],
    ] as const) {
      const url = new URL(input[field]);
      expect(url.pathname).toBe("/api/payments/return");
      expect(url.searchParams.get("payment")).toBe(outcome);
      expect(url.searchParams.get("gateway")).toBe("Stripe");
      expect(url.searchParams.has("session_id")).toBe(false);
    }
  });

  it("verifies a Stripe transaction through the Stripe gateway only", async () => {
    const ctx = setupMulti();
    const initiated = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    expect(initiated.status).toBe(200);
    const transactionId = initiated.body.data.transaction.transactionId as string;

    const verified = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId, valId: "cs_test_session" });

    expect(verified.status).toBe(200);
    expect(ctx.stripeGateway.validate).toHaveBeenCalledWith("cs_test_session");
    expect(ctx.sslGateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");

    const repeated = await request(ctx.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId, valId: "cs_test_session" });
    expect(repeated.status).toBe(200);
    expect(repeated.body.message).toContain("already");
    expect(ctx.stripeGateway.validate).toHaveBeenCalledTimes(1);
    expect(ctx.store.transactions).toHaveLength(1);
  });

  it("records a failed Stripe attempt when gateway initiation fails", async () => {
    const ctx = setupMulti();
    ctx.stripeGateway.failInitiation = true;
    const res = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });

    expect(res.status).toBe(502);
    expect(ctx.store.transactions).toHaveLength(1);
    expect(ctx.store.transactions[0]).toMatchObject({
      paymentMethod: "Stripe",
      status: "Failed",
    });
    expect(ctx.store.bookings[0].paymentStatus).toBe("Failed");
    expect(ctx.sslGateway.lastInitiation).toBeNull();
  });

  it("verifies Stripe webhooks after signature verification and prevents duplicates", async () => {
    const ctx = setupMulti();
    const initiated = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const transactionId = initiated.body.data.transaction.transactionId as string;
    ctx.stripeGateway.webhookEvent = {
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_webhook",
          client_reference_id: transactionId,
          metadata: { transactionId },
        },
      },
    };

    const webhook = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "test-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(webhook.status).toBe(200);
    expect(webhook.body.received).toBe(true);
    expect(webhook.body.verified).toBe(true);
    expect(ctx.stripeGateway.validate).toHaveBeenCalledWith("cs_test_webhook");
    expect(ctx.sslGateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");

    const repeated = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "test-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(repeated.status).toBe(200);
    expect(repeated.body.message).toContain("already");
    expect(ctx.stripeGateway.validate).toHaveBeenCalledTimes(1);
    expect(ctx.store.transactions).toHaveLength(1);
  });

  it("rejects Stripe webhooks with an invalid signature without changing state", async () => {
    const ctx = setupMulti();
    const initiated = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const transactionId = initiated.body.data.transaction.transactionId as string;
    ctx.stripeGateway.webhookEvent = {
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_forged", client_reference_id: transactionId } },
    };

    const webhook = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "forged-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(webhook.status).toBe(400);
    expect(webhook.body.code).toBe("INVALID_WEBHOOK_SIGNATURE");
    expect(ctx.stripeGateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Pending");
  });

  it("waits for async_payment_succeeded for delayed Stripe payment methods", async () => {
    const ctx = setupMulti();
    const initiated = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const transactionId = initiated.body.data.transaction.transactionId as string;

    ctx.stripeGateway.webhookEvent = {
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_async",
          client_reference_id: transactionId,
          payment_status: "unpaid",
        },
      },
    };
    const pending = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "test-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(pending.status).toBe(200);
    expect(pending.body.verified).toBe(false);
    expect(ctx.stripeGateway.validate).not.toHaveBeenCalled();
    expect(ctx.store.transactions[0].status).toBe("Pending");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Pending");

    ctx.stripeGateway.webhookEvent = {
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          id: "cs_test_async",
          client_reference_id: transactionId,
          payment_status: "paid",
        },
      },
    };
    const paid = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "test-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(paid.status).toBe(200);
    expect(paid.body.verified).toBe(true);
    expect(ctx.stripeGateway.validate).toHaveBeenCalledWith("cs_test_async");
    expect(ctx.store.transactions[0].status).toBe("Paid");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Paid");
  });

  it("marks a pending Stripe transaction Failed on checkout expiry so the customer can retry", async () => {
    const ctx = setupMulti();
    const initiated = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    const transactionId = initiated.body.data.transaction.transactionId as string;
    ctx.stripeGateway.webhookEvent = {
      type: "checkout.session.expired",
      data: { object: { id: "cs_test_expired", client_reference_id: transactionId } },
    };

    const webhook = await request(ctx.app)
      .post("/api/v1/payments/stripe/webhook")
      .set("stripe-signature", "test-signature")
      .send(ctx.stripeGateway.webhookEvent);
    expect(webhook.status).toBe(200);
    expect(webhook.body.verified).toBe(false);
    expect(ctx.store.transactions[0].status).toBe("Failed");
    expect(ctx.store.transactions[0].failureReason).toBe(
      "Stripe checkout session expired"
    );
    expect(ctx.store.bookings[0].paymentStatus).toBe("Failed");

    const retry = await request(ctx.app)
      .post("/api/v1/payments/initiate")
      .send({ bookingId: "booking-completed", gateway: "Stripe" });
    expect(retry.status).toBe(200);
    expect(retry.body.data.transaction.status).toBe("Pending");
    expect(ctx.store.transactions).toHaveLength(2);
  });
});

describe("Phase 4 transaction history", () => {
  const paidTx = {
    _id: "tx-own",
    transactionId: "TX-OWN",
    bookingId: "booking-own",
    bookingCode: "CP-0001",
    customerId: "customer-1",
    managerId: "manager-1",
    amount: 12000,
    currency: "BDT" as const,
    paymentMethod: "SSLCommerz" as const,
    status: "Paid" as const,
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-06-01T00:00:00.000Z"),
  };
  const otherTx = { ...paidTx, _id: "tx-other", transactionId: "TX-OTHER", customerId: "customer-2" };

  it("scopes transaction lists and details by role and ownership", async () => {
    const customer = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { transactions: [paidTx, otherTx] },
    });
    const list = await request(customer.app).get("/api/v1/payments/transactions");
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0].transactionId).toBe("TX-OWN");

    const detail = await request(customer.app).get("/api/v1/payments/transactions/TX-OTHER");
    expect(detail.status).toBe(403);

    const manager = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { transactions: [paidTx, otherTx] },
    });
    const managerList = await request(manager.app).get("/api/v1/payments/transactions").query({ status: "Paid" });
    expect(managerList.body.data.total).toBe(2);

    const admin = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { transactions: [paidTx, otherTx] },
    });
    const adminList = await request(admin.app).get("/api/v1/payments/transactions");
    expect(adminList.body.data.total).toBe(2);
  });
});
