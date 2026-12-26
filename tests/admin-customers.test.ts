import { describe, expect, it } from "vitest";
import request from "supertest";
import { createTestApp, makeUser } from "./phase4-support.js";

describe("Admin customer listing and role filtering", () => {
  const customers = [
    makeUser("customer", { _id: "customer-1", name: "Ayesha Rahman", email: "ayesha@example.test" }),
    makeUser("customer", { _id: "customer-2", name: "Karim Uddin", email: "karim@example.test" }),
    makeUser("customer", { _id: "customer-3", name: "Nadia Islam", email: "nadia@example.test" }),
  ];
  const admin = makeUser("admin", { _id: "admin-1", name: "System Admin", email: "admin@example.test" });

  it("lists all registered customers matching overview count and filters by role", async () => {
    const { app } = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { users: [...customers, admin] },
    });

    const allUsersRes = await request(app).get("/api/v1/admin/users");
    expect(allUsersRes.status).toBe(200);
    expect(allUsersRes.body.success).toBe(true);
    expect(allUsersRes.body.data.total).toBe(4);
    expect(allUsersRes.body.data.items).toHaveLength(4);

    const customerRes = await request(app).get("/api/v1/admin/users").query({ role: "customer" });
    expect(customerRes.status).toBe(200);
    expect(customerRes.body.data.total).toBe(3);
    expect(customerRes.body.data.items).toHaveLength(3);
    expect(customerRes.body.data.items.every((u: { role: string }) => u.role === "customer")).toBe(true);

    const managerRes = await request(app).get("/api/v1/admin/users").query({ role: "manager" });
    expect(managerRes.status).toBe(200);
    expect(managerRes.body.data.total).toBe(0);
    expect(managerRes.body.data.items).toEqual([]);
  });

  it("supports search by name and email, pagination, and genuine empty results", async () => {
    const { app } = createTestApp({
      role: "admin",
      userId: "admin-1",
      seed: { users: [...customers, admin] },
    });

    const byName = await request(app).get("/api/v1/admin/users").query({ search: "ayesha" });
    expect(byName.status).toBe(200);
    expect(byName.body.data.total).toBe(1);
    expect(byName.body.data.items[0].name).toBe("Ayesha Rahman");

    const byEmail = await request(app).get("/api/v1/admin/users").query({ search: "karim@example" });
    expect(byEmail.status).toBe(200);
    expect(byEmail.body.data.total).toBe(1);
    expect(byEmail.body.data.items[0].email).toBe("karim@example.test");

    const page1 = await request(app).get("/api/v1/admin/users").query({ role: "customer", page: 1, limit: 2 });
    expect(page1.status).toBe(200);
    expect(page1.body.data.total).toBe(3);
    expect(page1.body.data.page).toBe(1);
    expect(page1.body.data.limit).toBe(2);
    expect(page1.body.data.items).toHaveLength(2);

    const page2 = await request(app).get("/api/v1/admin/users").query({ role: "customer", page: 2, limit: 2 });
    expect(page2.status).toBe(200);
    expect(page2.body.data.total).toBe(3);
    expect(page2.body.data.page).toBe(2);
    expect(page2.body.data.items).toHaveLength(1);

    const empty = await request(app).get("/api/v1/admin/users").query({ search: "no-such-user" });
    expect(empty.status).toBe(200);
    expect(empty.body.data.total).toBe(0);
    expect(empty.body.data.items).toEqual([]);
  });

  it("rejects unauthenticated and non-admin callers", async () => {
    const customerApp = createTestApp({ role: "customer", userId: "customer-1", seed: { users: customers } });
    const forbidden = await request(customerApp.app).get("/api/v1/admin/users");
    expect(forbidden.status).toBe(403);

    const unauthApp = createTestApp();
    const unauthorized = await request(unauthApp.app).get("/api/v1/admin/users");
    expect(unauthorized.status).toBe(401);
  });
});
