import type { NextFunction, Request, RequestHandler, Response } from "express";
import { vi } from "vitest";
import { createApp } from "../src/app.js";
import type {
  AdminUserQuery,
  BookingQuery,
  BookingRepository,
  CategoryRepository,
  ContactRepository,
  PackageRepository,
  ReviewRepository,
  TransactionRepository,
  UserRepository,
} from "../src/domain/repositories.js";
import type { ApiDependencies } from "../src/services/dependencies.js";
import type {
  AiGenerator,
  PaymentGateway,
  PaymentGatewayInitiation,
  PaymentGatewayInitiationResult,
  PaymentGatewayTransaction,
  PaymentGatewayValidation,
} from "../src/domain/services.js";
import { BookingPaymentService } from "../src/services/payment.service.js";
import { AppError } from "../src/utils/AppError.js";
import { GroundedAiAssistant } from "../src/services/ai.service.js";
import type {
  BookingDocument,
  BookingStatus,
  CategoryDocument,
  ContactMessageDocument,
  ManagerSnapshot,
  MenuItemDocument,
  PackageDocument,
  Paginated,
  ReviewDocument,
  TransactionDocument,
  UserDocument,
  UserRole,
} from "../src/domain/types.js";
import type { AuthenticatedRequest } from "../src/types/auth.types.js";

const now = () => new Date("2026-06-01T00:00:00.000Z");
let sequence = 0;
const nextId = (prefix: string) => `${prefix}-${++sequence}`;

function page<T>(items: T[], query: { page: number; limit: number }): Paginated<T> {
  const start = (query.page - 1) * query.limit;
  return { items: items.slice(start, start + query.limit), total: items.length, page: query.page, limit: query.limit };
}

export interface MemoryStore {
  users: UserDocument[];
  categories: CategoryDocument[];
  packages: PackageDocument[];
  bookings: BookingDocument[];
  transactions: TransactionDocument[];
  reviews: ReviewDocument[];
  contacts: ContactMessageDocument[];
}

class MemoryUsers implements UserRepository {
  constructor(private readonly store: MemoryStore) {}

  async list(query: AdminUserQuery): Promise<Paginated<UserDocument>> {
    let items = [...this.store.users];
    if (query.role) items = items.filter((item) => item.role === query.role);
    if (query.search) {
      const needle = query.search.toLowerCase();
      items = items.filter((item) => item.name.toLowerCase().includes(needle) || item.email.toLowerCase().includes(needle));
    }
    return page(items, query);
  }

  async findById(id: string): Promise<UserDocument | null> {
    return this.store.users.find((item) => String(item._id) === id) ?? null;
  }

  async findByEmail(email: string): Promise<UserDocument | null> {
    return this.store.users.find((item) => item.email.toLowerCase() === email.toLowerCase()) ?? null;
  }

  async createManager(input: {
    name: string;
    email: string;
    passwordHash: string;
    phone?: string;
    businessProfile: NonNullable<UserDocument["businessProfile"]>;
  }): Promise<UserDocument> {
    if (await this.findByEmail(input.email)) throw new Error("DUPLICATE_EMAIL");
    const user: UserDocument = {
      _id: nextId("user"),
      name: input.name,
      email: input.email.toLowerCase(),
      emailVerified: false,
      image: null,
      role: "manager",
      isActive: true,
      phone: input.phone ?? null,
      businessProfile: input.businessProfile,
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.users.push(user);
    return user;
  }

  async updateRole(id: string, role: UserRole): Promise<UserDocument | null> {
    const user = await this.findById(id);
    if (!user) return null;
    user.role = role;
    return user;
  }

  async setActive(id: string, isActive: boolean): Promise<UserDocument | null> {
    const user = await this.findById(id);
    if (!user) return null;
    user.isActive = isActive;
    return user;
  }
}

class MemoryCategories implements CategoryRepository {
  constructor(private readonly store: MemoryStore) {}

  async listActive(): Promise<CategoryDocument[]> {
    return this.store.categories.filter((item) => item.isActive !== false).sort((a, b) => a.name.localeCompare(b.name));
  }

