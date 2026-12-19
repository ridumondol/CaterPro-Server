import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const LOCAL_MONGODB_URI = "mongodb://127.0.0.1:27017";
const LOCAL_MONGODB_DB_NAME = "caterpro_local";

function isLocalMongoUri(uri: string): boolean {
  if (!uri.trim() || uri.startsWith("mongodb+srv://")) return false;

  try {
    const url = new URL(uri);
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
    return url.protocol === "mongodb:" && localHosts.has(hostname);
  } catch {
    return false;
  }
}

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(5000),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  CLIENT_URL: z.string().default("http://localhost:3000"),
  MONGODB_URI: z
    .string()
    .trim()
    .refine(
      isLocalMongoUri,
      "MONGODB_URI must use a local MongoDB instance (mongodb://localhost, 127.0.0.1, or ::1); Atlas/mongodb+srv is not allowed"
    )
    .default(LOCAL_MONGODB_URI),
  MONGODB_DB_NAME: z
    .string()
    .trim()
    .refine(
      (value) => value === LOCAL_MONGODB_DB_NAME,
      `Only the local ${LOCAL_MONGODB_DB_NAME} database is allowed in this phase`
    )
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
    .transform((v) => v === "true"),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_MODEL: z.string().default("gemini-2.5-flash"),
  SEED_ADMIN_NAME: z.string().default("CaterPro Admin"),
  SEED_ADMIN_EMAIL: z.string().default(""),
  SEED_ADMIN_PASSWORD: z.string().default(""),
});

const parsed = envSchema.parse(process.env);

export const env = {
  port: parsed.PORT,
  nodeEnv: parsed.NODE_ENV,
  clientUrl: parsed.CLIENT_URL,
  mongodbUri: parsed.MONGODB_URI,
  mongodbDbName: parsed.MONGODB_DB_NAME,
  betterAuthUrl: parsed.BETTER_AUTH_URL,
  betterAuthJwksUrl: parsed.BETTER_AUTH_JWKS_URL,
  betterAuthIssuer: parsed.BETTER_AUTH_ISSUER,
  betterAuthAudience: parsed.BETTER_AUTH_AUDIENCE,
  sslczStoreId: parsed.SSLCZ_STORE_ID,
  sslczStorePasswd: parsed.SSLCZ_STORE_PASSWD,
  sslczIsLive: parsed.SSLCZ_IS_LIVE,
  geminiApiKey: parsed.GEMINI_API_KEY,
  geminiModel: parsed.GEMINI_MODEL,
  seedAdminName: parsed.SEED_ADMIN_NAME,
  seedAdminEmail: parsed.SEED_ADMIN_EMAIL,
  seedAdminPassword: parsed.SEED_ADMIN_PASSWORD,
};

export function requireMongoEnv(): { uri: string; dbName: string } {
  if (!isLocalMongoUri(env.mongodbUri)) {
    throw new Error(
      "Only a local MongoDB URI is allowed. Atlas/mongodb+srv connections are disabled in this phase."
    );
  }
  if (env.mongodbDbName !== LOCAL_MONGODB_DB_NAME) {
    throw new Error(`Only the ${LOCAL_MONGODB_DB_NAME} database is allowed in this phase.`);
  }
  return {
    uri: env.mongodbUri,
    dbName: env.mongodbDbName,
  };
}
