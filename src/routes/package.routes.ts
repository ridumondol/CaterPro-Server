import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest, AuthenticatedUser } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { currentUser, stringParam, validated } from "../utils/request.js";
import { managerSnapshotFromUser, serializePackage } from "../domain/serialize.js";
import type { MenuItemDocument, PackageDocument } from "../domain/types.js";
import {
  createPackageSchema,
  packageQuerySchema,
  updatePackageSchema,
  pageQuerySchema,
} from "../domain/schemas.js";

type CreatePackageInput = ReturnType<typeof createPackageSchema.parse>;
type UpdatePackageInput = ReturnType<typeof updatePackageSchema.parse>;

function toMenuItems(
  items: NonNullable<CreatePackageInput["menuItems"] | UpdatePackageInput["menuItems"]>
): MenuItemDocument[] {
  return items.map((item, index) => ({
    id: item.id ?? `menu-${index + 1}`,
    name: item.name,
    description: item.description,
    category: item.category,
    image: item.image ?? null,
  }));
}

function assertPackageAccess(actor: AuthenticatedUser, item: PackageDocument): void {
  if (actor.role === "admin") return;
  if (actor.role !== "manager" || item.managerId !== actor.id) {
    throw new AppError(403, "Access denied: you do not own this package", "FORBIDDEN_OWNERSHIP");
  }
}

export function createPackageRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.get(
    "/",
    validateRequest(packageQuerySchema, "query"),
    asyncHandler(async (_req, res: Response) => {
      const query = validated<{
        search?: string;
        category?: string;
        minPrice?: number;
        maxPrice?: number;
        sort?: "price_asc" | "price_desc";
        featured?: boolean;
        page: number;
        limit: number;
      }>(res, "query");
      const result = await deps.packages.list(query);
      res.status(200).json({
        success: true,
        message: "Packages retrieved",
        data: { items: result.items.map(serializePackage), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/mine",
    authGuard,
    requireRole("manager", "admin"),
    validateRequest(pageQuerySchema, "query"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const query = validated<{ page: number; limit: number }>(res, "query");
      const result = await deps.packages.list({
        ...query,
        managerId: actor.id,
        includeArchived: true,
      });
      res.status(200).json({
        success: true,
        data: { items: result.items.map(serializePackage), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/:id",
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const item = await deps.packages.findById(stringParam(req, "id"));
      const actorRole = (req as AuthenticatedRequest).user?.role;
      const actorId = (req as AuthenticatedRequest).user?.id;
      const canSeeHidden =
        actorRole === "admin" || (actorRole === "manager" && item?.managerId === actorId);
      if (!item || (!canSeeHidden && (item.isActive === false || item.isArchived || item.isAvailable === false))) {
        throw new AppError(404, "Package not found", "PACKAGE_NOT_FOUND");
      }
      res.status(200).json({ success: true, data: serializePackage(item) });
    })
  );

  router.post(
    "/",
    authGuard,
    requireRole("manager"),
    validateRequest(createPackageSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const input = req.body as CreatePackageInput;
      const user = await deps.users.findById(actor.id);
      const category = await deps.categories.findById(input.categoryId);
      if (!user) throw new AppError(404, "Manager account not found", "USER_NOT_FOUND");
      if (!category || category.isActive === false) {
        throw new AppError(400, "Selected category is not available", "CATEGORY_UNAVAILABLE");
      }

      const item = await deps.packages.create({
        manager: managerSnapshotFromUser(user),
        category,
        fields: input,
        menuItems: toMenuItems(input.menuItems),
      });
      res.status(201).json({ success: true, message: "Package created", data: serializePackage(item) });
    })
  );

  router.patch(
    "/:id",
    authGuard,
    validateRequest(updatePackageSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const item = await deps.packages.findById(stringParam(req, "id"));
      if (!item) throw new AppError(404, "Package not found", "PACKAGE_NOT_FOUND");
      assertPackageAccess(actor, item);

      const input = req.body as UpdatePackageInput;
      const category = input.categoryId ? await deps.categories.findById(input.categoryId) : undefined;
      if (input.categoryId && (!category || category.isActive === false)) {
        throw new AppError(400, "Selected category is not available", "CATEGORY_UNAVAILABLE");
      }

      const updated = await deps.packages.update(String(item._id), {
        fields: input,
        category: category ?? undefined,
        menuItems: input.menuItems ? toMenuItems(input.menuItems) : undefined,
      });
      if (!updated) throw new AppError(404, "Package not found", "PACKAGE_NOT_FOUND");
      res.status(200).json({ success: true, message: "Package updated", data: serializePackage(updated) });
    })
  );

  router.delete(
    "/:id",
    authGuard,
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const item = await deps.packages.findById(stringParam(req, "id"));
      if (!item) throw new AppError(404, "Package not found", "PACKAGE_NOT_FOUND");
      assertPackageAccess(actor, item);

      const bookingCount = await deps.packages.countBookings(String(item._id));
      if (bookingCount > 0) {
        const archived = await deps.packages.archive(String(item._id));
        res.status(200).json({
          success: true,
          message: "Package archived to preserve existing booking history",
          data: archived ? serializePackage(archived) : null,
        });
        return;
      }
      await deps.packages.remove(String(item._id));
      res.status(200).json({ success: true, message: "Package deleted" });
    })
  );

  return router;
}
