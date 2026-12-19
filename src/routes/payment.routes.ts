import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { currentUser, stringParam, validated } from "../utils/request.js";
import { serializeBooking, serializeTransaction } from "../domain/serialize.js";
import {
  initiatePaymentSchema,
  sslcommerzIpnSchema,
  transactionQuerySchema,
  verifyPaymentSchema,
} from "../domain/schemas.js";

export function createPaymentRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.post(
    "/sslcommerz/ipn",
    validateRequest(sslcommerzIpnSchema),
    asyncHandler(async (req, res: Response) => {
      try {
        const result = await deps.payments.handleIpn(req.body as Record<string, unknown>);
        res.status(200).json({
          success: true,
          verified: true,
          message: "Payment verified",
          data: { transaction: serializeTransaction(result.transaction), booking: serializeBooking(result.booking) },
        });
      } catch {
        res.status(200).json({
          success: false,
          verified: false,
          code: "IPN_VERIFICATION_FAILED",
          message: "Payment callback could not be verified",
        });
      }
    })
  );

  router.use(authGuard);

  router.post(
    "/initiate",
    requireRole("customer"),
    validateRequest(initiatePaymentSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const { bookingId } = req.body as ReturnType<typeof initiatePaymentSchema.parse>;
      const result = await deps.payments.initiate(actor, bookingId);
      res.status(200).json({
        success: true,
        message: result.reused ? "Existing payment session returned" : "Payment session created",
        data: {
          gatewayUrl: result.gatewayUrl,
          transaction: serializeTransaction(result.transaction),
          booking: serializeBooking(result.booking),
        },
      });
    })
  );

  router.post(
    "/verify",
    validateRequest(verifyPaymentSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const { transactionId, valId } = req.body as ReturnType<typeof verifyPaymentSchema.parse>;
      const result = await deps.payments.verify(actor, transactionId, valId);
      res.status(200).json({
        success: true,
        message: result.alreadyPaid ? "Payment was already verified" : "Payment verified successfully",
        data: { transaction: serializeTransaction(result.transaction), booking: serializeBooking(result.booking) },
      });
    })
  );

  router.get(
    "/transactions",
    validateRequest(transactionQuerySchema, "query"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const query = validated<ReturnType<typeof transactionQuerySchema.parse>>(res, "query");
      const scope = actor.role === "customer"
        ? { customerId: actor.id }
        : actor.role === "manager"
          ? { managerId: actor.id }
          : {};
      const result = await deps.transactions.list({ ...query, ...scope });
      res.status(200).json({
        success: true,
        data: { items: result.items.map(serializeTransaction), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.get(
    "/transactions/:id",
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const transaction = await deps.transactions.findById(stringParam(req, "id"));
      if (!transaction) throw new AppError(404, "Transaction not found", "TRANSACTION_NOT_FOUND");
      if (
        (actor.role === "customer" && transaction.customerId !== actor.id) ||
        (actor.role === "manager" && transaction.managerId !== actor.id)
      ) {
        throw new AppError(403, "Access denied: you do not own this transaction", "FORBIDDEN_OWNERSHIP");
      }
      res.status(200).json({ success: true, data: serializeTransaction(transaction) });
    })
  );

  router.patch(
    "/transactions/:id/status",
    requireRole("customer", "manager", "admin"),
    (_req, _res, next) => {
      next(
        new AppError(
          403,
          "Payment status changes require successful gateway verification",
          "MANUAL_PAYMENT_FORBIDDEN"
        )
      );
    }
  );

  return router;
}
