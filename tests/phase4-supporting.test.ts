import request from "supertest";
import { describe, expect, it } from "vitest";
import {
  createTestApp,
  makeBooking,
  makeCategory,
  makeManagerSnapshot,
  makePackage,
  makeUser,
} from "./phase4-support.js";

const pkg = makePackage({
  _id: "pkg-review",
  managerId: "manager-1",
  manager: makeManagerSnapshot("manager-1"),
  pricePerPerson: 300,
});
const category = makeCategory({ _id: "cat-review" });

function paidBooking(overrides: Record<string, unknown> = {}) {
  return makeBooking(pkg, {
    _id: "booking-paid",
    customerId: "customer-1",
    status: "Completed",
    paymentStatus: "Paid",
    ...overrides,
  });
}

describe("Phase 4 reviews", () => {
  it("allows one review for the owner's completed and paid booking", async () => {
    const booking = paidBooking();
    const { app, store } = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { categories: [category], packages: [pkg], bookings: [booking] },
    });

    const created = await request(app).post("/api/v1/reviews").send({
      bookingId: booking._id,
      rating: 5,
      comment: "Excellent food and service",
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ rating: 5, isFeatured: true, customerId: "customer-1" });
    expect(store.reviews).toHaveLength(1);

    const duplicate = await request(app).post("/api/v1/reviews").send({
      bookingId: booking._id,
      rating: 4,
      comment: "Great food and timely service",
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe("DUPLICATE_REVIEW");
  });

  it("blocks reviews for unpaid/incomplete bookings and other customers", async () => {
    const unpaid = paidBooking({ _id: "booking-unpaid", paymentStatus: "Unpaid" });
    const owner = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [unpaid] },
    });
    const unavailable = await request(owner.app).post("/api/v1/reviews").send({
      bookingId: unpaid._id,
      rating: 5,
      comment: "Excellent catering service",
    });
    expect(unavailable.status).toBe(409);

    const paid = paidBooking();
    const other = createTestApp({
      role: "customer",
      userId: "customer-2",
      seed: { packages: [pkg], bookings: [paid] },
    });
    const forbidden = await request(other.app).post("/api/v1/reviews").send({
      bookingId: paid._id,
      rating: 5,
      comment: "Excellent catering service",
    });
    expect(forbidden.status).toBe(403);
  });

  it("validates rating/comment, lists public reviews and enforces moderation access", async () => {
    const booking = paidBooking();
    const ctx = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [pkg], bookings: [booking] },
    });

    const invalid = await request(ctx.app).post("/api/v1/reviews").send({
      bookingId: booking._id,
      rating: 6,
      comment: "Great",
    });
    expect(invalid.status).toBe(400);

    const missing = await request(ctx.app).post("/api/v1/reviews").send({
      bookingId: "missing",
      rating: 5,
      comment: "Excellent catering service",
    });
    expect(missing.status).toBe(404);

    const review = {
      _id: "review-1",
      bookingId: String(booking._id),
      packageId: String(pkg._id),
      customerId: "customer-1",
      customerName: "Customer One",
      rating: 5,
      comment: "Excellent food and service",
      isFeatured: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    ctx.store.reviews.push(review);

    const publicList = await createTestApp({ seed: { reviews: [review] } }).app;
    const listed = await request(publicList).get("/api/v1/reviews").query({ packageId: pkg._id, featured: "true" });
    expect(listed.status).toBe(200);
    expect(listed.body.data.total).toBe(1);

    const otherDelete = await request(ctx.app).delete("/api/v1/reviews/review-1");
    expect(otherDelete.status).toBe(200);

    const otherCustomer = createTestApp({
      role: "customer",
      userId: "customer-2",
      seed: { reviews: [review] },
    });
    const forbidden = await request(otherCustomer.app).delete("/api/v1/reviews/review-1");
    expect(forbidden.status).toBe(403);

    const admin = createTestApp({ role: "admin", userId: "admin-1", seed: { reviews: [review] } });
    const adminDelete = await request(admin.app).delete("/api/v1/reviews/review-1");
    expect(adminDelete.status).toBe(200);

    const missingDelete = await request(admin.app).delete("/api/v1/reviews/missing");
    expect(missingDelete.status).toBe(404);
  });
});

