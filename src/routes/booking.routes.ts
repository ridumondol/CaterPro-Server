import { Router, type RequestHandler, type Response } from "express";
import { requireRole } from "../middleware/rbac.middleware.js";
import { validateRequest } from "../middleware/validate.middleware.js";
import type { ApiDependencies } from "../services/dependencies.js";
import type { AuthenticatedRequest, AuthenticatedUser } from "../types/auth.types.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { AppError } from "../utils/AppError.js";
import { currentUser, stringParam, validated } from "../utils/request.js";
import { serializeBooking } from "../domain/serialize.js";
import {
  bookingQuerySchema,
  bookingStatusSchema,
  cancelBookingSchema,
  createBookingSchema,
  rejectBookingSchema,
} from "../domain/schemas.js";
import type { BookingDocument, BookingStatus, PackageDocument } from "../domain/types.js";

function scopedQuery(
  actor: AuthenticatedUser,
  query: ReturnType<typeof bookingQuerySchema.parse>
) {
  if (actor.role === "customer") return { ...query, customerId: actor.id };
  if (actor.role === "manager") return { ...query, managerId: actor.id };
  return query;
}

function assertBookingAccess(actor: AuthenticatedUser, booking: BookingDocument): void {
  if (actor.role === "admin") return;
  if (actor.role === "customer" && booking.customerId === actor.id) return;
  if (actor.role === "manager" && booking.managerId === actor.id) return;
  throw new AppError(403, "Access denied: you do not own this booking", "FORBIDDEN_OWNERSHIP");
}

function assertManagerOwnership(actor: AuthenticatedUser, booking: BookingDocument): void {
  if (actor.role !== "manager" || booking.managerId !== actor.id) {
    throw new AppError(403, "Only the assigned catering manager can perform this action", "FORBIDDEN_OWNERSHIP");
  }
}

const allowedTransitions: Record<string, BookingStatus> = {
  Confirmed: "Preparation",
  Preparation: "In Progress",
  "In Progress": "Completed",
};

export function createBookingRouter(
  authGuard: RequestHandler,
  deps: ApiDependencies
): Router {
  const router = Router();
  router.use(authGuard);

  router.get(
    "/",
    validateRequest(bookingQuerySchema, "query"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const query = validated<ReturnType<typeof bookingQuerySchema.parse>>(res, "query");
      const result = await deps.bookings.list(scopedQuery(actor, query));
      res.status(200).json({
        success: true,
        message: "Bookings retrieved",
        data: { items: result.items.map(serializeBooking), total: result.total, page: result.page, limit: result.limit },
      });
    })
  );

  router.post(
    "/",
    requireRole("customer"),
    validateRequest(createBookingSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const input = req.body as ReturnType<typeof createBookingSchema.parse>;
      const item: PackageDocument | null = await deps.packages.findById(input.packageId);
      if (!item || item.isActive === false || item.isArchived || item.isAvailable === false) {
        throw new AppError(404, "Package is not available for booking", "PACKAGE_UNAVAILABLE");
      }
      if (input.guestCount < item.minimumGuests) {
        throw new AppError(
          400,
          `This package requires at least ${item.minimumGuests} guests`,
          "MINIMUM_GUESTS_NOT_MET"
        );
      }

      const booking = await deps.bookings.create({
        customer: { id: actor.id, name: actor.name, email: actor.email },
        package: item,
        fields: input,
        totalAmount: item.pricePerPerson * input.guestCount,
      });
      res.status(201).json({
        success: true,
        message: "Booking request submitted",
        data: serializeBooking(booking),
      });
    })
  );

  router.get(
    "/:id",
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const booking = await deps.bookings.findById(stringParam(req, "id"));
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      assertBookingAccess(actor, booking);
      res.status(200).json({ success: true, data: serializeBooking(booking) });
    })
  );

  router.post(
    "/:id/cancel",
    requireRole("customer"),
    validateRequest(cancelBookingSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const booking = await deps.bookings.findById(stringParam(req, "id"));
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      if (booking.customerId !== actor.id) {
        throw new AppError(403, "Access denied: you do not own this booking", "FORBIDDEN_OWNERSHIP");
      }
      if (booking.status !== "Pending") {
        throw new AppError(409, "Only pending requests can be cancelled", "INVALID_BOOKING_STATE");
      }
      const reason = (req.body as ReturnType<typeof cancelBookingSchema.parse>).reason;
      const updated = await deps.bookings.cancel(String(booking._id), reason);
      if (!updated) throw new AppError(409, "Only pending requests can be cancelled", "INVALID_BOOKING_STATE");
      res.status(200).json({ success: true, message: "Booking request cancelled", data: serializeBooking(updated) });
    })
  );

  router.post(
    "/:id/accept",
    requireRole("manager"),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const booking = await deps.bookings.findById(stringParam(req, "id"));
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      assertManagerOwnership(actor, booking);
      if (booking.status !== "Pending") {
        throw new AppError(409, "Only pending requests can be accepted", "INVALID_BOOKING_STATE");
      }
      const updated = await deps.bookings.decide(String(booking._id), "Confirmed");
      if (!updated) throw new AppError(409, "Only pending requests can be accepted", "INVALID_BOOKING_STATE");
      res.status(200).json({ success: true, message: "Booking confirmed", data: serializeBooking(updated) });
    })
  );

  router.post(
    "/:id/reject",
    requireRole("manager"),
    validateRequest(rejectBookingSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const booking = await deps.bookings.findById(stringParam(req, "id"));
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      assertManagerOwnership(actor, booking);
      if (booking.status !== "Pending") {
        throw new AppError(409, "Only pending requests can be rejected", "INVALID_BOOKING_STATE");
      }
      const { reason } = req.body as ReturnType<typeof rejectBookingSchema.parse>;
      const updated = await deps.bookings.decide(String(booking._id), "Rejected", reason);
      if (!updated) throw new AppError(409, "Only pending requests can be rejected", "INVALID_BOOKING_STATE");
      res.status(200).json({ success: true, message: "Booking request rejected", data: serializeBooking(updated) });
    })
  );

  router.patch(
    "/:id/status",
    requireRole("manager"),
    validateRequest(bookingStatusSchema),
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      const actor = currentUser(req);
      const booking = await deps.bookings.findById(stringParam(req, "id"));
      if (!booking) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      assertManagerOwnership(actor, booking);

      const { status } = req.body as ReturnType<typeof bookingStatusSchema.parse>;
      if (status === "Confirmed") {
        throw new AppError(409, "Use the accept endpoint to confirm a request", "INVALID_STATUS_TRANSITION");
      }
      if (allowedTransitions[booking.status] !== status) {
        throw new AppError(409, `Cannot move a ${booking.status} booking to ${status}`, "INVALID_STATUS_TRANSITION");
      }

      const updated = await deps.bookings.updateStatus(String(booking._id), status, status === "Completed" ? new Date() : null);
      if (!updated) throw new AppError(404, "Booking not found", "BOOKING_NOT_FOUND");
      res.status(200).json({ success: true, message: "Event status updated", data: serializeBooking(updated) });
    })
  );

  return router;
}
