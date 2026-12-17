import dotenv from "dotenv";

dotenv.config();

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  clientUrl: process.env.CLIENT_URL || "http://localhost:3000",
  mongodbUri: process.env.MONGODB_URI || "",
  mongodbDbName: process.env.MONGODB_DB_NAME || "caterpro",
  betterAuthUrl: process.env.BETTER_AUTH_URL || "http://localhost:3000",
  betterAuthJwksUrl:
    process.env.BETTER_AUTH_JWKS_URL || "http://localhost:3000/api/auth/jwks",
  sslczStoreId: process.env.SSLCZ_STORE_ID || "",
  sslczStorePasswd: process.env.SSLCZ_STORE_PASSWD || "",
  sslczIsLive: process.env.SSLCZ_IS_LIVE === "true",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
};
