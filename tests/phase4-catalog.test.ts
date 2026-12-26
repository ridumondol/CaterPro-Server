import request from "supertest";
import { describe, expect, it } from "vitest";
import type { RequestHandler } from "express";
import { AppError } from "../src/utils/AppError.js";
import {
  createTestApp,
  makeBooking,
  makeCategory,
  makeManagerSnapshot,
  makeMenu,
  makePackage,
  makeUser,
} from "./phase4-support.js";

const category = makeCategory({ _id: "cat-wedding", name: "Wedding Catering", slug: "wedding-catering" });
const corporate = makeCategory({ _id: "cat-corporate", name: "Corporate Catering", slug: "corporate-catering" });

function packageInput(overrides: Record<string, unknown> = {}) {
  return {
    name: "Garden Wedding",
    description: "A complete garden wedding catering package",
    categoryId: "cat-wedding",
    image: null,
    additionalImages: [],
    pricePerPerson: 450,
    minimumGuests: 40,
    menuItems: [
      { name: "Chicken Biryani", description: "Aromatic rice with chicken", category: "Main", image: null },
      { name: "Mango Lassi", description: "Sweet yogurt drink", category: "Drink", image: null },
    ],
    additionalInformation: "Fresh ingredients",
    isAvailable: true,
    isFeatured: false,
    ...overrides,
  };
}

