import { Router, type RequestHandler, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";
import { getCollections } from "../config/db.js";
import {
  defaultFindUserById,
  defaultFindUserById as findUserByIdAlias,
  verifyAuth as defaultVerifyAuth,
  type FindUserByIdFn,
} from "../middleware/auth.middleware.js";
import { requireOwnership, requireRole } from "../middleware/rbac.middleware.js";
import type { AuthenticatedRequest, UserDocument } from "../types/auth.types.js";
import { AppError } from "../utils/AppError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { hashPassword, verifyPassword } from "../utils/password.js";

const PRIVILEGED_USER_FIELDS = new Set([
  "role",
  "isActive",
  "emailVerified",
  "email",
  "_id",
  "id",
]);

const updateProfileSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    address: z.string().trim().max(250).nullable().optional(),
    image: z.url("Image must be a valid URL").nullable().optional(),
    businessProfile: z
      .object({
        businessName: z.string().trim().min(2).max(120).optional(),
        description: z.string().trim().max(500).optional(),
        businessImage: z.url("Business image must be a valid URL").optional(),
        businessPhone: z.string().trim().max(30).optional(),
        businessAddress: z.string().trim().max(250).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const changePasswordSchema = z
  .object({
    // Passwords are never trimmed: whitespace can be part of a credential.
    currentPassword: z.string().min(1, "Current password is required"),
    newPassword: z
      .string()
      .min(8, "New password must be at least 8 characters")
      .max(128, "New password must be 128 characters or fewer")
      .regex(/[a-zA-Z]/, "New password must contain a letter")
      .regex(/[0-9]/, "New password must contain a number"),
  })
  .strict();

export type UpdateUserProfileFn = (
  userId: string,
  updates: z.infer<typeof updateProfileSchema>
) => Promise<UserDocument | null>;

async function defaultUpdateUserProfile(
  userId: string,
  updates: z.infer<typeof updateProfileSchema>
): Promise<UserDocument | null> {
  const { users } = getCollections();
  const filters: Array<Record<string, unknown>> = [{ _id: userId }];
  if (ObjectId.isValid(userId)) {
    filters.unshift({ _id: new ObjectId(userId) });
  }

  const { businessProfile, ...profileUpdates } = updates;
  const setPayload: Record<string, unknown> = {
    ...profileUpdates,
    updatedAt: new Date(),
  };
  if (businessProfile) {
    const current = await users.findOne({ $or: filters } as Record<string, unknown>);
    const existing = (current as UserDocument | null)?.businessProfile ?? {
      businessName: "",
    };
    setPayload.businessProfile = {
      ...existing,
      ...businessProfile,
    };
  }

  return users.findOneAndUpdate(
    { $or: filters } as Record<string, unknown>,
    {
      $set: setPayload,
    },
    { returnDocument: "after" }
  );
}

function serializeUserProfile(user: UserDocument) {
  return {
    id:
      user._id instanceof ObjectId ? user._id.toHexString() : String(user._id),
    name: user.name,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    image: user.image ?? null,
    role: user.role ?? "customer",
    isActive: user.isActive !== false,
    phone: user.phone ?? null,
    address: user.address ?? null,
    businessProfile: user.businessProfile ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export interface AuthRouterDeps {
  verifyAuth?: RequestHandler;
  findUserById?: FindUserByIdFn;
  updateUserProfile?: UpdateUserProfileFn;
}

export function createAuthRouter(deps: AuthRouterDeps = {}) {
  const router = Router();
  const authGuard = deps.verifyAuth || defaultVerifyAuth;
  const findUserById = deps.findUserById || defaultFindUserById;
  const updateUserProfile = deps.updateUserProfile || defaultUpdateUserProfile;

  router.get(
    "/me",
    authGuard,
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required", "UNAUTHORIZED");
      }
      const user = await findUserById(req.user.id, req.user.email);
      if (!user) {
        throw new AppError(404, "User account not found", "USER_NOT_FOUND");
      }
      res.status(200).json({
        success: true,
        data: serializeUserProfile(user),
      });
    })
  );

  router.get(
    "/customer-zone",
    authGuard,
    requireRole("customer", "admin"),
    (req: AuthenticatedRequest, res: Response) => {
      res.status(200).json({
        success: true,
        message: "Customer zone access granted",
        user: req.user,
      });
    }
  );

  router.get(
    "/manager-zone",
    authGuard,
    requireRole("manager", "admin"),
    (req: AuthenticatedRequest, res: Response) => {
      res.status(200).json({
        success: true,
        message: "Catering Manager zone access granted",
        user: req.user,
      });
    }
  );

  router.get(
    "/admin-zone",
    authGuard,
    requireRole("admin"),
    (req: AuthenticatedRequest, res: Response) => {
      res.status(200).json({
        success: true,
        message: "Admin zone access granted",
        user: req.user,
      });
    }
  );

  router.get(
    "/ownership-check/:ownerId",
    authGuard,
    requireOwnership((req) =>
      typeof req.params.ownerId === "string" ? req.params.ownerId : undefined
    ),
    (req: AuthenticatedRequest, res: Response) => {
      res.status(200).json({
        success: true,
        message: "Ownership verified",
        ownerId: req.params.ownerId,
        user: req.user,
      });
    }
  );

  router.patch("/password-change", authGuard, createPasswordChangeHandler());

  return { router, authGuard, updateUserProfile };
}

function createPasswordChangeHandler() {
  return asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
    if (!req.user) {
      throw new AppError(401, "Authentication required", "UNAUTHORIZED");
    }

    const rawBody = req.body as Record<string, unknown> | undefined;
    if (rawBody && typeof rawBody === "object") {
      for (const key of Object.keys(rawBody)) {
        if (PRIVILEGED_USER_FIELDS.has(key)) {
          throw new AppError(
            403,
            `Users are not allowed to modify restricted field '${key}'`,
            "FORBIDDEN_FIELD_UPDATE"
          );
        }
      }
    }

    const parsed = changePasswordSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new AppError(
        400,
        parsed.error.issues[0]?.message || "Invalid password change payload",
        "VALIDATION_ERROR",
        parsed.error.issues
      );
    }

    const { currentPassword, newPassword } = parsed.data;
    const { accounts } = getCollections();

    const userFilters: Array<Record<string, unknown>> = [{ userId: req.user.id }];
    if (ObjectId.isValid(req.user.id)) {
      userFilters.unshift({ userId: new ObjectId(req.user.id) });
    }
    const accountFilter = {
      $and: [{ $or: userFilters }, { providerId: "credential" }],
    };

    const account = await accounts.findOne(accountFilter);
    if (!account) {
      throw new AppError(404, "User account not found", "USER_NOT_FOUND");
    }

    const storedHash = account.password as string | undefined;
    if (!storedHash) {
      throw new AppError(400, "User has no password set", "NO_PASSWORD");
    }

    const isValid = await verifyPassword(storedHash, currentPassword);
    if (!isValid) {
      throw new AppError(400, "Current password is incorrect", "INVALID_CURRENT_PASSWORD");
    }

    const newHash = await hashPassword(newPassword);

    await accounts.updateOne(accountFilter, {
      $set: { password: newHash, updatedAt: new Date() },
    });

    // Limitation (F-09): changing the password does not revoke existing
    // sessions or previously issued JWTs. BetterAuth owns the `session`
    // collection and issues stateless 15-minute JWTs containing only
    // { id, email, role } (no session ID or password-change version), and
    // verifyAuth does not inspect `session` or a passwordChangedAt timestamp.
    // Full revocation requires a coordinated BetterAuth/Express session-version
    // design and a sign-out flow in the client password-change UI.

    res.status(200).json({
      success: true,
      message: "Password changed successfully.",
      data: { updatedAt: new Date() },
    });
  });
}

