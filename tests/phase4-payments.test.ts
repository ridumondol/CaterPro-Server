import request from "supertest";
import { describe, expect, it } from "vitest";
import {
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

describe("Phase 4 pay-after-completion initiation", () => {
  it("uses the stored booking total and creates a pending transaction", async () => {
    const { app, store } = setup("customer");

    const res = await initiate(app);
    expect(res.status).toBe(200);
    expect(res.body.data.transaction).toMatchObject({
      amount: 12000,
      currency: "BDT",
      paymentMethod: "SSLCommerz",
      status: "Pending",
    });
    expect(res.body.data.gatewayUrl).toContain("https://pay.test/");
    expect(store.bookings[0].paymentStatus).toBe("Pending");
    expect(store.transactions).toHaveLength(1);
  });

  it("blocks advance payments and client-supplied amounts", async () => {
    const pendingEvent = setup("customer");
    pendingEvent.store.bookings[0].status = "Confirmed";
    const early = await initiate(pendingEvent.app);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe("PAYMENT_NOT_AVAILABLE");

    const tampered = await initiate(pendingEvent.app, { amount: 1, totalAmount: 1 });
    expect(tampered.status).toBe(400);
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
    const { app, store } = setup("customer");

    const first = await initiate(app);
    const second = await initiate(app);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message).toContain("Existing");
    expect(second.body.data.transaction.transactionId).toBe(first.body.data.transaction.transactionId);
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
    expect(ctx.store.transactions[0].status).toBe("Failed");
    expect(ctx.store.bookings[0].paymentStatus).toBe("Failed");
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

  it("marks transaction and booking Paid only after backend verification", async () => {
    const ctx = await paidFlow();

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
    expect(reinitiate.body.code).toBe("DUPLICATE_PAYMENT");
  });

  it("rejects invalid gateway validation and amount mismatches", async () => {
    const invalid = await paidFlow();
    invalid.gateway.shouldValidate = false;
    const invalidRes = await request(invalid.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: invalid.transactionId, valId: "VAL-BAD" });
    expect(invalidRes.status).toBe(400);
    expect(invalid.store.transactions[0].status).toBe("Failed");
    expect(invalid.store.bookings[0].paymentStatus).toBe("Failed");

    const mismatch = await paidFlow();
    mismatch.gateway.validationAmountOverride = 1;
    const mismatchRes = await request(mismatch.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: mismatch.transactionId, valId: "VAL-MISMATCH" });
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.code).toBe("AMOUNT_MISMATCH");
    expect(mismatch.store.transactions[0].status).toBe("Failed");
    expect(mismatch.store.bookings[0].paymentStatus).toBe("Failed");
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
    expect(otherRes.status).toBe(403);

    const manager = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { packages: [pkg], bookings: [ctx.booking], transactions: ctx.store.transactions },
    });
    const managerRes = await request(manager.app)
      .post("/api/v1/payments/verify")
      .send({ transactionId: ctx.transactionId, valId: "VAL-1" });
    expect(managerRes.status).toBe(403);
    expect(ctx.store.transactions[0].status).toBe("Pending");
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
    expect(invalid.status).toBe(200);
    expect(invalid.body.verified).toBe(false);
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