  async list(query: { page: number; limit: number }): Promise<Paginated<CategoryDocument>> {
    return page([...this.store.categories].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()), query);
  }

  async findById(id: string): Promise<CategoryDocument | null> {
    return this.store.categories.find((item) => String(item._id) === id) ?? null;
  }

  async findByNameOrSlug(value: string): Promise<CategoryDocument | null> {
    const needle = value.toLowerCase();
    return this.store.categories.find(
      (item) => item.name.toLowerCase() === needle || item.slug.toLowerCase() === needle
    ) ?? null;
  }

  async create(input: { name: string; slug: string; description: string; image?: string | null; isActive: boolean }): Promise<CategoryDocument> {
    const category: CategoryDocument = {
      _id: nextId("cat"),
      name: input.name,
      slug: input.slug,
      description: input.description ?? "",
      image: input.image ?? null,
      isActive: input.isActive,
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.categories.push(category);
    return category;
  }

  async update(id: string, input: Partial<CategoryDocument>): Promise<CategoryDocument | null> {
    const category = await this.findById(id);
    if (!category) return null;
    Object.assign(category, input, { updatedAt: now() });
    return category;
  }

  async remove(id: string): Promise<{ deleted: boolean; category: CategoryDocument | null }> {
    const category = await this.findById(id);
    if (!category) return { deleted: false, category: null };
    if (await this.countPackages(id)) {
      category.isActive = false;
      return { deleted: false, category };
    }
    this.store.categories = this.store.categories.filter((item) => String(item._id) !== id);
    return { deleted: true, category };
  }

  async countPackages(id: string): Promise<number> {
    return this.store.packages.filter((item) => item.categoryId === id).length;
  }
}

class MemoryPackages implements PackageRepository {
  constructor(private readonly store: MemoryStore) {}

  async list(query: {
    search?: string;
    category?: string;
    minPrice?: number;
    maxPrice?: number;
    sort?: "price_asc" | "price_desc";
    featured?: boolean;
    page: number;
    limit: number;
    managerId?: string;
    includeArchived?: boolean;
    includeHidden?: boolean;
  }): Promise<Paginated<PackageDocument>> {
    let items = [...this.store.packages];
    if (query.managerId) {
      items = items.filter((item) => item.managerId === query.managerId);
      if (!query.includeArchived) items = items.filter((item) => !item.isArchived);
    } else if (query.includeHidden) {
      items = items.filter((item) => !item.isArchived);
    } else {
      items = items.filter((item) => item.isActive !== false && !item.isArchived && item.isAvailable !== false);
    }
    if (query.featured) items = items.filter((item) => item.isFeatured);
    if (query.search) {
      const needle = query.search.toLowerCase();
      items = items.filter((item) => item.name.toLowerCase().includes(needle));
    }
    if (query.category) {
      const needle = query.category.toLowerCase();
      items = items.filter(
        (item) =>
          item.categoryId === query.category ||
          item.categoryName.toLowerCase().includes(needle) ||
          item.categorySlug === needle
      );
    }
    if (query.minPrice !== undefined) items = items.filter((item) => item.pricePerPerson >= query.minPrice!);
    if (query.maxPrice !== undefined) items = items.filter((item) => item.pricePerPerson <= query.maxPrice!);
    if (query.sort === "price_asc") items.sort((a, b) => a.pricePerPerson - b.pricePerPerson);
    else if (query.sort === "price_desc") items.sort((a, b) => b.pricePerPerson - a.pricePerPerson);
    else items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return page(items, query);
  }

  async findById(id: string): Promise<PackageDocument | null> {
    return this.store.packages.find((item) => String(item._id) === id) ?? null;
  }