describe("Phase 4 analytics", () => {
  it("scopes analytics by role and rejects unauthorized access", async () => {
    const customer = createTestApp({ role: "customer", userId: "customer-1" });
    const customerRes = await request(customer.app).get("/api/v1/analytics/customer");
    expect(customerRes.status).toBe(200);
    expect(customer.analytics.customer).toHaveBeenCalledWith("customer-1");

    const customerManager = await request(customer.app).get("/api/v1/analytics/manager");
    expect(customerManager.status).toBe(403);

    const customerAdmin = await request(customer.app).get("/api/v1/analytics/admin");
    expect(customerAdmin.status).toBe(403);

    const manager = createTestApp({ role: "manager", userId: "manager-1" });
    const managerRes = await request(manager.app).get("/api/v1/analytics/manager");
    expect(managerRes.status).toBe(200);
    expect(manager.analytics.manager).toHaveBeenCalledWith("manager-1");

    const admin = createTestApp({ role: "admin", userId: "admin-1" });
    const adminRes = await request(admin.app).get("/api/v1/analytics/admin");
    expect(adminRes.status).toBe(200);
    expect(admin.analytics.admin).toHaveBeenCalled();

    const unauth = createTestApp();
    const unauthorized = await request(unauth.app).get("/api/v1/analytics/customer");
    expect(unauthorized.status).toBe(401);
  });
});

describe("Phase 4 CaterPro Assistant", () => {
  const published = makePackage({
    _id: "pkg-published",
    name: "Affordable Wedding",
    pricePerPerson: 350,
    minimumGuests: 40,
  });
  const hidden = makePackage({
    _id: "pkg-hidden",
    name: "Hidden Package",
    isAvailable: false,
  });

  it("grounds recommendations in published package data only", async () => {
    const ctx = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [published, hidden] },
    });
    ctx.generator.response = JSON.stringify({
      answer: "I recommend Affordable Wedding at 350 BDT per person.",
      packageIds: ["invented-package", "pkg-hidden"],
    });

    const res = await request(ctx.app)
      .post("/api/v1/ai/assistant")
      .send({ message: "I need catering for 60 guests. What do you suggest?" });
    expect(res.status).toBe(200);
    expect(res.body.data.packageIds).toEqual(["pkg-published"]);
    expect(res.body.data.groundedPackageIds).toEqual(["pkg-published"]);

    const prompt = ctx.generator.generate.mock.calls[0][0] as string;
    expect(prompt).toContain("Affordable Wedding");
    expect(prompt).toContain("packageIds must only contain IDs from the supplied data");
    expect(prompt).toContain("exact supplied numbers");
    expect(prompt).not.toContain("Hidden Package");
  });

  it("handles an empty catalogue, unconfigured AI, invalid input and RBAC", async () => {
    const empty = createTestApp({ role: "customer", userId: "customer-1" });
    const emptyRes = await request(empty.app)
      .post("/api/v1/ai/assistant")
      .send({ message: "Suggest a catering package for my event" });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.data.answer).toContain("no published catering packages");
    expect(empty.generator.generate).not.toHaveBeenCalled();

    const unconfigured = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { packages: [published] },
    });
    unconfigured.generator.configured = false;
    const notConfigured = await request(unconfigured.app)
      .post("/api/v1/ai/assistant")
      .send({ message: "Suggest a catering package for my event" });
    expect(notConfigured.status).toBe(503);
    expect(notConfigured.body.code).toBe("AI_NOT_CONFIGURED");

    const invalid = createTestApp({ role: "customer", userId: "customer-1" });
    const invalidRes = await request(invalid.app).post("/api/v1/ai/assistant").send({ message: "hi" });
    expect(invalidRes.status).toBe(400);

    const manager = createTestApp({ role: "manager", userId: "manager-1" });
    const forbidden = await request(manager.app)
      .post("/api/v1/ai/assistant")
      .send({ message: "Suggest a catering package for my event" });
    expect(forbidden.status).toBe(403);

    const unauth = createTestApp();
    const unauthorized = await request(unauth.app)
      .post("/api/v1/ai/assistant")
      .send({ message: "Suggest a catering package for my event" });
    expect(unauthorized.status).toBe(401);
  });
});

