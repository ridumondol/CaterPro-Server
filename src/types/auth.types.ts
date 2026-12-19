import type { Request } from "express";
import type { ObjectId } from "mongodb";

export type UserRole = "customer" | "manager" | "admin";

export interface BusinessProfile {
  businessName: string;
  description?: string;
  businessImage?: string;
  businessPhone?: string;
  businessAddress?: string;
  isVerified?: boolean;
}

export interface UserDocument {
  _id: ObjectId | string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  role?: UserRole;
  isActive?: boolean;
  phone?: string | null;
  address?: string | null;
  businessProfile?: BusinessProfile;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  isActive: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}