  async create(input: {
    manager: ManagerSnapshot;
    category: CategoryDocument;
    fields: {
      name: string;
      description: string;
      image?: string | null;
      additionalImages: string[];
      pricePerPerson: number;
      minimumGuests: number;
      menuItems: MenuItemDocument[];
      additionalInformation: string;
      isAvailable: boolean;
      isFeatured: boolean;
    };
    menuItems: MenuItemDocument[];
  }): Promise<PackageDocument> {
    const item: PackageDocument = {
      _id: nextId("pkg"),
      managerId: input.manager.id,
      manager: input.manager,
      categoryId: String(input.category._id),
      categoryName: input.category.name,
      categorySlug: input.category.slug,
      name: input.fields.name,
      description: input.fields.description,
      image: input.fields.image ?? null,
      images: input.fields.additionalImages ?? [],
      pricePerPerson: input.fields.pricePerPerson,
      minimumGuests: input.fields.minimumGuests,
      menuItems: input.menuItems,
      additionalInformation: input.fields.additionalInformation ?? "",
      isAvailable: input.fields.isAvailable,
      isActive: true,
      isArchived: false,
      isFeatured: input.fields.isFeatured,
      createdAt: now(),
      updatedAt: now(),
    };
    this.store.packages.push(item);
    return item;
  }

  async update(id: string, input: {
    fields: Partial<PackageDocument>;
    category?: CategoryDocument;
    manager?: ManagerSnapshot;
    menuItems?: MenuItemDocument[];
  }): Promise<PackageDocument | null> {
    const item = await this.findById(id);
    if (!item) return null;
    const fields = input.fields;
    if (fields.name !== undefined) item.name = fields.name;
    if (fields.description !== undefined) item.description = fields.description;
    if (fields.image !== undefined) item.image = fields.image;
    if (fields.pricePerPerson !== undefined) item.pricePerPerson = fields.pricePerPerson;
    if (fields.minimumGuests !== undefined) item.minimumGuests = fields.minimumGuests;
    if (fields.additionalInformation !== undefined) item.additionalInformation = fields.additionalInformation;
    if (fields.isAvailable !== undefined) item.isAvailable = fields.isAvailable;
    if (fields.isFeatured !== undefined) item.isFeatured = fields.isFeatured;
    if (input.category) {
      item.categoryId = String(input.category._id);
      item.categoryName = input.category.name;
      item.categorySlug = input.category.slug;
    }
    if (input.manager) item.manager = input.manager;
    if (input.menuItems) item.menuItems = input.menuItems;
    item.updatedAt = now();
    return item;
  }

  async archive(id: string): Promise<PackageDocument | null> {
    const item = await this.findById(id);
    if (!item) return null;
    item.isArchived = true;
    item.isActive = false;
    item.isAvailable = false;
    return item;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.store.packages.length;
    this.store.packages = this.store.packages.filter((item) => String(item._id) !== id);
    return this.store.packages.length < before;
  }

  async countBookings(id: string): Promise<number> {
    return this.store.bookings.filter((item) => item.packageId === id).length;
  }
}

class MemoryBookings implements BookingRepository {
  constructor(private readonly store: MemoryStore) {}

  async create(input: {
    customer: { id: string; name: string; email: string };
    package: PackageDocument;
    fields: {
      eventType: string;
      eventDate: Date;
      eventLocation: string;
      guestCount: number;
      specialRequirements: string;
    };
    totalAmount: number;
  }): Promise<BookingDocument> {
    const booking: BookingDocument = {
      _id: nextId("booking"),
      bookingCode: `CP-${String(this.store.bookings.length + 1).padStart(4, "0")}`,
      customerId: input.customer.id,
      customerName: input.customer.name,
      customerEmail: input.customer.email,
      managerId: input.package.managerId,
      packageId: String(input.package._id),
      packageName: input.package.name,
      packageImage: input.package.image,
      packageDescription: input.package.description,
      pricePerPersonSnapshot: input.package.pricePerPerson,
      minimumGuestsSnapshot: input.package.minimumGuests,
      menuItemsSnapshot: input.package.menuItems,
      managerSnapshot: input.package.manager,
      eventType: input.fields.eventType,
      eventDate: input.fields.eventDate,
      eventLocation: input.fields.eventLocation,
      guestCount: input.fields.guestCount,
      specialRequirements: input.fields.specialRequirements,
      totalAmount: input.totalAmount,
      status: "Pending",
      paymentStatus: "Unpaid",
      transactionId: null,
      createdAt: now(),
      updatedAt: now(),
      completedAt: null,
    };
    this.store.bookings.push(booking);
    return booking;
  }

