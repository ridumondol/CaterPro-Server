import type {
  AdminUserQueryInput,
  BookingQueryInput,
  CreateBookingInput,
  CreateCategoryInput,
  CreateManagerInput,
  CreatePackageInput,
  CreateReviewInput,
  PackageQueryInput,
  TransactionQueryInput,
  UpdateCategoryInput,
  UpdatePackageInput,
} from "./schemas.js";
import type {
  BookingDocument,
  BookingPaymentStatus,
  BookingStatus,
  CategoryDocument,
  ContactMessageDocument,
  ManagerSnapshot,
  MenuItemDocument,
  PackageDocument,
  Paginated,
  ReviewDocument,
  TransactionDocument,
  TransactionStatus,
  UserDocument,
  UserRole,
} from "./types.js";

export type AdminUserQuery = AdminUserQueryInput;
export type BookingQuery = BookingQueryInput & {
  customerId?: string;
  managerId?: string;
};


export interface UserRepository {
  list(query: AdminUserQuery): Promise<Paginated<UserDocument>>;
  findById(id: string): Promise<UserDocument | null>;
  findByEmail(email: string): Promise<UserDocument | null>;
  createManager(input: {
    name: string;
    email: string;
    passwordHash: string;
    phone?: string;
    businessProfile: NonNullable<UserDocument["businessProfile"]>;
  }): Promise<UserDocument>;
  updateRole(id: string, role: UserRole): Promise<UserDocument | null>;
  setActive(id: string, isActive: boolean): Promise<UserDocument | null>;
}

export interface CategoryRepository {
  listActive(): Promise<CategoryDocument[]>;
  list(query: { page: number; limit: number }): Promise<Paginated<CategoryDocument>>;
  findById(id: string): Promise<CategoryDocument | null>;
  findByNameOrSlug(value: string): Promise<CategoryDocument | null>;
  create(input: CreateCategoryInput & { slug: string }): Promise<CategoryDocument>;
  update(id: string, input: UpdateCategoryInput): Promise<CategoryDocument | null>;
  remove(id: string): Promise<{ deleted: boolean; category: CategoryDocument | null }>;
  countPackages(id: string): Promise<number>;
}

export interface PackageRepository {
  list(query: PackageQueryInput & { managerId?: string; includeArchived?: boolean; includeHidden?: boolean }): Promise<Paginated<PackageDocument>>;
  findById(id: string): Promise<PackageDocument | null>;
  create(input: {
    manager: ManagerSnapshot;
    category: CategoryDocument;
    fields: CreatePackageInput;
    menuItems: MenuItemDocument[];
  }): Promise<PackageDocument>;
  update(id: string, input: {
    fields: UpdatePackageInput;
    category?: CategoryDocument;
    manager?: ManagerSnapshot;
    menuItems?: MenuItemDocument[];
  }): Promise<PackageDocument | null>;
  archive(id: string): Promise<PackageDocument | null>;
  remove(id: string): Promise<boolean>;
  countBookings(id: string): Promise<number>;
}

export interface BookingRepository {
  create(input: {
    customer: { id: string; name: string; email: string };
    package: PackageDocument;
    fields: CreateBookingInput;
    totalAmount: number;
  }): Promise<BookingDocument>;
  findById(id: string): Promise<BookingDocument | null>;
  list(query: BookingQuery): Promise<Paginated<BookingDocument>>;
  cancel(id: string, reason?: string): Promise<BookingDocument | null>;
  decide(
    id: string,
    decision: "Confirmed" | "Rejected",
    reason?: string
  ): Promise<BookingDocument | null>;
  updateStatus(
    id: string,
    status: BookingStatus,
    completedAt?: Date | null
  ): Promise<BookingDocument | null>;
  reservePayment(id: string, transactionId: string): Promise<boolean>;
  setPayment(
    id: string,
    paymentStatus: BookingPaymentStatus,
    transactionId?: string | null
  ): Promise<BookingDocument | null>;
}

export interface TransactionRepository {
  findById(id: string): Promise<TransactionDocument | null>;
  findByTransactionId(transactionId: string): Promise<TransactionDocument | null>;
  findPendingForBooking(bookingId: string): Promise<TransactionDocument | null>;
  create(input: Omit<TransactionDocument, "_id">): Promise<TransactionDocument>;
  attachGatewaySession(
    id: string,
    sessionKey: string | null,
    gatewayUrl: string
  ): Promise<TransactionDocument | null>;
  markPaid(id: string, valId: string): Promise<TransactionDocument | null>;
  markFailed(id: string, reason: string): Promise<TransactionDocument | null>;
  list(query: TransactionQueryInput & { customerId?: string; managerId?: string }): Promise<Paginated<TransactionDocument>>;
  findByBookingId(bookingId: string, status?: "Pending" | "Paid" | "Failed"): Promise<TransactionDocument | null>;
}

export interface ReviewRepository {
  findByBooking(bookingId: string): Promise<ReviewDocument | null>;
  findById(id: string): Promise<ReviewDocument | null>;
  create(input: Omit<ReviewDocument, "_id">): Promise<ReviewDocument>;
  list(query: { page: number; limit: number; packageId?: string; featured?: boolean }): Promise<Paginated<ReviewDocument>>;
  remove(id: string): Promise<boolean>;
}

export interface ContactRepository {
  create(input: Omit<ContactMessageDocument, "_id">): Promise<ContactMessageDocument>;
  list(query: { page: number; limit: number }): Promise<Paginated<ContactMessageDocument>>;
}
