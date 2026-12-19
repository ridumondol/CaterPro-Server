import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { AppError } from "../utils/AppError.js";

type ValidationTarget = "body" | "query" | "params";

export function validateRequest<T>(
  schema: z.ZodType<T>,
  target: ValidationTarget = "body"
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req[target]);
    if (!result.success) {
      const formattedIssues = result.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      }));
      next(
        new AppError(
          400,
          formattedIssues[0]?.message || "Validation failed",
          "VALIDATION_ERROR",
          formattedIssues
        )
      );
      return;
    }

    if (target === "body") {
      req.body = result.data;
    }

    const locals = res.locals as Record<string, unknown>;
    const existing = (locals.validated && typeof locals.validated === "object"
      ? locals.validated
      : {}) as Record<string, unknown>;
    locals.validated = { ...existing, [target]: result.data };
    next();
  };
}
