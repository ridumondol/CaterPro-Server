import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { currentUser } from "../utils/request.js";

export function createAnalyticsRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();
  router.use(authGuard);

  router.get(
    "/customer",
    requireRole("customer", "admin"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      res.status(200).json({ success: true, data: await deps.analytics.customer(actor.id) });
    })
  );

  router.get(
    "/manager",
    requireRole("manager", "admin"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      res.status(200).json({ success: true, data: await deps.analytics.manager(actor.id) });
    })
  );

  router.get(
    "/admin",
    requireRole("admin"),
    asyncHandler(async (_req, res: Response) => {
      res.status(200).json({ success: true, data: await deps.analytics.admin() });
    })
  );

  return router;
}
