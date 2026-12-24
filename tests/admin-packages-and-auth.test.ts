import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { createTestApp, makeCategory, makePackage, makeUser } from "./phase4-support.js";

describe("Admin packages listing and password-change route wiring", () => {
  it("lists both visible and hidden non-archived packages for admins only", async () => {
    const category = makeCategory();
    const visiblePkg = makePackage({ _id: "pkg-visible", name: "Visible Feast", isAvailable: true });
    const hiddenPkg = makePackage({ _id: "pkg-hidden", name: "Hidden Feast", isAvailable: false });
    const archivedPkg = makePackage({ _id: "pkg-archived", name: "Archived Feast", isArchived: true });

    const adminApp = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: {
        users: [makeUser("admin", { _id: "admin-1" })],
        categories: [category],
        packages: [visiblePkg, hiddenPkg, archivedPkg],
      },
    });

    const publicRes = await request(adminApp.app).get("/api/v1/packages");
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data.items.map((p: { id: string }) => p.id)).toEqual(["pkg-visible"]);

    const adminRes = await request(adminApp.app).get("/api/v1/admin/packages");
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.total).toBe(2);
    expect(adminRes.body.data.items.map((p: { id: string }) => p.id).sort()).toEqual([
      "pkg-hidden",
      "pkg-visible",
    ]);

    const customerApp = createTestApp({ role: "customer", userId: "customer-1" });
    const forbidden = await request(customerApp.app).get("/api/v1/admin/packages");
    expect(forbidden.status).toBe(403);

    const unauthApp = createTestApp();
    const unauth = await request(unauthApp.app).get("/api/v1/admin/packages");
    expect(unauth.status).toBe(401);
  });

  it("mounts password-change on both /api/v1/auth and /api/v1/users with auth and validation", async () => {
    const unauthApp = createApp();
    const authUnauth = await request(unauthApp).patch("/api/v1/auth/password-change").send({});
    const userUnauth = await request(unauthApp).patch("/api/v1/users/password-change").send({});
    expect(authUnauth.status).toBe(401);
    expect(userUnauth.status).toBe(401);

    const authedApp = createApp({
      auth: {
        verifyAuth: (req, _res, next) => {
          (req as { user?: unknown }).user = {
            id: "user-1",
            email: "u@example.test",
            name: "User",
            role: "admin",
            isActive: true,
          };
          next();
        },
      },
    });

    const authBad = await request(authedApp)
      .patch("/api/v1/auth/password-change")
      .send({ currentPassword: "old", newPassword: "short" });
    const userBad = await request(authedApp)
      .patch("/api/v1/users/password-change")
      .send({ currentPassword: "old", newPassword: "short" });

    expect(authBad.status).toBe(400);
    expect(userBad.status).toBe(400);
    expect(authBad.body.code).toBe("VALIDATION_ERROR");
    expect(userBad.body.code).toBe("VALIDATION_ERROR");
  });
});
