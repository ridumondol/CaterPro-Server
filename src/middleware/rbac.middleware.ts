import type { NextFunction, Request, Response } from "express";
import type {
  AuthenticatedRequest,
  AuthenticatedUser,
  UserRole,
} from "../types/auth.types.js";
import { AppError } from "../utils/AppError.js";

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      next(new AppError(401, "Authentication required", "UNAUTHORIZED"));
      return;
    }

    if (!allowedRoles.includes(authReq.user.role)) {
      next(
        new AppError(
          403,
          "You do not have permission to perform this action",
          "FORBIDDEN"
        )
      );
      return;
    }

    next();
  };
}

export type OwnershipResolver = (
  req: AuthenticatedRequest
) => string | null | undefined | Promise<string | null | undefined>;

export function assertOwnershipOrAdmin(
  user: AuthenticatedUser | undefined,
  ownerId: string | null | undefined
): void {
  if (!user) {
    throw new AppError(401, "Authentication required", "UNAUTHORIZED");
  }
  if (user.role === "admin") {
    return;
  }
  if (!ownerId || ownerId !== user.id) {
    throw new AppError(
      403,
      "Access denied: you do not own this resource",
      "FORBIDDEN_OWNERSHIP"
    );
  }
}

export function requireOwnership(resolveOwnerId: OwnershipResolver) {
  return async (
    req: Request,
    _res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const authReq = req as AuthenticatedRequest;
      const ownerId = await resolveOwnerId(authReq);
      assertOwnershipOrAdmin(authReq.user, ownerId);
      next();
    } catch (error) {
      next(error);
    }
  };
}
