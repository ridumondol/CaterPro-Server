import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { changePasswordSchema } from "../src/routes/auth.routes.js";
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

    const rejectedPayloads = [
      { currentPassword: "", newPassword: "Abcd 123" },
      { currentPassword: "old", newPassword: "abcdefgh" },
      { currentPassword: "old", newPassword: "12345678" },
      { currentPassword: "old", newPassword: "abc1234" },
      { currentPassword: "old", newPassword: "a1" + "x".repeat(127) },
    ];
    for (const payload of rejectedPayloads) {
      const authRejected = await request(authedApp)
        .patch("/api/v1/auth/password-change")
        .send(payload);
      const userRejected = await request(authedApp)
        .patch("/api/v1/users/password-change")
        .send(payload);
      expect(authRejected.status).toBe(400);
      expect(userRejected.status).toBe(400);
      expect(authRejected.body.code).toBe("VALIDATION_ERROR");
      expect(userRejected.body.code).toBe("VALIDATION_ERROR");
    }
  });

  it("validates password-change policy without trimming and preserves password whitespace", () => {
    const strong = "Abcd 123";
    const parsed = changePasswordSchema.parse({
      currentPassword: "  old password  ",
      newPassword: ` ${strong} `,
    });
    expect(parsed.currentPassword).toBe("  old password  ");
    expect(parsed.newPassword).toBe(` ${strong} `);

    expect(
      changePasswordSchema.safeParse({
        currentPassword: "   ",
        newPassword: strong,
      }).success
    ).toBe(true);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "",
        newPassword: strong,
      }).success
    ).toBe(false);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "old",
        newPassword: "abcdefgh",
      }).success
    ).toBe(false);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "old",
        newPassword: "12345678",
      }).success
    ).toBe(false);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "old",
        newPassword: "Abcd 123",
      }).success
    ).toBe(true);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "old",
        newPassword: "a1" + "x".repeat(126),
      }).success
    ).toBe(true);
    expect(
      changePasswordSchema.safeParse({
        currentPassword: "old",
        newPassword: "a1" + "x".repeat(127),
      }).success
    ).toBe(false);
  });
});