  async findById(id: string): Promise<BookingDocument | null> {
    return this.store.bookings.find((item) => String(item._id) === id) ?? null;
  }

  async list(query: BookingQuery): Promise<Paginated<BookingDocument>> {
    let items = [...this.store.bookings];
    if (query.customerId) items = items.filter((item) => item.customerId === query.customerId);
    if (query.managerId) items = items.filter((item) => item.managerId === query.managerId);
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.paymentStatus) items = items.filter((item) => item.paymentStatus === query.paymentStatus);
    if (query.customerName) {
      const needle = query.customerName.toLowerCase();
      items = items.filter((item) => item.customerName.toLowerCase().includes(needle));
    }
    if (query.eventDate) items = items.filter((item) => item.eventDate.toISOString().startsWith(query.eventDate!));
    items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return page(items, query);
  }

  async cancel(id: string, reason?: string): Promise<BookingDocument | null> {
    const booking = await this.findById(id);
    if (!booking || booking.status !== "Pending") return null;
    booking.status = "Cancelled";
    booking.cancellationReason = reason ?? null;
    return booking;
  }

  async decide(id: string, decision: "Confirmed" | "Rejected", reason?: string): Promise<BookingDocument | null> {
    const booking = await this.findById(id);
    if (!booking || booking.status !== "Pending") return null;
    booking.status = decision;
    if (decision === "Rejected") booking.rejectionReason = reason ?? null;
    return booking;
  }

  async updateStatus(id: string, status: BookingStatus, completedAt: Date | null = null): Promise<BookingDocument | null> {
    const booking = await this.findById(id);
    if (!booking) return null;
    booking.status = status;
    if (status === "Completed") booking.completedAt = completedAt ?? now();
    return booking;
  }

  async reservePayment(id: string, transactionId: string): Promise<boolean> {
    const booking = await this.findById(id);
    if (
      !booking ||
      !["Confirmed", "Preparation", "In Progress", "Completed"].includes(booking.status) ||
      booking.paymentStatus === "Pending" ||
      booking.paymentStatus === "Paid" ||
      booking.paymentStatus === "Refunded"
    ) {
      return false;
    }
    booking.paymentStatus = "Pending";
    booking.transactionId = transactionId;
    return true;
  }

  async setPayment(id: string, paymentStatus: BookingDocument["paymentStatus"], transactionId: string | null = null): Promise<BookingDocument | null> {
    const booking = await this.findById(id);
    if (!booking) return null;
    booking.paymentStatus = paymentStatus;
    booking.transactionId = transactionId;
    return booking;
  }
}

class MemoryTransactions implements TransactionRepository {
  constructor(private readonly store: MemoryStore) {}

  async findById(id: string): Promise<TransactionDocument | null> {
    return this.store.transactions.find(
      (item) => String(item._id) === id || item.transactionId === id
    ) ?? null;
  }

  async findByTransactionId(transactionId: string): Promise<TransactionDocument | null> {
    return this.store.transactions.find((item) => item.transactionId === transactionId) ?? null;
  }

  async findPendingForBooking(bookingId: string): Promise<TransactionDocument | null> {
    return this.store.transactions.find((item) => item.bookingId === bookingId && item.status === "Pending") ?? null;
  }

  async findByBookingId(
    bookingId: string,
    status?: TransactionDocument["status"]
  ): Promise<TransactionDocument | null> {
    return this.store.transactions.find(
      (item) => item.bookingId === bookingId && (!status || item.status === status)
    ) ?? null;
  }

  async create(input: Omit<TransactionDocument, "_id">): Promise<TransactionDocument> {
    const transaction: TransactionDocument = { _id: nextId("tx"), ...input };
    this.store.transactions.push(transaction);
    return transaction;
  }

