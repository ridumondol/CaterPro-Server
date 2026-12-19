import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { aiAssistantSchema } from "../domain/schemas.js";

export function createAiRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.post(
    "/assistant",
    authGuard,
    requireRole("customer"),
    validateRequest(aiAssistantSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const { message } = req.body as ReturnType<typeof aiAssistantSchema.parse>;
      const catalog = await deps.packages.list({ page: 1, limit: 100 });
      const result = await deps.assistant.answer(message, catalog.items);
      res.status(200).json({
        success: true,
        message: "CaterPro Assistant response generated",
        data: result,
      });
    })
  );

  return router;
}
