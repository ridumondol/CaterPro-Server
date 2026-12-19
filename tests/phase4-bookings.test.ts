import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  createTestApp,
  makeBooking,
  makeCategory,
  makeManagerSnapshot,
  makeMenu,
  makePackage,
} from "./phase4-support.js";

const futureDate = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
const category = makeCategory({ _id: "cat-wedding" });
const pkg = makePackage({
  _id: "pkg-1",
  managerId: "manager-1",
  manager: makeManagerSnapshot("manager-1"),
  categoryId: "cat-wedding",
  pricePerPerson: 500,
  minimumGuests: 50,
  menuItems: makeMenu([{ name: "Chicken Biryani", description: "Aromatic rice", category: "Main" }]),
});

function bookingRequest(overrides: Record<string, unknown> = {}) {
  return {
    packageId: "pkg-1",
    eventType: "Wedding",
    eventDate: futureDate,
    eventLocation: "Dhaka Convention Centre",
    guestCount: 100,
    specialRequirements: "No peanuts",
    ...overrides,
  };
}

describe("Phase 4 booking requests", () => {
  it("calculates total on the server and stores price/menu/manager snapshots", async () => {
    const { app, store } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { categories: [category], packages: [pkg] },
    });

    const res = await request(app).post("/api/v1/bookings").send(bookingRequest());
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      status: "Pending",
      paymentStatus: "Unpaid",
      guestCount: 100,
      totalAmount: 50000,
      pricePerPerson: 500,
      customerId: "customer-1",
      managerId: "manager-1",
    });
    expect(res.body.data.menuItems[0].name).toBe("Chicken Biryani");
    expect(store.bookings[0].totalAmount).toBe(50000);
    expect(store.bookings[0].managerSnapshot.businessName).toBe("Manager One Catering");
  });

  it("rejects customer attempts to manipulate price, total, or payment status", async () => {
    const { app } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { categories: [category], packages: [pkg] },
    });

    const manipulated = await request(app)
      .post("/api/v1/bookings")
      .send(bookingRequest({ pricePerPerson: 1, totalAmount: 100, paymentStatus: "Paid", status: "Completed" }));
    expect(manipulated.status).toBe(400);
  });

  it("validates event date, guest count, minimum guests, and missing packages", async () => {
    const { app } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { categories: [category], packages: [pkg] },
    });

    const past = await request(app)
      .post("/api/v1/bookings")
      .send(bookingRequest({ eventDate: "2020-01-01T00:00:00.000Z" }));
    expect(past.status).toBe(400);

    const belowMinimum = await request(app).post("/api/v1/bookings").send(bookingRequest({ guestCount: 10 }));
    expect(belowMinimum.status).toBe(400);

    const invalidGuests = await request(app).post("/api/v1/bookings").send(bookingRequest({ guestCount: 0 }));
    expect(invalidGuests.status).toBe(400);

    const missing = await request(app).post("/api/v1/bookings").send(bookingRequest({ packageId: "missing" }));
    expect(missing.status).toBe(404);
  });

  it("enforces ownership and required authentication", async () => {
    const booking = makeBooking(pkg, { customerId: "customer-2" });
    const customer = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [booking] },
    });

    const forbidden = await request(customer.app).get(`/api/v1/bookings/${booking._id}`);
    expect(forbidden.status).toBe(403);

    const unauth = createTestApp({ seed: { packages: [pkg], bookings: [booking] } });
    const unauthorized = await request(unauth.app).get("/api/v1/bookings");
    expect(unauthorized.status).toBe(401);
  });

  it("lets customers cancel only their own pending requests", async () => {
    const pending = makeBooking(pkg, { customerId: "customer-1" });
    const confirmed = makeBooking(pkg, {
      _id: "booking-confirmed",
      customerId: "customer-1",
      status: "Confirmed",
    });
    const { app } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [pending, confirmed] },
    });

    const cancelled = await request(app)
      .post(`/api/v1/bookings/${pending._id}/cancel`)
      .send({ reason: "Change of plan" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("Cancelled");

    const alreadyConfirmed = await request(app)
      .post(`/api/v1/bookings/${confirmed._id}/cancel`)
      .send({ reason: "Too late" });
    expect(alreadyConfirmed.status).toBe(409);
  });

  it("filters booking lists by role and query parameters", async () => {
    const own = makeBooking(pkg, { customerId: "customer-1", customerName: "Alice" });
    const other = makeBooking(pkg, { customerId: "customer-2", customerName: "Bob", status: "Confirmed" });
    const { app } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [own, other] },
    });

    const list = await request(app).get("/api/v1/bookings").query({ status: "Pending", customerName: "Alice" });
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0].customerName).toBe("Alice");

    const admin = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { packages: [pkg], bookings: [own, other] },
    });
    const all = await request(admin.app).get("/api/v1/bookings");
    expect(all.body.data.total).toBe(2);
  });
});

