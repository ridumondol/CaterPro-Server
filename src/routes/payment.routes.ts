import { randomUUID } from "node:crypto";
import {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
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

function ipnTranId(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const candidate = (body as Record<string, unknown>).tran_id;
  if (typeof candidate !== "string") return null;
  return candidate.trim() || null;
}

function logIpn(
  level: "info" | "error",
  event: string,
  tranId: string | null,
  status: number,
  code: string
): void {
  const line = JSON.stringify({ event, tran_id: tranId, status, code });
  if (level === "info") console.info(line);
  else console.error(line);
}

function classifyIpnFailure(error: unknown): {
  status: number;
  code: string;
  event: string;
} {
  if (error instanceof AppError) {
    if (error.statusCode >= 500) {
      return { status: 503, code: error.code, event: "ipn.temporary_failure" };
    }
    return { status: error.statusCode, code: error.code, event: "ipn.rejected" };
  }
  return {
    status: 500,
    code: "INTERNAL_SERVER_ERROR",
    event: "ipn.unexpected_error",
  };
}

function logVerify(
  level: "info" | "error",
  event: string,
  tranId: string,
  status: number
): void {
  const line = JSON.stringify({ event, tran_id: tranId, status });
  if (level === "info") console.info(line);
  else console.error(line);
}

function classifyVerifyFailure(error: unknown): { status: number; event: string } {
  if (error instanceof AppError) {
    if (error.statusCode >= 500) return { status: 503, event: "verify.temporary_failure" };
    return { status: error.statusCode, event: "verify.rejected" };
  }
  return { status: 500, event: "verify.unexpected_error" };
}

function validateIpnBody(req: Request, res: Response, next: NextFunction): void {
  validateRequest(sslcommerzIpnSchema)(req, res, (error?: unknown) => {
    if (!error) {
      next();
      return;
    }
    logIpn("error", "ipn.malformed_payload", ipnTranId(req.body), 400, "INVALID_IPN_PAYLOAD");
    res.status(400).json({
      success: false,
      verified: false,
      code: "IPN_VERIFICATION_FAILED",
      message: "Payment callback could not be verified",
    });
  });
}

export function createPaymentRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.post(
    "/sslcommerz/ipn",
    validateIpnBody,
    asyncHandler(async (req, res: Response) => {
      const tranId = ipnTranId(req.body);
      try {
        const result = await deps.payments.handleIpn(req.body as Record<string, unknown>);
        logIpn(
          "info",
          result.alreadyPaid ? "ipn.already_paid" : "ipn.paid",
          tranId,
          200,
          "OK"
        );
        res.status(200).json({
          success: true,
          verified: true,
          message: "Payment verified",
          data: { transaction: serializeTransaction(result.transaction), booking: serializeBooking(result.booking) },
        });
      } catch (error) {
        const failure = classifyIpnFailure(error);
        logIpn("error", failure.event, tranId, failure.status, failure.code);
        if (failure.status === 500) {
          res.status(500).json({
            success: false,
            verified: false,
            code: "INTERNAL_SERVER_ERROR",
            message: "Internal server error",
            requestId: randomUUID(),
          });
          return;
        }
        const temporary = failure.status === 503;
        res.status(failure.status).json({
          success: false,
          verified: false,
          code: temporary ? "IPN_TEMPORARY_FAILURE" : "IPN_VERIFICATION_FAILED",
          message: temporary
            ? "Payment callback could not be completed"
            : "Payment callback could not be verified",
        });
      }
    })
  );

  router.post(
    "/stripe/webhook",
    asyncHandler(async (req: Request, res: Response) => {
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
      const header = req.headers["stripe-signature"];
      const signature = Array.isArray(header) ? header[0] ?? "" : header ?? "";
      if (!rawBody || !signature) {
        logIpn("error", "stripe.webhook.malformed", null, 400, "INVALID_WEBHOOK_SIGNATURE");
        res.status(400).json({
          success: false,
          received: false,
          code: "INVALID_WEBHOOK_SIGNATURE",
          message: "Payment callback could not be verified",
        });
        return;
      }
      try {
        const result = await deps.payments.handleStripeWebhook(rawBody, signature);
        const paid = result.transaction?.status === "Paid";
        logIpn(
          "info",
          result.processed
            ? result.alreadyPaid
              ? "stripe.webhook.already_paid"
              : "stripe.webhook.processed"
            : "stripe.webhook.ignored",
          result.transaction?.transactionId ?? null,
          200,
          "OK"
        );
        res.status(200).json({
          success: true,
          received: true,
          verified: paid,
          message: result.processed
            ? result.alreadyPaid
              ? "Payment was already verified"
              : paid
                ? "Payment verified"
                : "Payment callback processed"
            : "Webhook received",
          data:
            result.transaction && result.booking
              ? {
                  transaction: serializeTransaction(result.transaction),
                  booking: serializeBooking(result.booking),
                }
              : undefined,
        });
      } catch (error) {
        const failure = classifyIpnFailure(error);
        logIpn("error", "stripe.webhook.failed", null, failure.status, failure.code);
        if (failure.status === 500) {
          res.status(500).json({
            success: false,
            received: false,
            code: "INTERNAL_SERVER_ERROR",
            message: "Internal server error",
            requestId: randomUUID(),
          });
          return;
        }
        const temporary = failure.status === 503;
        res.status(failure.status).json({
          success: false,
          received: false,
          code: temporary
            ? "IPN_TEMPORARY_FAILURE"
            : failure.code === "INVALID_WEBHOOK_SIGNATURE"
              ? "INVALID_WEBHOOK_SIGNATURE"
              : "IPN_VERIFICATION_FAILED",
          message: temporary
            ? "Payment callback could not be completed"
            : "Payment callback could not be verified",
        });
      }
    })
  );

  router.use(authGuard);

  router.get(
    "/gateways",
    requireRole("customer"),
    asyncHandler(async (_req, res: Response) => {
      res.status(200).json({
        success: true,
        data: { items: deps.payments.listGateways() },
      });
    })
  );

  router.post(
    "/initiate",
    requireRole("customer"),
    validateRequest(initiatePaymentSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const { bookingId, gateway } = req.body as ReturnType<typeof initiatePaymentSchema.parse>;
      const result = await deps.payments.initiate(actor, bookingId, gateway);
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
    requireRole("customer"),
    validateRequest(verifyPaymentSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const { transactionId, valId } = req.body as ReturnType<typeof verifyPaymentSchema.parse>;
      try {
        const result = await deps.payments.verify(actor, transactionId, valId);
        logVerify(
          "info",
          result.alreadyPaid ? "verify.already_paid" : "verify.paid",
          transactionId,
          200
        );
        res.status(200).json({
          success: true,
          message: result.alreadyPaid ? "Payment was already verified" : "Payment verified successfully",
          data: { transaction: serializeTransaction(result.transaction), booking: serializeBooking(result.booking) },
        });
      } catch (error) {
        const failure = classifyVerifyFailure(error);
        logVerify("error", failure.event, transactionId, failure.status);
        if (failure.status === 500) {
          res.status(500).json({
            success: false,
            message: "Internal server error",
            requestId: randomUUID(),
          });
          return;
        }
        if (failure.status === 404) {
          res.status(404).json({
            success: false,
            code: "PAYMENT_NOT_FOUND",
            message: "Payment not found",
          });
          return;
        }
        if (failure.status === 503) {
          res.status(503).json({
            success: false,
            code: "PAYMENT_TEMPORARY_FAILURE",
            message: "Payment verification is temporarily unavailable",
          });
          return;
        }
        res.status(failure.status).json({
          success: false,
          code: "PAYMENT_VERIFICATION_FAILED",
          message: "Payment could not be verified",
        });
      }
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
