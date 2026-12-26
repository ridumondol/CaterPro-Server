import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { stringParam, validated } from "../utils/request.js";
import { serializeCategory } from "../domain/serialize.js";
import {
  createCategorySchema,
  pageQuerySchema,
  updateCategorySchema,
} from "../domain/schemas.js";

function slugify(value: string): string {
  return value.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
}

/**
 * Allows public reads while still recognizing an authenticated admin when a
 * bearer token is present. Invalid/expired/deactivated-token auth errors are
 * treated as anonymous public access; infrastructure failures (503) propagate.
 */
export function optionalAuth(authGuard: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization) {
      next();
      return;
    }
    authGuard(req, res, (error?: unknown) => {
      if (!error) {
        next();
        return;
      }
      if (error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500) {
        next();
        return;
      }
      next(error);
    });
  };
}

export function createCategoryRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.get(
    "/active",
    asyncHandler(async (_req, res: Response) => {
      const items = await deps.categories.listActive();
      res.status(200).json({ success: true, data: items.map(serializeCategory) });
    })
  );

  router.get(
    "/admin",
    authGuard,
    requireRole("admin"),
    validateRequest(pageQuerySchema, "query"),
    asyncHandler(async (_req, res: Response) => {
      const query = validated<{ page: number; limit: number }>(res, "query");
      const result = await deps.categories.list(query);
      res.status(200).json({
        success: true,
        data: { items: result.items.map(serializeCategory), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/",
    validateRequest(pageQuerySchema, "query"),
    asyncHandler(async (_req, res: Response) => {
      const query = validated<{ page: number; limit: number }>(res, "query");
      const active = await deps.categories.listActive();
      const start = (query.page - 1) * query.limit;
      const items = active.slice(start, start + query.limit);
      res.status(200).json({
        success: true,
        data: { items: items.map(serializeCategory), total: active.length, page: query.page, limit: query.limit },
      });
    })
  );

  router.get(
    "/:id",
    optionalAuth(authGuard),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const category = await deps.categories.findById(stringParam(req, "id"));
      const actorRole = (req as AuthenticatedRequest).user?.role;
      if (!category || (category.isActive === false && actorRole !== "admin")) {
        throw new AppError(404, "Category not found", "CATEGORY_NOT_FOUND");
      }
      res.status(200).json({ success: true, data: serializeCategory(category) });
    })
  );

  router.post(
    "/",
    authGuard,
    requireRole("admin"),
    validateRequest(createCategorySchema),
    asyncHandler(async (req, res: Response) => {
      const input = req.body as ReturnType<typeof createCategorySchema.parse>;
      const slug = input.slug ?? slugify(input.name);
      if (await deps.categories.findByNameOrSlug(input.name) || await deps.categories.findByNameOrSlug(slug)) {
        throw new AppError(409, "A category with this name or slug already exists", "DUPLICATE_CATEGORY");
      }
      const category = await deps.categories.create({ ...input, slug });
      res.status(201).json({ success: true, message: "Category created", data: serializeCategory(category) });
    })
  );

  router.patch(
    "/:id",
    authGuard,
    requireRole("admin"),
    validateRequest(updateCategorySchema),
    asyncHandler(async (req, res: Response) => {
      const input = req.body as ReturnType<typeof updateCategorySchema.parse>;
      if (input.slug) {
        const existing = await deps.categories.findByNameOrSlug(input.slug);
        if (existing && String(existing._id) !== stringParam(req, "id")) {
          throw new AppError(409, "A category with this slug already exists", "DUPLICATE_CATEGORY");
        }
      }
      const category = await deps.categories.update(stringParam(req, "id"), input);
      if (!category) throw new AppError(404, "Category not found", "CATEGORY_NOT_FOUND");
      res.status(200).json({ success: true, message: "Category updated", data: serializeCategory(category) });
    })
  );

  router.delete(
    "/:id",
    authGuard,
    requireRole("admin"),
    asyncHandler(async (req, res: Response) => {
      const result = await deps.categories.remove(stringParam(req, "id"));
      if (!result.category) throw new AppError(404, "Category not found", "CATEGORY_NOT_FOUND");
      res.status(200).json({
        success: true,
        message: result.deleted ? "Category deleted" : "Category deactivated because packages still use it",
        data: serializeCategory(result.category),
      });
    })
  );

  return router;
}