describe("Phase 4 manager booking decisions and event workflow", () => {
  it("accepts and rejects only pending requests owned by the manager", async () => {
    const pending = makeBooking(pkg);
    const toReject = makeBooking(pkg, { _id: "booking-reject" });
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { packages: [pkg], bookings: [pending, toReject] },
    });

    const accepted = await request(app).post(`/api/v1/bookings/${pending._id}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.status).toBe("Confirmed");

    const duplicate = await request(app).post(`/api/v1/bookings/${pending._id}/accept`);
    expect(duplicate.status).toBe(409);

    const rejected = await request(app)
      .post(`/api/v1/bookings/${toReject._id}/reject`)
      .send({ reason: "Venue unavailable" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe("Rejected");
    expect(rejected.body.data.rejectionReason).toBe("Venue unavailable");

    const noReason = await request(app).post(`/api/v1/bookings/${toReject._id}/reject`).send({});
    expect(noReason.status).toBe(400);

    const otherManager = createTestApp({
      role: "manager",
      userId: "manager-2",
      seed: { packages: [pkg], bookings: [pending] },
    });
    const forbidden = await request(otherManager.app).post(`/api/v1/bookings/${pending._id}/accept`);
    expect(forbidden.status).toBe(403);
    expect(store.bookings[0].status).toBe("Confirmed");
  });

  it("moves events through Confirmed -> Preparation -> In Progress -> Completed only", async () => {
    const booking = makeBooking(pkg, { status: "Confirmed" });
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { packages: [pkg], bookings: [booking] },
    });

    const invalidSkip = await request(app)
      .patch(`/api/v1/bookings/${booking._id}/status`)
      .send({ status: "Completed" });
    expect(invalidSkip.status).toBe(409);

    const preparation = await request(app)
      .patch(`/api/v1/bookings/${booking._id}/status`)
      .send({ status: "Preparation" });
    expect(preparation.status).toBe(200);

    const inProgress = await request(app)
      .patch(`/api/v1/bookings/${booking._id}/status`)
      .send({ status: "In Progress" });
    expect(inProgress.status).toBe(200);

    const completed = await request(app)
      .patch(`/api/v1/bookings/${booking._id}/status`)
      .send({ status: "Completed" });
    expect(completed.status).toBe(200);
    expect(completed.body.data.status).toBe("Completed");
    expect(completed.body.data.awaitingPayment).toBe(true);
    expect(store.bookings[0].completedAt).toBeDefined();

    const customer = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [booking] },
    });
    const forbidden = await request(customer.app)
      .patch(`/api/v1/bookings/${booking._id}/status`)
      .send({ status: "Preparation" });
    expect(forbidden.status).toBe(403);
  });

  it("preserves historical package price and menu after the package changes", async () => {
    const booking = makeBooking(pkg);
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { packages: [pkg], bookings: [booking] },
    });

    store.packages[0].pricePerPerson = 999;
    store.packages[0].menuItems = makeMenu([{ name: "New Menu", description: "Updated menu item", category: "Main" }]);

    const res = await request(app).get(`/api/v1/bookings/${booking._id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.pricePerPerson).toBe(500);
    expect(res.body.data.totalAmount).toBe(50000);
    expect(res.body.data.menuItems[0].name).toBe("Chicken Biryani");
  });
});
