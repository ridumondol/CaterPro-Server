import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const LOCAL_MONGODB_URI = "mongodb://127.0.0.1:27017";

function disableMongoRetryWrites(uri: string): string {
  const normalizedUri = new URL(uri);
  normalizedUri.searchParams.set("retryWrites", "false");
  return normalizedUri.toString();
}
const LOCAL_MONGODB_DB_NAME = "caterpro_local";
const LOCAL_SERVER_PUBLIC_URL = "http://localhost:5000";
const DISALLOWED_PROD_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (DISALLOWED_PROD_HOSTS.has(normalized) || normalized === "::" || normalized === "localhost.localdomain" || normalized.endsWith(".localhost")) return true;
  const octets = normalized.split(".");
  if (octets.length === 4 && octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) {
    const first = Number(octets[0]);
    if (first === 127 || first === 0) return true;
  }
  if (normalized.includes(":")) {
    if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
    const mapped = normalized.match(/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped && isLoopbackHost(mapped[1])) return true;
    const hexMapped = normalized.match(/^(?:::ffff:|0:0:0:0:0:ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const firstOctet = Number.parseInt(hexMapped[1], 16) >> 8;
      if (firstOctet === 127 || firstOctet === 0) return true;
    }
  }
  return false;
}

function isValidMongoUri(uri: string): boolean {
  const trimmed = uri.trim();
  if (!trimmed) return false;
  if (!trimmed.startsWith("mongodb://") && !trimmed.startsWith("mongodb+srv://")) {
    return false;
  }

  try {
    const url = new URL(trimmed);
    return Boolean(url.hostname);
  } catch {
    return false;
  }
}

function isAbsoluteHttpUrl(value: string): URL | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url;
  } catch {
    return null;
  }
}

