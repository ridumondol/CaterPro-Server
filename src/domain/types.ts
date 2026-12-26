import type { ObjectId } from "mongodb";

export type IdValue = ObjectId | string;

export type UserRole = "customer" | "manager" | "admin";

export type BookingStatus =
  | "Pending"
  | "Confirmed"
  | "Rejected"
  | "Preparation"
  | "In Progress"
  | "Completed"
  | "Cancelled";

export type BookingPaymentStatus =
  | "Unpaid"
  | "Pending"
  | "Paid"
  | "Failed"
  | "Refunded";

export type TransactionStatus = "Pending" | "Paid" | "Failed" | "Refunded";

export interface BusinessProfile {
  businessName: string;
  description?: string;
  businessImage?: string;
  businessPhone?: string;
  businessAddress?: string;
  isVerified?: boolean;
}

export interface UserDocument {
  _id: IdValue;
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

export interface MenuItemDocument {
  id: string;
  name: string;
  description: string;
  category: string;
  image: string | null;
}

export interface CategoryDocument {
  _id: IdValue;
  name: string;
  slug: string;
  description: string;
  image: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ManagerSnapshot {
  id: string;
  name: string;
  businessName: string;
  businessPhone: string | null;
  businessAddress: string | null;
}

export interface PackageDocument {
  _id: IdValue;
  managerId: string;
  manager: ManagerSnapshot;
  categoryId: string;
  categoryName: string;
  categorySlug: string;
  name: string;
  description: string;
  image: string | null;
  images: string[];
  pricePerPerson: number;
  minimumGuests: number;
  menuItems: MenuItemDocument[];
  additionalInformation: string;
  isAvailable: boolean;
  isActive: boolean;
  isArchived: boolean;
  isFeatured: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface BookingDocument {
  _id: IdValue;
  bookingCode: string;
  customerId: string;
  customerName: string;
  customerEmail: string;
  managerId: string;
  packageId: string;
  packageName: string;
  packageImage: string | null;
  packageDescription: string;
  pricePerPersonSnapshot: number;
  minimumGuestsSnapshot: number;
  menuItemsSnapshot: MenuItemDocument[];
  managerSnapshot: ManagerSnapshot;
  eventType: string;
  eventDate: Date;
  eventLocation: string;
  guestCount: number;
  specialRequirements: string;
  totalAmount: number;
  status: BookingStatus;
  paymentStatus: BookingPaymentStatus;
  transactionId?: string | null;
  cancellationReason?: string | null;
  rejectionReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date | null;
}

export interface TransactionDocument {
  _id: IdValue;
  transactionId: string;
  bookingId: string;
  bookingCode: string;
  customerId: string;
  customerName?: string;
  managerId: string;
  amount: number;
  currency: "BDT";
  paymentMethod: "Stripe" | "SSLCommerz";
  status: TransactionStatus;
  gatewaySessionKey?: string | null;
  gatewayUrl?: string | null;
  valId?: string | null;
  failureReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
  paidAt?: Date | null;
}

export interface ReviewDocument {
  _id: IdValue;
  bookingId: string;
  packageId: string;
  customerId: string;
  customerName: string;
  rating: number;
  comment: string;
  isFeatured: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ContactMessageDocument {
  _id: IdValue;
  name: string;
  email: string;
  subject: string;
  message: string;
  isRead: boolean;
  createdAt: Date;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  limit: number;
}
