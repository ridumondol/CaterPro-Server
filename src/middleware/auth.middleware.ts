import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ObjectId } from "mongodb";
import { getCollections } from "../config/db.js";
import { env } from "../config/env.js";
import type {
  AuthenticatedRequest,
  UserDocument,
  UserRole,
} from "../types/auth.types.js";
import { AppError } from "../utils/AppError.js";

export type FindUserByIdFn = (
  userId: string,
  email?: string
) => Promise<UserDocument | null>;

export interface AuthMiddlewareOptions {
  jwks?: JWTVerifyGetKey;
  jwksUrl?: string;
  issuer?: string;
  audience?: string;
  findUserById?: FindUserByIdFn;
}

export async function defaultFindUserById(
  userId: string,
  email?: string
): Promise<UserDocument | null> {
  const { users } = getCollections();
  const filters: Array<Record<string, unknown>> = [{ _id: userId }];
  if (ObjectId.isValid(userId)) {
    filters.unshift({ _id: new ObjectId(userId) });
  }
  const dbUser = await users.findOne({ $or: filters } as Record<string, unknown>);
  if (dbUser) {
    console.info("[auth-debug] user lookup", {
      databaseName: users.dbName,
      collectionName: users.collectionName,
      lookupStrategy: ObjectId.isValid(userId)
        ? "mongodb_objectid_or_string_id"
        : "mongodb_string_id",
      matchedBy: "id",
      matchFound: true,
    });
    return dbUser;
  }
  if (email) {
    const emailUser = await users.findOne({ email: email.toLowerCase() });
    console.info("[auth-debug] user lookup", {
      databaseName: users.dbName,
      collectionName: users.collectionName,
      lookupStrategy: "normalized_email_fallback",
      matchedBy: emailUser ? "email" : "none",
      matchFound: Boolean(emailUser),
    });
    return emailUser;
  }
  console.info("[auth-debug] user lookup", {
    databaseName: users.dbName,
    collectionName: users.collectionName,
    lookupStrategy: ObjectId.isValid(userId)
      ? "mongodb_objectid_or_string_id"
      : "mongodb_string_id",
    matchedBy: "none",
    matchFound: false,
  });
  return null;
}

function normalizeUserRole(role: unknown): UserRole {
  if (role === "admin" || role === "manager" || role === "customer") {
    return role;
  }
  return "customer";
}

export function createAuthMiddleware(options: AuthMiddlewareOptions = {}) {
  let cachedJwks: JWTVerifyGetKey | undefined = options.jwks;

  const getJwks = (): JWTVerifyGetKey => {
    if (!cachedJwks) {
      const url = options.jwksUrl || env.betterAuthJwksUrl;
      cachedJwks = createRemoteJWKSet(new URL(url));
    }
    return cachedJwks;
  };

  const findUserById = options.findUserById || defaultFindUserById;
  const issuer = options.issuer ?? env.betterAuthIssuer;
  const audience = options.audience ?? env.betterAuthAudience;

  return async function verifyAuth(
    req: Request,
    _res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith("Bearer ")) {
        throw new AppError(
          401,
          "Authentication token is missing or malformed",
          "UNAUTHORIZED"
        );
      }

      const token = authHeader.slice(7).trim();
      if (!token) {
        throw new AppError(
          401,
          "Authentication token is missing",
          "UNAUTHORIZED"
        );
      }

      const verifyOptions: { issuer?: string; audience?: string } = {};
      if (issuer) verifyOptions.issuer = issuer;
      if (audience) verifyOptions.audience = audience;

      let payload;
      try {
        ({ payload } = await jwtVerify(token, getJwks(), verifyOptions));
      } catch (error: unknown) {
        const code = error instanceof Error && "code" in error
          ? String((error as Error & { code?: unknown }).code ?? "")
          : "";
        // A JWKS timeout or network failure says nothing about token validity.
        // Keep those failures retryable instead of converting them into logout.
        if (code === "ERR_JWKS_TIMEOUT" || !(error instanceof joseErrors.JOSEError)) {
          console.warn("[auth-debug] JWT verification unavailable", {
            endpoint: req.path,
            httpStatus: 503,
            errorCode: "AUTH_VERIFICATION_UNAVAILABLE",
            errorType: error instanceof Error ? error.name : "unknown",
          });
          throw new AppError(
            503,
            "Authentication verification is temporarily unavailable",
            "AUTH_VERIFICATION_UNAVAILABLE"
          );
        }
        throw new AppError(401, "Invalid or expired authentication token", "INVALID_TOKEN");
      }

      const userId =
        typeof payload.sub === "string" && payload.sub.length > 0
          ? payload.sub
          : typeof payload.id === "string"
            ? payload.id
            : "";

      if (!userId) {
        throw new AppError(
          401,
          "Token payload missing subject identifier",
          "INVALID_TOKEN"
        );
      }

      const payloadEmail =
        typeof payload.email === "string" ? payload.email : undefined;
      const dbUser = await findUserById(userId, payloadEmail);
      if (!dbUser) {
        throw new AppError(
          401,
          "Authenticated user account no longer exists",
          "USER_NOT_FOUND"
        );
      }

      if (dbUser.isActive === false) {
        throw new AppError(
          403,
          "Your account has been deactivated. Contact an administrator.",
          "ACCOUNT_DEACTIVATED"
        );
      }

      (req as AuthenticatedRequest).user = {
        id:
          dbUser._id instanceof ObjectId
            ? dbUser._id.toHexString()
            : String(dbUser._id),
        email: dbUser.email,
        name: dbUser.name,
        role: normalizeUserRole(dbUser.role),
        isActive: dbUser.isActive ?? true,
      };

      next();
    } catch (error: unknown) {
      if (error instanceof AppError) {
        next(error);
        return;
      }
      console.warn("[auth-debug] Authenticated user lookup unavailable", {
        endpoint: req.path,
        httpStatus: 503,
        errorCode: "AUTH_USER_LOOKUP_UNAVAILABLE",
        errorType: error instanceof Error ? error.name : "unknown",
      });
      next(new AppError(503, "Authentication is temporarily unavailable", "AUTH_USER_LOOKUP_UNAVAILABLE"));
    }
  };
}

export const verifyAuth = createAuthMiddleware();
