import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("Phase 1 server health & fallback routes", () => {
  const app = createApp();

  it("GET /api/v1/health returns 200 OK", async () => {
    const res = await request(app).get("/api/v1/health");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.service).toBe("caterpro-server");
  });

  it("GET /api/v1/unknown returns 404 JSON", async () => {
    const res = await request(app).get("/api/v1/unknown");
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});