  async attachGatewaySession(id: string, sessionKey: string | null, gatewayUrl: string): Promise<TransactionDocument | null> {
    const transaction = await this.findById(id);
    if (!transaction) return null;
    transaction.gatewaySessionKey = sessionKey;
    transaction.gatewayUrl = gatewayUrl;
    return transaction;
  }

  async markPaid(id: string, valId: string): Promise<TransactionDocument | null> {
    const transaction = await this.findById(id);
    if (!transaction || transaction.status === "Paid") return null;
    transaction.status = "Paid";
    transaction.valId = valId;
    transaction.paidAt = now();
    return transaction;
  }

  async markFailed(id: string, reason: string): Promise<TransactionDocument | null> {
    const transaction = await this.findById(id);
    if (!transaction || transaction.status !== "Pending") return null;
    transaction.status = "Failed";
    transaction.failureReason = reason;
    return transaction;
  }

  async list(query: { status?: TransactionDocument["status"]; bookingId?: string; customerId?: string; managerId?: string; page: number; limit: number }): Promise<Paginated<TransactionDocument>> {
    let items = [...this.store.transactions];
    if (query.status) items = items.filter((item) => item.status === query.status);
    if (query.bookingId) items = items.filter((item) => item.bookingId === query.bookingId);
    if (query.customerId) items = items.filter((item) => item.customerId === query.customerId);
    if (query.managerId) items = items.filter((item) => item.managerId === query.managerId);
    items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return page(items, query);
  }
}

class MemoryReviews implements ReviewRepository {
  constructor(private readonly store: MemoryStore) {}

  async findByBooking(bookingId: string): Promise<ReviewDocument | null> {
    return this.store.reviews.find((item) => item.bookingId === bookingId) ?? null;
  }

  async findById(id: string): Promise<ReviewDocument | null> {
    return this.store.reviews.find((item) => String(item._id) === id) ?? null;
  }

  async create(input: Omit<ReviewDocument, "_id">): Promise<ReviewDocument> {
    const review: ReviewDocument = { _id: nextId("review"), ...input };
    this.store.reviews.push(review);
    return review;
  }

  async list(query: { page: number; limit: number; packageId?: string; featured?: boolean }): Promise<Paginated<ReviewDocument>> {
    let items = [...this.store.reviews];
    if (query.packageId) items = items.filter((item) => item.packageId === query.packageId);
    if (query.featured) items = items.filter((item) => item.isFeatured);
    items.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return page(items, query);
  }

  async remove(id: string): Promise<boolean> {
    const before = this.store.reviews.length;
    this.store.reviews = this.store.reviews.filter((item) => String(item._id) !== id);
    return this.store.reviews.length < before;
  }
}

class MemoryContacts implements ContactRepository {
  constructor(private readonly store: MemoryStore) {}

  async create(input: Omit<ContactMessageDocument, "_id">): Promise<ContactMessageDocument> {
    const message: ContactMessageDocument = { _id: nextId("contact"), ...input };
    this.store.contacts.push(message);
    return message;
  }

  async list(query: { page: number; limit: number }): Promise<Paginated<ContactMessageDocument>> {
    return page([...this.store.contacts].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()), query);
  }
}

export function createMemoryRepositories(seed: Partial<MemoryStore> = {}) {
  const store: MemoryStore = {
    users: structuredClone(seed.users ?? []),
    categories: structuredClone(seed.categories ?? []),
    packages: structuredClone(seed.packages ?? []),
    bookings: structuredClone(seed.bookings ?? []),
    transactions: structuredClone(seed.transactions ?? []),
    reviews: structuredClone(seed.reviews ?? []),
    contacts: structuredClone(seed.contacts ?? []),
  };
  return {
    store,
    repos: {
      users: new MemoryUsers(store),
      categories: new MemoryCategories(store),
      packages: new MemoryPackages(store),
      bookings: new MemoryBookings(store),
      transactions: new MemoryTransactions(store),
      reviews: new MemoryReviews(store),
      contacts: new MemoryContacts(store),
    },
  };
}

