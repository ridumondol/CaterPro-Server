import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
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
  if (dbUser) return dbUser;
  if (email) {
    return users.findOne({ email: email.toLowerCase() });
  }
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

      const { payload } = await jwtVerify(token, getJwks(), verifyOptions);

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
      next(
        new AppError(401, "Invalid or expired authentication token", "INVALID_TOKEN")
      );
    }
  };
}

export const verifyAuth = createAuthMiddleware();