function canonicalHttpsOrigin(value: string): string | null {
  const url = isAbsoluteHttpUrl(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    isLoopbackHost(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

function canonicalHttpOrigin(value: string): string | null {
  const url = isAbsoluteHttpUrl(value);
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

function canonicalHttpUrl(value: string): string | null {
  const url = isAbsoluteHttpUrl(value);
  if (!url || url.username || url.password || url.search || url.hash) return null;
  return url.href.replace(/\/+$/, "");
}

function canonicalHttpsUrl(value: string): string | null {
  const url = isAbsoluteHttpUrl(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    isLoopbackHost(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.href.replace(/\/+$/, "");
}

function isValidServerPublicUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.endsWith("/")) return false;
  if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(trimmed)) return false;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return false;
    if (isLoopbackHost(url.hostname)) return false;
    if (url.username || url.password) return false;
    if (url.pathname !== "/" || url.search || url.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizeClientOrigins(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function validateClientUrl(raw: string, isProd: boolean): boolean {
  const parts = raw.split(",");
  if (parts.length === 0) return false;

  for (const part of parts) {
    const trimmed = part.trim().replace(/\/+$/, "");
    if (!trimmed || trimmed === "*") return false;
    const url = isAbsoluteHttpUrl(trimmed);
    if (!url || (isProd && url.protocol !== "https:")) return false;
    if (isProd && isLoopbackHost(url.hostname)) return false;
  }
  return true;
}

const devEnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(5000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  CLIENT_URL: z.string().default("http://localhost:3000"),
  SERVER_PUBLIC_URL: z
    .string()
    .trim()
    .min(1, "SERVER_PUBLIC_URL cannot be empty")
    .default(LOCAL_SERVER_PUBLIC_URL),
  MONGODB_URI: z
    .string()
    .trim()
    .refine(
      isValidMongoUri,
      "MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string"
    )
    .default(LOCAL_MONGODB_URI),
  MONGODB_DB_NAME: z
    .string()
    .trim()
    .min(1, "MONGODB_DB_NAME cannot be empty")
    .default(LOCAL_MONGODB_DB_NAME),
  BETTER_AUTH_URL: z.string().default("http://localhost:3000"),
  BETTER_AUTH_JWKS_URL: z
    .string()
    .default("http://localhost:3000/api/auth/jwks"),
  BETTER_AUTH_ISSUER: z.string().default("http://localhost:3000"),
  BETTER_AUTH_AUDIENCE: z.string().default("http://localhost:3000"),
  SSLCZ_STORE_ID: z.string().default(""),
  SSLCZ_STORE_PASSWD: z.string().default(""),
  SSLCZ_IS_LIVE: z
    .string()
    .optional()
    .transform((value) => value?.trim().toLowerCase() === "true"),
  STRIPE_SECRET_KEY: z.string().default(""),
  STRIPE_WEBHOOK_SECRET: z.string().default(""),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_MODEL: z.string().default("gemini-2.5-flash"),
  SEED_ADMIN_NAME: z.string().default("CaterPro Admin"),
  SEED_ADMIN_EMAIL: z.string().default(""),
  SEED_ADMIN_PASSWORD: z.string().default(""),
});

export function parseEnv(rawEnv: Record<string, string | undefined>) {
  const nodeEnv = rawEnv.NODE_ENV ?? "development";
  const configuredAuthOrigin = canonicalHttpOrigin(
    rawEnv.BETTER_AUTH_URL?.trim() || "http://localhost:3000"
  );
  const authConfigFailures: string[] = [];

  if (!configuredAuthOrigin) {
    authConfigFailures.push("BETTER_AUTH_URL");
  } else {
    const configuredJwks = rawEnv.BETTER_AUTH_JWKS_URL?.trim();
    const configuredIssuer = rawEnv.BETTER_AUTH_ISSUER?.trim();
    const configuredAudience = rawEnv.BETTER_AUTH_AUDIENCE?.trim();
    if (
      configuredJwks &&
      canonicalHttpUrl(configuredJwks) !== `${configuredAuthOrigin}/api/auth/jwks`
    ) {
      authConfigFailures.push("BETTER_AUTH_JWKS_URL");
    }
    if (
      configuredIssuer &&
      canonicalHttpOrigin(configuredIssuer) !== configuredAuthOrigin
    ) {
      authConfigFailures.push("BETTER_AUTH_ISSUER");
    }
    if (
      configuredAudience &&
      canonicalHttpOrigin(configuredAudience) !== configuredAuthOrigin
    ) {
      authConfigFailures.push("BETTER_AUTH_AUDIENCE");
    }
  }

  if (nodeEnv !== "production" && authConfigFailures.length > 0) {
    throw new Error(
      `Invalid authentication environment configuration. Check these variables: ${authConfigFailures.join(", ")}`
    );
  }

  if (nodeEnv === "production") {
    const failing: string[] = [...authConfigFailures];

    const clientUrl = rawEnv.CLIENT_URL?.trim() ?? "";
    if (!clientUrl || !validateClientUrl(clientUrl, true)) {
      failing.push("CLIENT_URL");
    }

    const mongoUri = rawEnv.MONGODB_URI?.trim() ?? "";
    if (!mongoUri || !isValidMongoUri(mongoUri)) {
      failing.push("MONGODB_URI");
    } else {
      try {
        const parsedMongo = new URL(mongoUri);
        if (isLoopbackHost(parsedMongo.hostname)) {
          failing.push("MONGODB_URI");
        }
      } catch {
        failing.push("MONGODB_URI");
      }
    }

    const mongoDbName = rawEnv.MONGODB_DB_NAME?.trim() ?? "";
    if (!mongoDbName) {
      failing.push("MONGODB_DB_NAME");
    } else {
      const deploymentTarget =
        rawEnv.CATERPRO_DEPLOYMENT_ENV?.trim() || "production";

      if (
        deploymentTarget !== "production" &&
        deploymentTarget !== "preview"
      ) {
        failing.push("CATERPRO_DEPLOYMENT_ENV");
      }

      const expectedMongoDbName =
        deploymentTarget === "preview" ? "caterpro_preview" : "caterpro";

      if (mongoDbName !== expectedMongoDbName) {
        failing.push("MONGODB_DB_NAME");
      }
    }

    const requiredProdUrls = [
      "BETTER_AUTH_URL",
      "BETTER_AUTH_JWKS_URL",
      "BETTER_AUTH_ISSUER",
      "BETTER_AUTH_AUDIENCE",
    ] as const;

    for (const key of requiredProdUrls) {
      const value = rawEnv[key]?.trim() ?? "";
      const url = isAbsoluteHttpUrl(value);
      if (!url || url.protocol !== "https:" || isLoopbackHost(url.hostname)) {
        failing.push(key);
      }
    }

    const authOrigin = canonicalHttpsOrigin(rawEnv.BETTER_AUTH_URL?.trim() ?? "");
    if (!authOrigin) {
      failing.push("BETTER_AUTH_URL");
    } else {
      const jwksUrl = canonicalHttpsUrl(rawEnv.BETTER_AUTH_JWKS_URL?.trim() ?? "");
      if (jwksUrl !== `${authOrigin}/api/auth/jwks`) {
        failing.push("BETTER_AUTH_JWKS_URL");
      }
      if (
        canonicalHttpsOrigin(rawEnv.BETTER_AUTH_ISSUER?.trim() ?? "") !== authOrigin
      ) {
        failing.push("BETTER_AUTH_ISSUER");
      }
      if (
        canonicalHttpsOrigin(rawEnv.BETTER_AUTH_AUDIENCE?.trim() ?? "") !== authOrigin
      ) {
        failing.push("BETTER_AUTH_AUDIENCE");
      }
    }

    if (!isValidServerPublicUrl(rawEnv.SERVER_PUBLIC_URL?.trim() ?? "")) {
      failing.push("SERVER_PUBLIC_URL");
    }

    const sslStoreId = rawEnv.SSLCZ_STORE_ID?.trim() ?? "";
    const sslStorePasswd = rawEnv.SSLCZ_STORE_PASSWD?.trim() ?? "";
    const sslMode = rawEnv.SSLCZ_IS_LIVE?.trim().toLowerCase();
    if (Boolean(sslStoreId) !== Boolean(sslStorePasswd)) {
      failing.push("SSLCZ_STORE_ID", "SSLCZ_STORE_PASSWD");
    }
    if (sslMode !== undefined && sslMode !== "true" && sslMode !== "false") {
      failing.push("SSLCZ_IS_LIVE");
    }
    if ((sslStoreId || sslStorePasswd) && sslMode === undefined) {
      failing.push("SSLCZ_IS_LIVE");
    }
    if (sslMode === "true" && (!sslStoreId || !sslStorePasswd)) {
      failing.push("SSLCZ_STORE_ID", "SSLCZ_STORE_PASSWD");
    }

    if (failing.length > 0) {
      const unique = [...new Set(failing)];
      throw new Error(
        `Invalid production environment configuration. Check these variables: ${unique.join(", ")}`
      );
    }
  }

  const parsed = devEnvSchema.parse(rawEnv);
  const normalizedClientUrl =
    parsed.NODE_ENV === "production"
      ? normalizeClientOrigins(parsed.CLIENT_URL).join(",")
      : parsed.CLIENT_URL;

  return {
    port: parsed.PORT,
    nodeEnv: parsed.NODE_ENV,
    clientUrl: normalizedClientUrl,
    serverPublicUrl: parsed.SERVER_PUBLIC_URL,
    mongodbUri: disableMongoRetryWrites(parsed.MONGODB_URI),
    mongodbDbName: parsed.MONGODB_DB_NAME,
    betterAuthUrl: parsed.BETTER_AUTH_URL,
    betterAuthJwksUrl:
      `${configuredAuthOrigin}/api/auth/jwks`,
    betterAuthIssuer: configuredAuthOrigin,
    betterAuthAudience: configuredAuthOrigin,
    sslczStoreId: parsed.SSLCZ_STORE_ID,
    sslczStorePasswd: parsed.SSLCZ_STORE_PASSWD,
    sslczIsLive: parsed.SSLCZ_IS_LIVE,
    stripeSecretKey: parsed.STRIPE_SECRET_KEY,
    stripeWebhookSecret: parsed.STRIPE_WEBHOOK_SECRET,
    geminiApiKey: parsed.GEMINI_API_KEY,
    geminiModel: parsed.GEMINI_MODEL,
    seedAdminName: parsed.SEED_ADMIN_NAME,
    seedAdminEmail: parsed.SEED_ADMIN_EMAIL,
    seedAdminPassword: parsed.SEED_ADMIN_PASSWORD,
  };
}

export const env = parseEnv(process.env);

export function requireMongoEnv(): { uri: string; dbName: string } {
  if (!isValidMongoUri(env.mongodbUri)) {
    throw new Error(
      "MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string."
    );
  }
  if (!env.mongodbDbName.trim()) {
    throw new Error("MONGODB_DB_NAME must not be empty.");
  }
  return {
    uri: env.mongodbUri,
    dbName: env.mongodbDbName,
  };
}
