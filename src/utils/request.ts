import type { Request, Response } from "express";
import type { AuthenticatedRequest, AuthenticatedUser } from "../types/auth.types.js";
import { AppError } from "./AppError.js";

export function currentUser(req: Request): AuthenticatedUser {
  const user = (req as AuthenticatedRequest).user;
  if (!user) throw new AppError(401, "Authentication required", "UNAUTHORIZED");
  return user;
}

export function validated<T>(res: Response, target: "query" | "params"): T {
  const locals = res.locals as Record<string, unknown>;
  const validatedBag = locals.validated as Record<string, unknown> | undefined;
  return (validatedBag?.[target] ?? {}) as T;
}

export function stringParam(req: Request, key: string): string {
  const value = req.params[key];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}
