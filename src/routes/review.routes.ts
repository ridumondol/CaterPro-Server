import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { currentUser, stringParam, validated } from "../utils/request.js";
import { serializeReview } from "../domain/serialize.js";
import { createReviewSchema, reviewQuerySchema } from "../domain/schemas.js";

export function createReviewRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();

  router.get(
    "/",
    validateRequest(reviewQuerySchema, "query"),
    asyncHandler(async (_req, res: Response) => {
      const query = validated<{ page: number; limit: number; packageId?: string; featured?: boolean }>(res, "query");
      const result = await deps.reviews.list(query);
      res.status(200).json({
        success: true,
        data: { items: result.items.map(serializeReview), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.post(
    "/",
    authGuard,
    requireRole("customer"),
    validateRequest(createReviewSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const { bookingId, rating, comment } = req.body as ReturnType<typeof createReviewSchema.parse>;
      const booking = await deps.bookings.findById(bookingId);
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      if (booking.customerId !== actor.id) {
        throw new AppError(403, "Access denied: you do not own this booking", "FORBIDDEN_OWNERSHIP");
      }
      if (booking.status !== "Completed" || booking.paymentStatus !== "Paid") {
        throw new AppError(
          409,
          "Reviews are available only for completed and paid bookings",
          "REVIEW_NOT_AVAILABLE"
        );
      }
      if (await deps.reviews.findByBooking(String(booking._id))) {
        throw new AppError(409, "You have already reviewed this booking", "DUPLICATE_REVIEW");
      }

      const review = await deps.reviews.create({
        bookingId: String(booking._id),
        packageId: booking.packageId,
        customerId: actor.id,
        customerName: actor.name,
        rating,
        comment,
        isFeatured: rating >= 4,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      res.status(201).json({ success: true, message: "Review submitted", data: serializeReview(review) });
    })
  );

  router.delete(
    "/:id",
    authGuard,
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const review = await deps.reviews.findById(stringParam(req, "id"));
      if (!review) throw new AppError(404, "Review not found", "REVIEW_NOT_FOUND");
      if (actor.role !== "admin" && (actor.role !== "customer" || review.customerId !== actor.id)) {
        throw new AppError(403, "Access denied: you cannot remove this review", "FORBIDDEN_OWNERSHIP");
      }
      await deps.reviews.remove(String(review._id));
      res.status(200).json({ success: true, message: "Review removed" });
    })
  );

  return router;
}
