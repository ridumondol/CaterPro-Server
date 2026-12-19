import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { serializeContact } from "../domain/serialize.js";
import { contactSchema, pageQuerySchema } from "../domain/schemas.js";
import { validated } from "../utils/request.js";

export function createContactRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.post(
    "/",
    validateRequest(contactSchema),
    asyncHandler(async (req, res: Response) => {
      const input = req.body as ReturnType<typeof contactSchema.parse>;
      const message = await deps.contacts.create({ ...input, isRead: false, createdAt: new Date() });
      res.status(201).json({ success: true, message: "Message sent", data: serializeContact(message) });
    })
  );

  router.get(
    "/",
    authGuard,
    requireRole("admin"),
    validateRequest(pageQuerySchema, "query"),
    asyncHandler(async (_req, res: Response) => {
      const query = validated<{ page: number; limit: number }>(res, "query");
      const result = await deps.contacts.list(query);
      res.status(200).json({
        success: true,
        data: { items: result.items.map(serializeContact), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  return router;
}