describe("Phase 4 categories", () => {
  it("lists active categories publicly and supports admin CRUD", async () => {
    const inactive = makeCategory({ _id: "cat-old", name: "Old Catering", slug: "old-catering", isActive: false });
    const { app } = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { categories: [category, inactive] },
    });

    const publicList = await request(app).get("/api/v1/categories/active");
    expect(publicList.status).toBe(200);
    expect(publicList.body.data.map((item: { name: string }) => item.name)).toEqual(["Wedding Catering"]);

    const created = await request(app).post("/api/v1/categories").send({
      name: "Birthday Catering",
      description: "Birthday event catering",
      image: null,
      isActive: true,
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ name: "Birthday Catering", slug: "birthday-catering", isActive: true });

    const duplicate = await request(app).post("/api/v1/categories").send({
      name: "Wedding Catering",
      description: "Duplicate",
    });
    expect(duplicate.status).toBe(409);

    const invalid = await request(app).post("/api/v1/categories").send({ name: "A", description: "x" });
    expect(invalid.status).toBe(400);

    const updated = await request(app)
      .patch(`/api/v1/categories/${created.body.data.id}`)
      .send({ description: "Updated birthday catering" });
    expect(updated.status).toBe(200);
    expect(updated.body.data.description).toBe("Updated birthday catering");

    const deleted = await request(app).delete(`/api/v1/categories/${created.body.data.id}`);
    expect(deleted.status).toBe(200);
    expect(deleted.body.message).toBe("Category deleted");

    const missing = await request(app).delete("/api/v1/categories/does-not-exist");
    expect(missing.status).toBe(404);
  });

  it("deactivates instead of deleting a category that is still used", async () => {
    const pkg = makePackage({ categoryId: "cat-wedding" });
    const { app } = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { categories: [category], packages: [pkg] },
    });

    const res = await request(app).delete("/api/v1/categories/cat-wedding");
    expect(res.status).toBe(200);
    expect(res.body.message).toContain("deactivated");
    expect(res.body.data.isActive).toBe(false);
  });

  it("rejects unauthenticated and non-admin category writes", async () => {
    const unauth = createTestApp();
    const unauthRes = await request(unauth.app).post("/api/v1/categories").send({ name: "Outdoor Catering" });
    expect(unauthRes.status).toBe(401);

    const customer = createTestApp({ role: "customer", userId: "customer-1" });
    const forbidden = await request(customer.app).post("/api/v1/categories").send({ name: "Outdoor Catering" });
    expect(forbidden.status).toBe(403);
  });

  it("serves only active categories on public paginated and active-list endpoints", async () => {
    const inactive = makeCategory({ _id: "cat-old", name: "Old Catering", slug: "old-catering", isActive: false });
    const { app } = createTestApp({
      seed: { categories: [category, corporate, inactive] },
    });

    const firstPage = await request(app).get("/api/v1/categories").query({ page: "1", limit: "1" });
    expect(firstPage.status).toBe(200);
    expect(firstPage.body).toMatchObject({
      success: true,
      data: {
        total: 2,
        page: 1,
        limit: 1,
      },
    });
    expect(firstPage.body.data.items).toHaveLength(1);
    expect(firstPage.body.data.items[0].name).toBe("Corporate Catering");

    const allActive = await request(app).get("/api/v1/categories").query({ page: "1", limit: "20" });
    expect(allActive.status).toBe(200);
    expect(allActive.body.data.total).toBe(2);
    expect(allActive.body.data.items.map((item: { name: string }) => item.name)).toEqual([
      "Corporate Catering",
      "Wedding Catering",
    ]);
    expect(allActive.body.data.items.every((item: { isActive: boolean }) => item.isActive === true)).toBe(true);

    const activeList = await request(app).get("/api/v1/categories/active");
    expect(activeList.status).toBe(200);
    expect(Array.isArray(activeList.body.data)).toBe(true);
    expect(activeList.body.data.map((item: { name: string }) => item.name)).toEqual([
      "Corporate Catering",
      "Wedding Catering",
    ]);
    expect(activeList.body.data.some((item: { id: string }) => item.id === "cat-old")).toBe(false);

    const invalidPage = await request(app).get("/api/v1/categories").query({ page: "0" });
    expect(invalidPage.status).toBe(400);
  });

  it("limits the paginated admin category list to admins and includes inactive categories", async () => {
    const inactive = makeCategory({ _id: "cat-old", name: "Old Catering", slug: "old-catering", isActive: false });
    const seed = { categories: [category, inactive] };

    const adminApp = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { ...seed, users: [makeUser("admin", { _id: "admin-1" })] },
    });
    const adminRes = await request(adminApp.app).get("/api/v1/categories/admin").query({ limit: "10" });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data).toMatchObject({ total: 2, page: 1, limit: 10 });
    expect(adminRes.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual([
      "cat-old",
      "cat-wedding",
    ]);

    const customerApp = createTestApp({ role: "customer", userId: "customer-1", seed });
    const forbidden = await request(customerApp.app).get("/api/v1/categories/admin");
    expect(forbidden.status).toBe(403);

    const unauthApp = createTestApp({ seed });
    const unauthorized = await request(unauthApp.app).get("/api/v1/categories/admin");
    expect(unauthorized.status).toBe(401);
  });

  it("hides inactive category details from anonymous/non-admin callers but shows them to admins", async () => {
    const inactive = makeCategory({ _id: "cat-old", name: "Old Catering", slug: "old-catering", isActive: false });
    const seed = { categories: [category, inactive] };

    const anonApp = createTestApp({ seed });
    const activeDetail = await request(anonApp.app).get("/api/v1/categories/cat-wedding");
    expect(activeDetail.status).toBe(200);
    expect(activeDetail.body.data.id).toBe("cat-wedding");
    const hiddenAnon = await request(anonApp.app).get("/api/v1/categories/cat-old");
    expect(hiddenAnon.status).toBe(404);
    expect(hiddenAnon.body.code).toBe("CATEGORY_NOT_FOUND");

    const customerApp = createTestApp({ role: "customer", userId: "customer-1", seed });
    const customerHidden = await request(customerApp.app)
      .get("/api/v1/categories/cat-old")
      .set("Authorization", "Bearer customer-token");
    expect(customerHidden.status).toBe(404);

    const adminApp = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { ...seed, users: [makeUser("admin", { _id: "admin-1" })] },
    });
    const adminVisible = await request(adminApp.app)
      .get("/api/v1/categories/cat-old")
      .set("Authorization", "Bearer admin-token");
    expect(adminVisible.status).toBe(200);
    expect(adminVisible.body.data).toMatchObject({ id: "cat-old", isActive: false });
  });

  it("treats invalid-token auth failures as anonymous and propagates auth infrastructure failures", async () => {
    const inactive = makeCategory({ _id: "cat-old", name: "Old Catering", slug: "old-catering", isActive: false });
    const seed = { categories: [category, inactive] };

    const invalidTokenGuard: RequestHandler = (_req, _res, next) => {
      next(new AppError(401, "Invalid or expired token", "INVALID_TOKEN"));
    };
    const invalidTokenApp = createTestApp({ seed, verifyAuth: invalidTokenGuard });
    const publicActive = await request(invalidTokenApp.app)
      .get("/api/v1/categories/cat-wedding")
      .set("Authorization", "Bearer expired-token");
    expect(publicActive.status).toBe(200);
    expect(publicActive.body.data.id).toBe("cat-wedding");
    const stillHidden = await request(invalidTokenApp.app)
      .get("/api/v1/categories/cat-old")
      .set("Authorization", "Bearer expired-token");
    expect(stillHidden.status).toBe(404);

    const deactivatedGuard: RequestHandler = (_req, _res, next) => {
      next(new AppError(403, "Account is deactivated", "ACCOUNT_DISABLED"));
    };
    const deactivatedApp = createTestApp({ seed, verifyAuth: deactivatedGuard });
    const deactivatedRes = await request(deactivatedApp.app)
      .get("/api/v1/categories/cat-wedding")
      .set("Authorization", "Bearer deactivated-token");
    expect(deactivatedRes.status).toBe(200);

    const unavailableGuard: RequestHandler = (_req, _res, next) => {
      next(new AppError(503, "Authentication service unavailable", "AUTH_UNAVAILABLE"));
    };
    const unavailableApp = createTestApp({ seed, verifyAuth: unavailableGuard });
    const unavailableRes = await request(unavailableApp.app)
      .get("/api/v1/categories/cat-wedding")
      .set("Authorization", "Bearer any-token");
    expect(unavailableRes.status).toBe(503);
    expect(unavailableRes.body.code).toBe("AUTH_UNAVAILABLE");
  });
});

