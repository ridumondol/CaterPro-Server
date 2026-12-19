import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Tests must not depend on the real .env file.
vi.mock("dotenv", () => ({ default: { config: () => ({ parsed: {} }) } }));

type App = ReturnType<typeof import("../src/app.js")["createApp"]>;
let app: App;

beforeAll(async () => {
  vi.stubEnv("CLIENT_URL", "https://app.example.invalid, https://admin.example.invalid/");
  const { createApp } = await import("../src/app.js");
  app = createApp();
});

afterAll(() => {
  vi.unstubAllEnvs();
});

describe("CORS preflight", () => {
  it("answers OPTIONS before auth for an exact CLIENT_URL origin", async () => {
    const res = await request(app)
      .options("/api/v1/bookings")
      .set("Origin", "https://app.example.invalid")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type");

    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://app.example.invalid");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    expect(String(res.headers["access-control-allow-methods"])).toContain("OPTIONS");
    const headers = String(res.headers["access-control-allow-headers"]).toLowerCase();
    expect(headers).toContain("authorization");
    expect(headers).toContain("content-type");
  });

  it("does not allow an origin outside the CLIENT_URL list", async () => {
    const res = await request(app)
      .options("/api/v1/bookings")
      .set("Origin", "https://evil.example.invalid")
      .set("Access-Control-Request-Method", "POST");

    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