export class FakeGateway implements PaymentGateway {
  configured = true;
  shouldValidate = true;
  failInitiation = false;
  validationAmountOverride: number | null = null;
  validationCurrencyOverride: string | null = null;
  validationStatusOverride: string | null = null;
  validationTransactionIdOverride: string | null = null;
  validationError: Error | null = null;
  queryResult: PaymentGatewayTransaction | null = null;
  queryError: Error | null = null;
  lastInitiation: PaymentGatewayInitiation | null = null;
  paymentMethod: "Stripe" | "SSLCommerz" = "SSLCommerz";
  webhookEvent: Record<string, unknown> | null = null;
  verifyWebhook = vi.fn(
    (_payload: Buffer | string, signature: string): Record<string, unknown> => {
      if (signature !== "test-signature") {
        throw new AppError(
          400,
          "Invalid payment webhook signature",
          "INVALID_WEBHOOK_SIGNATURE"
        );
      }
      if (!this.webhookEvent) {
        throw new AppError(
          400,
          "Invalid payment webhook payload",
          "INVALID_WEBHOOK_PAYLOAD"
        );
      }
      return this.webhookEvent;
    }
  );
  initiate = vi.fn(async (input: PaymentGatewayInitiation): Promise<PaymentGatewayInitiationResult> => {
    this.lastInitiation = input;
    if (this.failInitiation) {
      throw new AppError(502, "Fake gateway rejected the request", "PAYMENT_GATEWAY_ERROR");
    }
    return { gatewayUrl: `https://pay.test/${input.transactionId}`, sessionKey: `session-${input.transactionId}` };
  });
  validate = vi.fn(async (_valId: string): Promise<PaymentGatewayValidation> => {
    if (this.validationError) throw this.validationError;
    if (!this.shouldValidate || !this.lastInitiation) return { valid: false };
    const status = this.validationStatusOverride ?? "VALID";
    return {
      valid: status === "VALID",
      transactionId: this.validationTransactionIdOverride ?? this.lastInitiation.transactionId,
      amount: this.validationAmountOverride ?? this.lastInitiation.amount,
      currency: this.validationCurrencyOverride ?? "BDT",
      status,
    };
  });

  queryTransaction = vi.fn(async (transactionId: string): Promise<PaymentGatewayTransaction | null> => {
    if (this.queryError) throw this.queryError;
    if (this.queryResult) return this.queryResult;
    if (!this.lastInitiation) return null;
    return {
      transactionId,
      valId: `VAL-QUERY-${transactionId}`,
      amount: this.lastInitiation.amount,
      currency: "BDT",
      status: "VALID",
    };
  });

  isConfigured(): boolean {
    return this.configured;
  }

  baseUrl(): string {
    return "https://pay.test";
  }
}

export class FakeAiGenerator implements AiGenerator {
  configured = true;
  response = JSON.stringify({ answer: "Here are suitable packages.", packageIds: [] });
  generate = vi.fn(async (_prompt: string): Promise<string> => this.response);
  isConfigured(): boolean {
    return this.configured;
  }
}

export function authGuardFor(role?: UserRole, id = "user-1"): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (role) {
      (req as AuthenticatedRequest).user = {
        id,
        email: `${id}@caterpro.test`,
        name: `User ${id}`,
        role,
        isActive: true,
      };
    }
    next();
  };
}

export function createTestApp(options: {
  role?: UserRole;
  userId?: string;
  verifyAuth?: RequestHandler;
  seed?: Partial<MemoryStore>;
  gateway?: FakeGateway;
  gateways?: Partial<Record<"Stripe" | "SSLCommerz", FakeGateway>>;
  generator?: FakeAiGenerator;
  api?: Partial<ApiDependencies>;
} = {}) {
  const { store, repos } = createMemoryRepositories(options.seed);
  const gateway = options.gateway ?? new FakeGateway();
  const generator = options.generator ?? new FakeAiGenerator();
  const payments = new BookingPaymentService(
    repos.bookings,
    repos.transactions,
    options.gateways ?? gateway
  );
  const assistant = new GroundedAiAssistant(generator);
  const analytics = {
    customer: vi.fn(async (id: string) => ({ scope: "customer", id })),
    manager: vi.fn(async (id: string) => ({ scope: "manager", id })),
    admin: vi.fn(async () => ({ scope: "admin" })),
  };
  const api: ApiDependencies = { ...repos, payments, assistant, analytics, ...(options.api ?? {}) };
  const guard = options.verifyAuth ?? authGuardFor(options.role, options.userId);

  return {
    app: createApp({ auth: { verifyAuth: guard }, api }),
    store,
    repos,
    gateway,
    generator,
    analytics,
    api,
  };
}