describe("Phase 4 package catalogue queries", () => {
  const expensive = makePackage({
    _id: "pkg-expensive",
    name: "Premium Wedding",
    categoryId: "cat-wedding",
    categoryName: "Wedding Catering",
    categorySlug: "wedding-catering",
    pricePerPerson: 900,
    isFeatured: true,
    menuItems: makeMenu([{ name: "Premium Biryani", category: "Main" }]),
  });
  const cheap = makePackage({
    _id: "pkg-cheap",
    name: "Garden Wedding",
    categoryId: "cat-wedding",
    categoryName: "Wedding Catering",
    categorySlug: "wedding-catering",
    pricePerPerson: 400,
    menuItems: makeMenu([{ name: "Chicken Biryani", category: "Main" }]),
  });
  const corporate = makePackage({
    _id: "pkg-corporate",
    name: "Office Lunch",
    categoryId: "cat-corporate",
    categoryName: "Corporate Catering",
    categorySlug: "corporate-catering",
    pricePerPerson: 250,
  });

  it("returns client-compatible package shape with embedded menu and manager data", async () => {
    const { app } = createTestApp({ seed: { categories: [category, corporate], packages: [cheap] } });

    const res = await request(app).get("/api/v1/packages/pkg-cheap");
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: "pkg-cheap",
      name: "Garden Wedding",
      category: "Wedding Catering",
      pricePerPerson: 400,
      minimumGuests: 50,
      isAvailable: true,
    });
    expect(res.body.data.menuItems[0].name).toBe("Chicken Biryani");
    expect(res.body.data.manager.businessName).toBe("Manager One Catering");
  });

  it("filters, searches, sorts and paginates through backend queries", async () => {
    const { app } = createTestApp({
      seed: { categories: [category, corporate], packages: [expensive, cheap, corporate] },
    });

    const filtered = await request(app).get("/api/v1/packages").query({
      search: "Wedding",
      category: "wedding-catering",
      minPrice: "350",
      maxPrice: "500",
      sort: "price_asc",
      page: "1",
      limit: "1",
    });
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toMatchObject({ total: 1, page: 1, limit: 1 });
    expect(filtered.body.data.items[0].id).toBe("pkg-cheap");

    const sorted = await request(app).get("/api/v1/packages").query({ sort: "price_desc" });
    expect(sorted.status).toBe(200);
    expect(sorted.body.data.items.map((item: { id: string }) => item.id)).toEqual([
      "pkg-expensive",
      "pkg-cheap",
      "pkg-corporate",
    ]);

    const featured = await request(app).get("/api/v1/packages").query({ featured: "true" });
    expect(featured.status).toBe(200);
    expect(featured.body.data.total).toBe(1);
    expect(featured.body.data.items[0].id).toBe("pkg-expensive");

    const paged = await request(app).get("/api/v1/packages").query({ page: "2", limit: "2" });
    expect(paged.status).toBe(200);
    expect(paged.body.data.total).toBe(3);
    expect(paged.body.data.items).toHaveLength(1);
  });

  it("rejects invalid query values and hides unavailable packages", async () => {
    const { app, store } = createTestApp({ seed: { categories: [category], packages: [cheap] } });

    const invalid = await request(app).get("/api/v1/packages").query({ minPrice: "abc", sort: "random" });
    expect(invalid.status).toBe(400);

    store.packages[0].isAvailable = false;
    const hidden = await request(app).get("/api/v1/packages/pkg-cheap");
    expect(hidden.status).toBe(404);
  });
});