describe("Phase 4 contact messages", () => {
  it("stores public messages and restricts the inbox to admins", async () => {
    const publicApp = createTestApp();
    const created = await request(publicApp.app).post("/api/v1/contact").send({
      name: "Test Customer",
      email: "customer@example.com",
      subject: "Question about packages",
      message: "Could you please share your wedding package details?",
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: "Test Customer", isRead: false });
    expect(publicApp.store.contacts).toHaveLength(1);

    const invalid = await request(publicApp.app).post("/api/v1/contact").send({
      name: "A",
      email: "not-an-email",
      subject: "Hi",
      message: "Short",
    });
    expect(invalid.status).toBe(400);

    const admin = createTestApp({ role: "admin", userId: "admin-1", seed: { contacts: publicApp.store.contacts } });
    const listed = await request(admin.app).get("/api/v1/contact");
    expect(listed.status).toBe(200);
    expect(listed.body.data.total).toBe(1);

    const customer = createTestApp({ role: "customer", userId: "customer-1" });
    const forbidden = await request(customer.app).get("/api/v1/contact");
    expect(forbidden.status).toBe(403);

    const unauth = createTestApp();
    const unauthorized = await request(unauth.app).get("/api/v1/contact");
    expect(unauthorized.status).toBe(401);
  });
});

describe("Phase 4 user and role management", () => {
  const customer = makeUser("customer", { _id: "customer-1", name: "Alice Customer" });
  const manager = makeUser("manager", {
    _id: "manager-1",
    name: "Bob Manager",
    businessProfile: { businessName: "Bob Catering", isVerified: true },
  });

  it("lets admins list, view, create managers, change roles and deactivate accounts", async () => {
    const { app, store } = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { users: [customer, manager] },
    });

    const listed = await request(app).get("/api/v1/admin/users").query({ role: "manager", search: "Bob" });
    expect(listed.status).toBe(200);
    expect(listed.body.data.total).toBe(1);
    expect(listed.body.data.items[0].businessProfile.businessName).toBe("Bob Catering");

    const detail = await request(app).get("/api/v1/admin/users/customer-1");
    expect(detail.status).toBe(200);
    expect(detail.body.data).not.toHaveProperty("password");

    const created = await request(app).post("/api/v1/admin/managers").send({
      name: "New Manager",
      email: "new.manager@caterpro.test",
      password: "StrongPass123",
      phone: "01700000000",
      businessName: "New Manager Catering",
      businessDescription: "Corporate catering",
    });
    expect(created.status).toBe(201);
    expect(created.body.data.role).toBe("manager");
    expect(created.body.data).not.toHaveProperty("password");
    expect(store.users.find((item) => item.email === "new.manager@caterpro.test")?.role).toBe("manager");

    const roleChanged = await request(app)
      .patch("/api/v1/admin/users/customer-1/role")
      .send({ role: "manager" });
    expect(roleChanged.status).toBe(200);
    expect(roleChanged.body.data.role).toBe("manager");

    const deactivated = await request(app)
      .patch("/api/v1/admin/users/manager-1/status")
      .send({ isActive: false });
    expect(deactivated.status).toBe(200);
    expect(deactivated.body.data.isActive).toBe(false);
  });

  it("blocks self-demotion, invalid input, missing records and non-admin access", async () => {
    const admin = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { users: [makeUser("admin", { _id: "admin-1" }), customer] },
    });

    const selfRole = await request(admin.app)
      .patch("/api/v1/admin/users/admin-1/role")
      .send({ role: "customer" });
    expect(selfRole.status).toBe(400);

    const selfStatus = await request(admin.app)
      .patch("/api/v1/admin/users/admin-1/status")
      .send({ isActive: false });
    expect(selfStatus.status).toBe(400);

    const invalidRole = await request(admin.app)
      .patch("/api/v1/admin/users/customer-1/role")
      .send({ role: "owner" });
    expect(invalidRole.status).toBe(400);

    const missing = await request(admin.app).get("/api/v1/admin/users/missing");
    expect(missing.status).toBe(404);

    const weakPassword = await request(admin.app).post("/api/v1/admin/managers").send({
      name: "Weak Manager",
      email: "weak@caterpro.test",
      password: "123",
      businessName: "Weak Catering",
    });
    expect(weakPassword.status).toBe(400);

    const customerApp = createTestApp({
      role: "customer",
      userId: "customer-1",
      seed: { users: [customer] },
    });
    const forbidden = await request(customerApp.app).get("/api/v1/admin/users");
    expect(forbidden.status).toBe(403);

    const unauth = createTestApp();
    const unauthorized = await request(unauth.app).get("/api/v1/admin/users");
    expect(unauthorized.status).toBe(401);
  });
});
