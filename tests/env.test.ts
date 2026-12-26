import { describe, expect, it, vi } from "vitest";

// Keep the real .env file out of tests; parseEnv is always called with injected values.
vi.mock("dotenv", () => ({ default: { config: () => ({ parsed: {} }) } }));

import { isLoopbackHost, parseEnv } from "../src/config/env.js";

const validProdEnv = {
  NODE_ENV: "production",
  CLIENT_URL: "https://app.example.invalid/, https://admin.example.invalid",
  SERVER_PUBLIC_URL: "https://api.example.invalid",
  MONGODB_URI: "mongodb+srv://cluster.example.invalid/caterpro",
  MONGODB_DB_NAME: "caterpro",
  BETTER_AUTH_URL: "https://app.example.invalid",
  BETTER_AUTH_JWKS_URL: "https://app.example.invalid/api/auth/jwks",
  BETTER_AUTH_ISSUER: "https://app.example.invalid",
  BETTER_AUTH_AUDIENCE: "https://app.example.invalid",
};

describe("Server environment validation", () => {
  it("keeps development defaults when NODE_ENV is not production", () => {
    const parsed = parseEnv({ NODE_ENV: "development" });
    expect(parsed.port).toBe(5000);
    expect(parsed.clientUrl).toBe("http://localhost:3000");
    expect(parsed.serverPublicUrl).toBe("http://localhost:5000");
    expect(parsed.mongodbUri).toBe("mongodb://127.0.0.1:27017?retryWrites=false");
    expect(parsed.mongodbDbName).toBe("caterpro_local");
    expect(parsed.betterAuthUrl).toBe("http://localhost:3000");
    expect(parsed.betterAuthJwksUrl).toBe("http://localhost:3000/api/auth/jwks");
  });

  it("disables retryable writes while preserving MongoDB URI parameters and credentials", () => {
    const parsed = parseEnv({
      NODE_ENV: "development",
      MONGODB_URI:
        "mongodb+srv://user:password@cluster.example.invalid/caterpro?retryWrites=true&w=majority&appName=CaterPro",
    });
    const uri = new URL(parsed.mongodbUri);

    expect(uri.username).toBe("user");
    expect(uri.password).toBe("password");
    expect(uri.pathname).toBe("/caterpro");
    expect(uri.searchParams.get("w")).toBe("majority");
    expect(uri.searchParams.get("appName")).toBe("CaterPro");
    expect(uri.searchParams.getAll("retryWrites")).toEqual(["false"]);
  });

  it("derives development verification settings from the canonical auth origin", () => {
    const parsed = parseEnv({
      NODE_ENV: "development",
      BETTER_AUTH_URL: "http://localhost:3100/",
    });
    expect(parsed.betterAuthJwksUrl).toBe("http://localhost:3100/api/auth/jwks");
    expect(parsed.betterAuthIssuer).toBe("http://localhost:3100");
    expect(parsed.betterAuthAudience).toBe("http://localhost:3100");

    expect(() =>
      parseEnv({
        NODE_ENV: "development",
        BETTER_AUTH_URL: "http://localhost:3100",
        BETTER_AUTH_ISSUER: "http://localhost:3000",
      })
    ).toThrowError(/BETTER_AUTH_ISSUER/);
  });

  it("accepts a valid production environment and normalizes CLIENT_URL", () => {
    const parsed = parseEnv(validProdEnv);
    expect(parsed.nodeEnv).toBe("production");
    expect(parsed.clientUrl).toBe("https://app.example.invalid,https://admin.example.invalid");
    expect(parsed.serverPublicUrl).toBe("https://api.example.invalid");
  });

  it("rejects production JWKS, issuer, and audience values that differ from the auth origin", () => {
    const invalidAuthSettings = [
      {
        key: "BETTER_AUTH_JWKS_URL",
        value: "https://wrong.example.invalid/api/auth/jwks",
      },
      {
        key: "BETTER_AUTH_ISSUER",
        value: "https://wrong.example.invalid",
      },
      {
        key: "BETTER_AUTH_AUDIENCE",
        value: "https://wrong.example.invalid",
      },
    ] as const;

    for (const { key, value } of invalidAuthSettings) {
      expect(() => parseEnv({ ...validProdEnv, [key]: value })).toThrowError(
        new RegExp(key)
      );
    }

    const parsed = parseEnv(validProdEnv);
    expect(parsed.betterAuthJwksUrl).toBe("https://app.example.invalid/api/auth/jwks");
    expect(parsed.betterAuthIssuer).toBe("https://app.example.invalid");
    expect(parsed.betterAuthAudience).toBe("https://app.example.invalid");
  });

  it("requires a canonical HTTPS origin for production BetterAuth", () => {
    expect(() =>
      parseEnv({
        ...validProdEnv,
        BETTER_AUTH_URL: "https://app.example.invalid/auth",
      })
    ).toThrowError(/BETTER_AUTH_URL/);
    expect(() =>
      parseEnv({
        ...validProdEnv,
        BETTER_AUTH_URL: "http://app.example.invalid",
      })
    ).toThrowError(/BETTER_AUTH_URL/);
  });

  it("fails in production when required variables are missing", () => {
    expect(() => parseEnv({ NODE_ENV: "production" })).toThrowError(
      /CLIENT_URL.*MONGODB_URI.*MONGODB_DB_NAME.*BETTER_AUTH_URL.*BETTER_AUTH_JWKS_URL.*BETTER_AUTH_ISSUER.*BETTER_AUTH_AUDIENCE.*SERVER_PUBLIC_URL/
    );
  });

  it("rejects a non-canonical MongoDB database name in production", () => {
    expect(() =>
      parseEnv({
        ...validProdEnv,
        MONGODB_DB_NAME: "caterpro_local",
      })
    ).toThrowError(/MONGODB_DB_NAME/);
  });

  it("fails in production when URLs point to localhost, 127.0.0.1, or 0.0.0.0", () => {
    expect(() =>
      parseEnv({
        ...validProdEnv,
        CLIENT_URL: "http://localhost:3000",
        MONGODB_URI: "mongodb://127.0.0.1:27017/caterpro",
        BETTER_AUTH_URL: "http://0.0.0.0:3000",
      })
    ).toThrowError(/CLIENT_URL.*MONGODB_URI.*BETTER_AUTH_URL/);
  });

  it("rejects loopback MongoDB destinations in production and accepts remote hosts", () => {
    expect(isLoopbackHost("cluster.example.invalid")).toBe(false);
    for (const hostname of ["localhost", "db.localhost", "127.0.0.1", "127.20.30.40", "0.0.0.0", "::", "::1", "[::1]", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isLoopbackHost(hostname)).toBe(true);
      expect(() => parseEnv({ ...validProdEnv, MONGODB_URI: `mongodb://${hostname.includes(":") ? `[${hostname.replace(/^\[|\]$/g, "")}]` : hostname}:27017/caterpro` })).toThrow(/MONGODB_URI/);
    }
  });

  it("fails in production when SERVER_PUBLIC_URL is not an https origin", () => {
    const invalidServerUrls = [
      "http://api.example.invalid",
      "https://localhost:5000",
      "https://127.0.0.1:5000",
      "https://0.0.0.0:5000",
      "https://api.example.invalid/",
      "https://api.example.invalid/api/v1",
      "https://api.example.invalid?key=value",
    ];

    for (const serverPublicUrl of invalidServerUrls) {
      expect(() => parseEnv({ ...validProdEnv, SERVER_PUBLIC_URL: serverPublicUrl })).toThrowError(
        /SERVER_PUBLIC_URL/
      );
    }
  });

  it("rejects wildcard and empty entries in CLIENT_URL in production", () => {
    expect(() =>
      parseEnv({ ...validProdEnv, CLIENT_URL: "*" })
    ).toThrowError(/CLIENT_URL/);

    expect(() =>
      parseEnv({ ...validProdEnv, CLIENT_URL: "https://app.example.invalid, ," })
    ).toThrowError(/CLIENT_URL/);

    expect(() =>
      parseEnv({ ...validProdEnv, CLIENT_URL: "http://app.example.invalid" })
    ).toThrowError(/CLIENT_URL/);
  });

  it("requires complete SSLCommerz credentials and an explicit production mode", () => {
    expect(() =>
      parseEnv({
        ...validProdEnv,
        SSLCZ_STORE_ID: "sandbox-store",
        SSLCZ_STORE_PASSWD: "placeholder",
      })
    ).toThrowError(/SSLCZ_IS_LIVE/);

    expect(() =>
      parseEnv({
        ...validProdEnv,
        SSLCZ_IS_LIVE: "true",
      })
    ).toThrowError(/SSLCZ_STORE_ID.*SSLCZ_STORE_PASSWD/);

    expect(() =>
      parseEnv({
        ...validProdEnv,
        SSLCZ_STORE_ID: "sandbox-store",
        SSLCZ_STORE_PASSWD: "placeholder",
        SSLCZ_IS_LIVE: "sandbox",
      })
    ).toThrowError(/SSLCZ_IS_LIVE/);

    expect(() =>
      parseEnv({
        ...validProdEnv,
        SSLCZ_STORE_ID: "test-store",
        SSLCZ_STORE_PASSWD: "placeholder",
        SSLCZ_IS_LIVE: "false",
      })
    ).not.toThrow();
  });
});

it("Preview deployment uses an isolated MongoDB database", () => {
  const previewEnv = {
    ...validProdEnv,
    CATERPRO_DEPLOYMENT_ENV: "preview",
    MONGODB_DB_NAME: "caterpro_preview",
  };

  expect(parseEnv(previewEnv).mongodbDbName).toBe("caterpro_preview");

  expect(() =>
    parseEnv({
      ...validProdEnv,
      CATERPRO_DEPLOYMENT_ENV: "preview",
      MONGODB_DB_NAME: "caterpro",
    })
  ).toThrow(/MONGODB_DB_NAME/);
});

it("Production deployment cannot use the Preview database", () => {
  expect(() =>
    parseEnv({
      ...validProdEnv,
      MONGODB_DB_NAME: "caterpro_preview",
    })
  ).toThrow(/MONGODB_DB_NAME/);
});

it("Unknown deployment target is rejected", () => {
  expect(() =>
    parseEnv({
      ...validProdEnv,
      CATERPRO_DEPLOYMENT_ENV: "staging",
      MONGODB_DB_NAME: "caterpro",
    })
  ).toThrow(/CATERPRO_DEPLOYMENT_ENV/);
});