describe("Phase 4 manager package writes", () => {
  const managerUser = makeUser("manager", { _id: "manager-1", businessProfile: {
    businessName: "Manager One Catering",
    businessPhone: "01700000000",
    businessAddress: "Dhaka",
    isVerified: true,
  } });

  it("creates and updates packages with menus embedded in the package document", async () => {
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { users: [managerUser], categories: [category] },
    });

    const created = await request(app).post("/api/v1/packages").send(packageInput());
    expect(created.status).toBe(201);
    expect(created.body.data.menuItems).toHaveLength(2);
    expect(store.packages[0].menuItems[0].name).toBe("Chicken Biryani");

    const noMenuRoute = await request(app).get("/api/v1/menus");
    expect(noMenuRoute.status).toBe(404);

    const updated = await request(app)
      .patch(`/api/v1/packages/${created.body.data.id}`)
      .send({ menuItems: [{ name: "Beef Khichdi", description: "Spicy beef rice", category: "Main" }], pricePerPerson: 520 });
    expect(updated.status).toBe(200);
    expect(updated.body.data.menuItems).toHaveLength(1);
    expect(updated.body.data.menuItems[0].name).toBe("Beef Khichdi");
    expect(updated.body.data.pricePerPerson).toBe(520);
  });

  it("enforces ownership and validates write payloads", async () => {
    const pkg = makePackage({ managerId: "manager-1", manager: makeManagerSnapshot("manager-1") });
    const other = createTestApp({
      role: "manager",
      userId: "manager-2",
      seed: { users: [managerUser], categories: [category], packages: [pkg] },
    });

    const forbidden = await request(other.app)
      .patch(`/api/v1/packages/${pkg._id}`)
      .send({ name: "Hacked Package" });
    expect(forbidden.status).toBe(403);

    const owner = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { users: [managerUser], categories: [category], packages: [pkg] },
    });
    const invalid = await request(owner.app)
      .post("/api/v1/packages")
      .send(packageInput({ pricePerPerson: -5, menuItems: [] }));
    expect(invalid.status).toBe(400);

    const missing = await request(owner.app).patch("/api/v1/packages/missing").send({ name: "Updated" });
    expect(missing.status).toBe(404);
  });

  it("archives packages linked to bookings and keeps booking history intact", async () => {
    const pkg = makePackage({ managerId: "manager-1", manager: makeManagerSnapshot("manager-1") });
    const booking = makeBookingForPackage(pkg);
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { users: [managerUser], categories: [category], packages: [pkg], bookings: [booking] },
    });

    const res = await request(app).delete(`/api/v1/packages/${pkg._id}`);
    expect(res.status).toBe(200);
    expect(res.body.message).toContain("archived");
    expect(store.packages[0].isArchived).toBe(true);
    expect(store.bookings[0].packageName).toBe(pkg.name);
    expect(store.bookings[0].pricePerPersonSnapshot).toBe(pkg.pricePerPerson);

    const mine = await request(app).get("/api/v1/packages/mine");
    expect(mine.status).toBe(200);
    expect(mine.body.data.total).toBe(1);
    expect(mine.body.data.items[0].isArchived).toBe(true);
  });

  it("hard-deletes an unused package", async () => {
    const pkg = makePackage({ managerId: "manager-1", manager: makeManagerSnapshot("manager-1") });
    const { app, store } = createTestApp({
      role: "manager",
      userId: "manager-1",
      seed: { users: [managerUser], categories: [category], packages: [pkg] },
    });

    const res = await request(app).delete(`/api/v1/packages/${pkg._id}`);
    expect(res.status).toBe(200);
    expect(store.packages).toHaveLength(0);
  });
});

function makeBookingForPackage(pkg: ReturnType<typeof makePackage>) {
  return makeBooking(pkg);
}
