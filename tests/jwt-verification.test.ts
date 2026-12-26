import request from "supertest";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
} from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  createAuthMiddleware,
  type FindUserByIdFn,
} from "../src/middleware/auth.middleware.js";
import type { UserDocument, UserRole } from "../src/types/auth.types.js";

const issuer = "https://auth.caterpro.test";
const audience = "https://api.caterpro.test";
const now = new Date("2026-01-01T00:00:00.000Z");

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let jwks: JSONWebKeySet;

beforeAll(async () => {
  const keyPair = await generateKeyPair("EdDSA");
  privateKey = keyPair.privateKey;
  const publicJwk = await exportJWK(keyPair.publicKey);
  jwks = {
    keys: [
      {
        ...publicJwk,
        kid: "test-key",
        alg: "EdDSA",
        use: "sig",
      },
    ],
  };
});

interface SignOptions {
  subject?: string;
  issuer?: string;
  audience?: string;
  expiresAt?: number;
}

async function signTestJwt(options: SignOptions = {}): Promise<string> {
  return new SignJWT({ email: "test@caterpro.com" })
    .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
    .setSubject(options.subject ?? "user-123")
    .setIssuer(options.issuer ?? issuer)
    .setAudience(options.audience ?? audience)
    .setIssuedAt()
    .setExpirationTime(options.expiresAt ?? Math.floor(Date.now() / 1000) + 900)
    .sign(privateKey);
}

function makeUser(role: UserRole, isActive = true): UserDocument {
  return {
    _id: "user-123",
    name: "Test User",
    email: "test@caterpro.com",
    emailVerified: true,
    role,
    isActive,
    createdAt: now,
    updatedAt: now,
  };
}

function makeApp(findUserById: FindUserByIdFn) {
  return createApp({
    auth: {
      verifyAuth: createAuthMiddleware({
        jwks: createLocalJWKSet(jwks),
        issuer,
        audience,
        findUserById,
      }),
      findUserById,
    },
  });
}

describe("Express JWT verification with jose", () => {
  it("accepts a valid BetterAuth-style JWT and loads the user", async () => {
    const app = makeApp(async () => makeUser("customer"));
    const token = await signTestJwt();

    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({
      id: "user-123",
      role: "customer",
      isActive: true,
    });
  });

  it("passes the verified email when resolving a user by ID fallback", async () => {
    let resolvedEmail: string | undefined;
    const app = makeApp(async (_id, email) => {
      resolvedEmail = email;
      return makeUser("admin");
    });
    const token = await signTestJwt();

    const res = await request(app)
      .get("/api/v1/auth/admin-zone")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(resolvedEmail).toBe("test@caterpro.com");
  });

  it("rejects missing, invalid, expired, wrong-issuer and wrong-audience tokens", async () => {
    const app = makeApp(async () => makeUser("customer"));
    const expired = await signTestJwt({
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });
    const wrongIssuer = await signTestJwt({ issuer: "https://other.test" });
    const wrongAudience = await signTestJwt({ audience: "https://other.test" });

    const missing = await request(app).get("/api/v1/auth/me");
    const malformed = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", "Bearer not-a-jwt");
    const expiredRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${expired}`);
    const issuerRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${wrongIssuer}`);
    const audienceRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${wrongAudience}`);

    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe("UNAUTHORIZED");
    expect(malformed.status).toBe(401);
    expect(malformed.body.code).toBe("INVALID_TOKEN");
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.code).toBe("INVALID_TOKEN");
    expect(issuerRes.status).toBe(401);
    expect(issuerRes.body.code).toBe("INVALID_TOKEN");
    expect(audienceRes.status).toBe(401);
    expect(audienceRes.body.code).toBe("INVALID_TOKEN");
  });

  it("rejects deactivated and deleted users", async () => {
    const deactivatedApp = makeApp(async () => makeUser("customer", false));
    const deletedApp = makeApp(async () => null);
    const token = await signTestJwt();

    const deactivated = await request(deactivatedApp)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);
    const deleted = await request(deletedApp)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(deactivated.status).toBe(403);
    expect(deactivated.body.code).toBe("ACCOUNT_DEACTIVATED");
    expect(deleted.status).toBe(401);
    expect(deleted.body.code).toBe("USER_NOT_FOUND");
  });

  it("keeps temporary user lookup failures retryable instead of calling them invalid tokens", async () => {
    const app = makeApp(async () => {
      throw new Error("temporary database failure");
    });
    const token = await signTestJwt();

    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("AUTH_USER_LOOKUP_UNAVAILABLE");
  });

  it("keeps JWKS timeouts retryable instead of calling tokens invalid", async () => {
    const app = createApp({
      auth: {
        verifyAuth: createAuthMiddleware({
          jwks: async () => {
            const error = new Error("temporary JWKS timeout") as Error & { code: string };
            error.code = "ERR_JWKS_TIMEOUT";
            throw error;
          },
          issuer,
          audience,
          findUserById: async () => makeUser("manager"),
        }),
      },
    });
    const token = await signTestJwt();

    const res = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("AUTH_VERIFICATION_UNAVAILABLE");
  });

  it("enforces roles using the verified token's user", async () => {
    const customerApp = makeApp(async () => makeUser("customer"));
    const adminApp = makeApp(async () => makeUser("admin"));
    const token = await signTestJwt();

    const denied = await request(customerApp)
      .get("/api/v1/auth/admin-zone")
      .set("Authorization", `Bearer ${token}`);
    const allowed = await request(adminApp)
      .get("/api/v1/auth/admin-zone")
      .set("Authorization", `Bearer ${token}`);

    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("FORBIDDEN");
    expect(allowed.status).toBe(200);
  });
});