export function makeUser(role: UserRole, overrides: Partial<UserDocument> = {}): UserDocument {
  return {
    _id: nextId("user"),
    name: "Test User",
    email: `${nextId("email")}@caterpro.test`,
    emailVerified: true,
    role,
    isActive: true,
    createdAt: now(),
    updatedAt: now(),
    ...overrides,
  };
}

export function makeManagerSnapshot(id = "manager-1"): ManagerSnapshot {
  return {
    id,
    name: "Manager One",
    businessName: "Manager One Catering",
    businessPhone: "01700000000",
    businessAddress: "Dhaka",
  };
}

export function makeCategory(overrides: Partial<CategoryDocument> = {}): CategoryDocument {
  return {
    _id: nextId("cat"),
    name: "Wedding Catering",
    slug: "wedding-catering",
    description: "Wedding catering services",
    image: null,
    isActive: true,
    createdAt: now(),
    updatedAt: now(),
    ...overrides,
  };
}

export function makeMenu(items: Array<Partial<MenuItemDocument>> = []): MenuItemDocument[] {
  return items.map((item, index) => ({
    id: item.id ?? `menu-${index + 1}`,
    name: item.name ?? "Rice",
    description: item.description ?? "Steamed rice",
    category: item.category ?? "Main",
    image: item.image ?? null,
  }));
}

export function makePackage(overrides: Partial<PackageDocument> = {}): PackageDocument {
  const manager = overrides.manager ?? makeManagerSnapshot();
  const category = overrides.categoryId ?? "cat-1";
  return {
    _id: nextId("pkg"),
    managerId: manager.id,
    manager,
    categoryId: category,
    categoryName: "Wedding Catering",
    categorySlug: "wedding-catering",
    name: "Royal Wedding Package",
    description: "A complete wedding catering package",
    image: null,
    images: [],
    pricePerPerson: 500,
    minimumGuests: 50,
    menuItems: makeMenu(),
    additionalInformation: "Fresh ingredients",
    isAvailable: true,
    isActive: true,
    isArchived: false,
    isFeatured: false,
    createdAt: now(),
    updatedAt: now(),
    ...overrides,
  };
}

export function makeBooking(pkg: PackageDocument, overrides: Partial<BookingDocument> = {}): BookingDocument {
  const guestCount = overrides.guestCount ?? 100;
  return {
    _id: nextId("booking"),
    bookingCode: `CP-${nextId("code")}`,
    customerId: "customer-1",
    customerName: "Customer One",
    customerEmail: "customer-1@caterpro.test",
    managerId: pkg.managerId,
    packageId: String(pkg._id),
    packageName: pkg.name,
    packageImage: pkg.image,
    packageDescription: pkg.description,
    pricePerPersonSnapshot: pkg.pricePerPerson,
    minimumGuestsSnapshot: pkg.minimumGuests,
    menuItemsSnapshot: pkg.menuItems,
    managerSnapshot: pkg.manager,
    eventType: "Wedding",
    eventDate: new Date("2026-12-01T00:00:00.000Z"),
    eventLocation: "Dhaka Convention Centre",
    guestCount,
    specialRequirements: "No peanuts",
    totalAmount: overrides.totalAmount ?? pkg.pricePerPerson * guestCount,
    status: "Pending",
    paymentStatus: "Unpaid",
    transactionId: null,
    createdAt: now(),
    updatedAt: now(),
    completedAt: null,
    ...overrides,
  };
}
