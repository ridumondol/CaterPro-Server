import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { currentUser, stringParam, validated } from "../utils/request.js";
import { serializePackage, serializeUser } from "../domain/serialize.js";
import {
  adminUserQuerySchema,
  changeRoleSchema,
  createManagerSchema,
  packageQuerySchema,
  setActiveSchema,
} from "../domain/schemas.js";
import { hashPassword } from "../utils/password.js";

export function createAdminRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();
  router.use(authGuard, requireRole("admin"));

  router.get(
    "/packages",
    validateRequest(packageQuerySchema, "query"),
    asyncHandler<AuthenticatedRequest>(async (_req, res: Response) => {
      const query = validated<ReturnType<typeof packageQuerySchema.parse>>(res, "query");
      const result = await deps.packages.list({ ...query, includeHidden: true });
      res.status(200).json({
        success: true,
        message: "Packages retrieved",
        data: { items: result.items.map(serializePackage), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/users",
    validateRequest(adminUserQuerySchema, "query"),
    asyncHandler<AuthenticatedRequest>(async (_req, res: Response) => {
      const query = validated<{ role?: "customer" | "manager" | "admin"; search?: string; page: number; limit: number }>(res, "query");
      const result = await deps.users.list(query);
      res.status(200).json({
        success: true,
        message: "Users retrieved",
        data: { items: result.items.map(serializeUser), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/users/:id",
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const id = stringParam(req, "id");
      const user = await deps.users.findById(id);
      if (!user) throw new AppError(404, "User not found", "USER_NOT_FOUND");
      res.status(200).json({ success: true, data: serializeUser(user) });
    })
  );

  router.post(
    "/managers",
    validateRequest(createManagerSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const input = req.body as ReturnType<typeof createManagerSchema.parse>;
      const passwordHash = await hashPassword(input.password);
      const user = await deps.users.createManager({
        name: input.name,
        email: input.email.toLowerCase(),
        passwordHash,
        phone: input.phone ?? undefined,
        businessProfile: {
          businessName: input.businessName,
          description: input.businessDescription,
          businessPhone: input.businessPhone,
          businessAddress: input.businessAddress,
          businessImage: input.businessImage ?? undefined,
          isVerified: true,
        },
      });
      res.status(201).json({
        success: true,
        message: "Catering manager account created",
        data: serializeUser(user),
      });
    })
  );

  router.patch(
    "/users/:id/role",
    validateRequest(changeRoleSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const id = stringParam(req, "id");
      if (id === actor.id) {
        throw new AppError(400, "You cannot change your own role", "SELF_ROLE_CHANGE_FORBIDDEN");
      }
      const { role } = req.body as ReturnType<typeof changeRoleSchema.parse>;
      const user = await deps.users.updateRole(id, role);
      if (!user) throw new AppError(404, "User not found", "USER_NOT_FOUND");
      res.status(200).json({
        success: true,
        message: "User role updated",
        data: serializeUser(user),
      });
    })
  );

  router.patch(
    "/users/:id/status",
    validateRequest(setActiveSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const id = stringParam(req, "id");
      if (id === actor.id) {
        throw new AppError(400, "You cannot deactivate your own account", "SELF_DEACTIVATION_FORBIDDEN");
      }
      const { isActive } = req.body as ReturnType<typeof setActiveSchema.parse>;
      const user = await deps.users.setActive(id, isActive);
      if (!user) throw new AppError(404, "User not found", "USER_NOT_FOUND");
      res.status(200).json({
        success: true,
        message: isActive ? "Account activated" : "Account deactivated",
        data: serializeUser(user),
      });
    })
  );

  return router;
}