export function createUserRouter(deps: AuthRouterDeps = {}) {
  const router = Router();
  const authGuard = deps.verifyAuth || defaultVerifyAuth;
  const updateUserProfile = deps.updateUserProfile || defaultUpdateUserProfile;

  router.patch(
    "/profile",
    authGuard,
    asyncHandler<AuthenticatedRequest>(async (req, res: Response) => {
      if (!req.user) {
        throw new AppError(401, "Authentication required", "UNAUTHORIZED");
      }

      const rawBody = req.body as Record<string, unknown> | undefined;
      if (rawBody && typeof rawBody === "object") {
        for (const key of Object.keys(rawBody)) {
          if (PRIVILEGED_USER_FIELDS.has(key)) {
            throw new AppError(
              403,
              `Users are not allowed to modify restricted field '${key}'`,
              "FORBIDDEN_FIELD_UPDATE"
            );
          }
        }
      }

      const parsed = updateProfileSchema.safeParse(rawBody ?? {});
      if (!parsed.success) {
        throw new AppError(
          400,
          parsed.error.issues[0]?.message || "Invalid profile update payload",
          "VALIDATION_ERROR",
          parsed.error.issues
        );
      }

      if (Object.keys(parsed.data).length === 0) {
        throw new AppError(
          400,
          "Provide at least one profile field to update",
          "EMPTY_UPDATE"
        );
      }

      const updated = await updateUserProfile(req.user.id, parsed.data);
      if (!updated) {
        throw new AppError(404, "User account not found", "USER_NOT_FOUND");
      }

      res.status(200).json({
        success: true,
        message: "Profile updated successfully",
        data: serializeUserProfile(updated),
      });
    })
  );

  router.patch("/password-change", authGuard, createPasswordChangeHandler());

  return router;
}
