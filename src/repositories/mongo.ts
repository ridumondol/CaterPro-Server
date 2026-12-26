import { randomBytes, randomUUID } from "node:crypto";
import {
  ClientSession,
  Db,
  ObjectId,
  type Filter,
  type Sort,
} from "mongodb";
import { getCollections, getDb, startSession } from "../config/db.js";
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
} from "../domain/repositories.js";
import type {
  BookingDocument,
  BookingPaymentStatus,
  BookingStatus,
  CategoryDocument,
  ContactMessageDocument,
  MenuItemDocument,
  PackageDocument,
  Paginated,
  ReviewDocument,
  TransactionDocument,
  TransactionStatus,
  UserDocument,
  UserRole,
} from "../domain/types.js";
import { AppError } from "../utils/AppError.js";

type AnyRecord = Record<string, unknown>;

function idFilter(id: string): Filter<AnyRecord> {
  const filters: AnyRecord[] = [{ _id: id }];
  if (ObjectId.isValid(id)) filters.unshift({ _id: new ObjectId(id) });
  return { $or: filters } as Filter<AnyRecord>;
}

function asDoc<T>(value: unknown): T | null {
  return value ? (value as unknown as T) : null;
}

function asDocs<T>(values: readonly unknown[]): T[] {
  return values as unknown as T[];
}

function filterFor<T>(filter: Filter<AnyRecord> | AnyRecord): Filter<T> {
  return filter as Filter<T>;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

function normalizeMenu(items: MenuItemDocument[]): MenuItemDocument[] {
  return items.map((item) => ({
    id: item.id?.trim() || randomUUID(),
    name: item.name,
    description: item.description ?? "",
    category: item.category,
    image: item.image ?? null,
  }));
}

function paginated<T>(items: T[], total: number, page: number, limit: number): Paginated<T> {
  return { items, total, page, limit };
}

const CATEGORY_LOCK_PREFIX = "category-rollback:";

/**
 * Acquires an advisory mutex on a category using a unique insert.
 * Shared with `executeRollback` so package creation and category rollback
 * cannot proceed simultaneously for the same category.
 *
 * The lock insert and release must occur inside the same ClientSession
 * used by `executeRollback`'s transaction so that a process crash or
 * transaction abort automatically rolls back the lock document.
 *
 * Returns a releasable lock, or null if another operation already holds it.
 */
async function acquireCategoryLock(
  categoryId: string,
  session: ClientSession,
  db?: Db,
): Promise<{ release: () => Promise<void> } | null> {
  const dbToUse = db ?? getDb();
  const lockCollection = dbToUse.collection<AnyRecord>("migration_locks");
  const lockId = `${CATEGORY_LOCK_PREFIX}${categoryId}`;
  try {
    await lockCollection.insertOne(
      {
        _id: lockId,
        categoryId,
        lockedAt: new Date().toISOString(),
        ttlSeconds: 30,
      } as unknown as AnyRecord,
      { session },
    );
    return {
      release: async () => {
        await lockCollection.deleteOne(
          { _id: lockId } as unknown as AnyRecord,
          { session },
        );
      },
    };
  } catch (error: unknown) {
    const mongoError = error as { code?: number };
    if (mongoError.code === 11000) return null;
    throw error;
  }
}

export class MongoUserRepository implements UserRepository {
  async list(query: AdminUserQuery): Promise<Paginated<UserDocument>> {
    const { users } = getCollections();
    const filters: AnyRecord[] = [];
    if (query.role) filters.push({ role: query.role });
    if (query.search) {
      const pattern = new RegExp(escapeRegex(query.search), "i");
      filters.push({ $or: [{ name: pattern }, { email: pattern }] });
    }
    const filter = filters.length ? ({ $and: filters } as Filter<AnyRecord>) : ({} as Filter<AnyRecord>);
    const userFilter = filterFor<UserDocument>(filter);
    const [items, total] = await Promise.all([
      users.find(userFilter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      users.countDocuments(userFilter),
    ]);
    return paginated(asDocs<UserDocument>(items), total, query.page, query.limit);
  }

  async findById(id: string): Promise<UserDocument | null> {
    const { users } = getCollections();
    return asDoc<UserDocument>(await users.findOne(filterFor<UserDocument>(idFilter(id))));
  }

  async findByEmail(email: string): Promise<UserDocument | null> {
    const { users } = getCollections();
    return asDoc<UserDocument>(await users.findOne({ email: email.toLowerCase() }));
  }

  async createManager(input: {
    name: string;
    email: string;
    passwordHash: string;
    phone?: string;
    businessProfile: NonNullable<UserDocument["businessProfile"]>;
  }): Promise<UserDocument> {
    const { users, accounts } = getCollections();
    const email = input.email.toLowerCase();
    if (await this.findByEmail(email)) {
      throw new AppError(409, "An account with this email already exists", "DUPLICATE_EMAIL");
    }

    const now = new Date();
    const userId = new ObjectId();
    const user: UserDocument = {
      _id: userId,
      name: input.name,
      email,
      emailVerified: false,
      image: null,
      role: "manager",
      isActive: true,
      phone: input.phone ?? null,
      businessProfile: input.businessProfile,
      createdAt: now,
      updatedAt: now,
    };

    await users.insertOne(user);
    try {
      await accounts.insertOne({
        accountId: userId.toHexString(),
        providerId: "credential",
        userId,
        password: input.passwordHash,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      await users.deleteOne({ _id: userId });
      throw error;
    }
    return user;
  }

  async updateRole(id: string, role: UserRole): Promise<UserDocument | null> {
    const { users } = getCollections();
    return asDoc<UserDocument>(
      await users.findOneAndUpdate(
        filterFor<UserDocument>(idFilter(id)),
        { $set: { role, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async setActive(id: string, isActive: boolean): Promise<UserDocument | null> {
    const { users } = getCollections();
    return asDoc<UserDocument>(
      await users.findOneAndUpdate(
        filterFor<UserDocument>(idFilter(id)),
        { $set: { isActive, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }
}

export class MongoCategoryRepository implements CategoryRepository {
  async listActive(): Promise<CategoryDocument[]> {
    const { categories } = getCollections();
    return asDocs<CategoryDocument>(
      await categories.find({ isActive: { $ne: false } }).sort({ name: 1 }).toArray()
    );
  }

  async list(query: { page: number; limit: number }): Promise<Paginated<CategoryDocument>> {
    const { categories } = getCollections();
    const [items, total] = await Promise.all([
      categories.find({}).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      categories.countDocuments({}),
    ]);
    return paginated(asDocs<CategoryDocument>(items), total, query.page, query.limit);
  }

  async findById(id: string): Promise<CategoryDocument | null> {
    const { categories } = getCollections();
    return asDoc<CategoryDocument>(await categories.findOne(idFilter(id)));
  }

  async findByNameOrSlug(value: string): Promise<CategoryDocument | null> {
    const { categories } = getCollections();
    const pattern = new RegExp(`^${escapeRegex(value)}$`, "i");
    return asDoc<CategoryDocument>(
      await categories.findOne({ $or: [{ name: pattern }, { slug: pattern }] })
    );
  }

  async create(input: { name: string; slug: string; description: string; image?: string | null; isActive: boolean }): Promise<CategoryDocument> {
    const { categories } = getCollections();
    const now = new Date();
    const doc: CategoryDocument = {
      _id: new ObjectId(),
      name: input.name,
      slug: input.slug || slugify(input.name),
      description: input.description ?? "",
      image: input.image ?? null,
      isActive: input.isActive,
      createdAt: now,
      updatedAt: now,
    };
    await categories.insertOne(doc as unknown as AnyRecord);
    return doc;
  }

  async update(id: string, input: {
    name?: string;
    slug?: string;
    description?: string;
    image?: string | null;
    isActive?: boolean;
  }): Promise<CategoryDocument | null> {
    const { categories } = getCollections();
    return asDoc<CategoryDocument>(
      await categories.findOneAndUpdate(
        idFilter(id),
        { $set: { ...input, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async remove(id: string): Promise<{ deleted: boolean; category: CategoryDocument | null }> {
    const { categories } = getCollections();
    const inUse = (await this.countPackages(id)) > 0;
    if (inUse) {
      const category = asDoc<CategoryDocument>(
        await categories.findOneAndUpdate(
          idFilter(id),
          { $set: { isActive: false, updatedAt: new Date() } },
          { returnDocument: "after" }
        )
      );
      return { deleted: false, category };
    }
    const result = await categories.findOneAndDelete(idFilter(id));
    return { deleted: Boolean(result), category: asDoc<CategoryDocument>(result) };
  }

  async countPackages(id: string): Promise<number> {
    const { packages } = getCollections();
    return packages.countDocuments({ categoryId: id });
  }
}

export class MongoPackageRepository implements PackageRepository {
  async list(query: { search?: string; category?: string; minPrice?: number; maxPrice?: number; sort?: "price_asc" | "price_desc"; featured?: boolean; page: number; limit: number; managerId?: string; includeArchived?: boolean; includeHidden?: boolean }): Promise<Paginated<PackageDocument>> {
    const { packages } = getCollections();
    const filters: AnyRecord[] = [];

    if (query.managerId) {
      filters.push({ managerId: query.managerId });
      if (!query.includeArchived) filters.push({ isArchived: { $ne: true } });
    } else if (query.includeHidden) {
      filters.push({ isArchived: { $ne: true } });
    } else {
      filters.push({ isActive: { $ne: false }, isArchived: { $ne: true }, isAvailable: { $ne: false } });
    }

    if (query.featured) filters.push({ isFeatured: true });
    if (query.search) filters.push({ name: { $regex: new RegExp(escapeRegex(query.search), "i") } });
    if (query.category) {
      filters.push({
        $or: [
          { categoryId: query.category },
          { categorySlug: new RegExp(`^${escapeRegex(query.category)}$`, "i") },
          { categoryName: new RegExp(escapeRegex(query.category), "i") },
        ],
      });
    }
    if (query.minPrice !== undefined || query.maxPrice !== undefined) {
      const range: AnyRecord = {};
      if (query.minPrice !== undefined) range.$gte = query.minPrice;
      if (query.maxPrice !== undefined) range.$lte = query.maxPrice;
      filters.push({ pricePerPerson: range });
    }

    const filter = filters.length ? ({ $and: filters } as Filter<AnyRecord>) : ({} as Filter<AnyRecord>);
    const sort: Sort = query.sort === "price_asc"
      ? { pricePerPerson: 1, createdAt: -1 }
      : query.sort === "price_desc"
        ? { pricePerPerson: -1, createdAt: -1 }
        : { createdAt: -1 };

    const [items, total] = await Promise.all([
      packages.find(filter).sort(sort).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      packages.countDocuments(filter),
    ]);
    return paginated(asDocs<PackageDocument>(items), total, query.page, query.limit);
  }

  async findById(id: string): Promise<PackageDocument | null> {
    const { packages } = getCollections();
    return asDoc<PackageDocument>(await packages.findOne(idFilter(id)));
  }

  async create(input: {
    manager: PackageDocument["manager"];
    category: CategoryDocument;
    fields: import("../domain/schemas.js").CreatePackageInput;
    menuItems: MenuItemDocument[];
  }, session?: ClientSession, db?: Db): Promise<PackageDocument> {
    const { packages } = getCollections(db);
    const buildDocument = (): PackageDocument => {
      const now = new Date();
      return {
        _id: new ObjectId(),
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
        menuItems: normalizeMenu(input.menuItems),
        additionalInformation: input.fields.additionalInformation ?? "",
        isAvailable: input.fields.isAvailable,
        isActive: true,
        isArchived: false,
        isFeatured: input.fields.isFeatured,
        createdAt: now,
        updatedAt: now,
      };
    };

    const driverSupportsTransactions = (
      session as unknown as { supportsTransactions?: () => boolean } | undefined
    )?.supportsTransactions;
    let transactionsSupported =
      typeof driverSupportsTransactions === "function"
        ? driverSupportsTransactions.call(session)
        : null;

    if (transactionsSupported === null) {
      const dbToCheck = db ?? getDb();
      if (typeof dbToCheck.admin === "function") {
        const hello = (await dbToCheck.admin().command({ hello: 1 })) as Record<string, unknown>;
        transactionsSupported =
          Boolean(hello.setName) ||
          hello.msg === "isdbgrid" ||
          hello.serviceId !== undefined;
      } else {
        // Unit-test doubles without topology metadata keep the transactional path.
        transactionsSupported = true;
      }
    }

    // Standalone MongoDB deployments do not support multi-document transactions.
    // The package insert is a single atomic document write, so use it directly
    // there instead of opening a session/transaction that the server rejects.
    if (!transactionsSupported) {
      const doc = buildDocument();
      await packages.insertOne(doc as unknown as AnyRecord);
      return doc;
    }

    const sessionToUse = session ?? (await startSession());
    try {
      return await sessionToUse.withTransaction(async () => {
        // Write coordination: acquire an advisory lock on the category before
        // creating a package that references it. This mutex is shared with
        // category rollback (executeRollback), so a package cannot be created
        // for a category that is concurrently being rolled back. The lock is
        // acquired inside the same transaction as the package insert, so a
        // transaction abort or process crash automatically rolls back the
        // lock document — no stale locks remain.
        const lock = await acquireCategoryLock(String(input.category._id), sessionToUse, db);
        if (!lock) {
          throw new AppError(409, "Category is locked by a concurrent rollback; cannot create package", "CATEGORY_LOCKED_FOR_ROLLBACK");
        }
        try {
          const doc = buildDocument();
          await packages.insertOne(doc as unknown as AnyRecord, { session: sessionToUse });
          return doc;
        } finally {
          // Release the lock inside the transaction before commit. If the
          // transaction commits, the lock deletion is committed atomically
          // with the package insert. If the transaction aborts (including
          // due to lock release failure), the lock insert is rolled back.
          await lock.release();
        }
      });
    } finally {
      // Only end the session if we created it ourselves. If a caller
      // supplied a session, they own its lifecycle.
      if (!session) {
        await sessionToUse.endSession().catch(() => undefined);
      }
    }
  }

  async update(id: string, input: {
    fields: import("../domain/schemas.js").UpdatePackageInput;
    category?: CategoryDocument;
    manager?: PackageDocument["manager"];
    menuItems?: MenuItemDocument[];
  }): Promise<PackageDocument | null> {
    const { packages } = getCollections();
    const fields = input.fields;
    const set: AnyRecord = { updatedAt: new Date() };

    if (fields.name !== undefined) set.name = fields.name;
    if (fields.description !== undefined) set.description = fields.description;
    if (fields.image !== undefined) set.image = fields.image;
    if (fields.additionalImages !== undefined) set.images = fields.additionalImages;
    if (fields.pricePerPerson !== undefined) set.pricePerPerson = fields.pricePerPerson;
    if (fields.minimumGuests !== undefined) set.minimumGuests = fields.minimumGuests;
    if (fields.additionalInformation !== undefined) set.additionalInformation = fields.additionalInformation;
    if (fields.isAvailable !== undefined) set.isAvailable = fields.isAvailable;
    if (fields.isFeatured !== undefined) set.isFeatured = fields.isFeatured;
    if (input.category) {
      set.categoryId = String(input.category._id);
      set.categoryName = input.category.name;
      set.categorySlug = input.category.slug;
    }
    if (input.manager) set.manager = input.manager;
    if (input.menuItems) set.menuItems = normalizeMenu(input.menuItems);

    return asDoc<PackageDocument>(
      await packages.findOneAndUpdate(idFilter(id), { $set: set }, { returnDocument: "after" })
    );
  }

  async archive(id: string): Promise<PackageDocument | null> {
    const { packages } = getCollections();
    return asDoc<PackageDocument>(
      await packages.findOneAndUpdate(
        idFilter(id),
        { $set: { isArchived: true, isActive: false, isAvailable: false, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async remove(id: string): Promise<boolean> {
    const { packages } = getCollections();
    const result = await packages.deleteOne(idFilter(id));
    return result.deletedCount > 0;
  }

  async countBookings(id: string): Promise<number> {
    const { bookings } = getCollections();
    return bookings.countDocuments({ packageId: id });
  }
}

function dateRangeFilter(value: string): AnyRecord | null {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { $gte: start, $lt: end };
}

export class MongoBookingRepository implements BookingRepository {
  constructor(private readonly database?: Db) {}

  async create(input: {
    customer: { id: string; name: string; email: string };
    package: PackageDocument;
    fields: import("../domain/schemas.js").CreateBookingInput;
    totalAmount: number;
  }): Promise<BookingDocument> {
    const { bookings } = getCollections();
    const now = new Date();
    const code = `CP-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
    const doc: BookingDocument = {
      _id: new ObjectId(),
      bookingCode: code,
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
      cancellationReason: null,
      rejectionReason: null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    await bookings.insertOne(doc as unknown as AnyRecord);
    return doc;
  }

  async findById(id: string): Promise<BookingDocument | null> {
    const { bookings } = getCollections();
    return asDoc<BookingDocument>(await bookings.findOne(idFilter(id)));
  }

  async list(query: BookingQuery): Promise<Paginated<BookingDocument>> {
    const { bookings } = getCollections();
    const filters: AnyRecord[] = [];
    if (query.customerId) filters.push({ customerId: query.customerId });
    if (query.managerId) filters.push({ managerId: query.managerId });
    if (query.status) filters.push({ status: query.status });
    if (query.paymentStatus) filters.push({ paymentStatus: query.paymentStatus });
    if (query.customerName) filters.push({ customerName: { $regex: new RegExp(escapeRegex(query.customerName), "i") } });
    if (query.eventDate) {
      const range = dateRangeFilter(query.eventDate);
      if (range) filters.push({ eventDate: range });
    }
    const filter = filters.length ? ({ $and: filters } as Filter<AnyRecord>) : ({} as Filter<AnyRecord>);
    const [items, total] = await Promise.all([
      bookings.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      bookings.countDocuments(filter),
    ]);
    return paginated(asDocs<BookingDocument>(items), total, query.page, query.limit);
  }

  async cancel(id: string, reason?: string): Promise<BookingDocument | null> {
    const { bookings } = getCollections();
    return asDoc<BookingDocument>(
      await bookings.findOneAndUpdate(
        { $and: [idFilter(id), { status: "Pending" }] } as Filter<AnyRecord>,
        { $set: { status: "Cancelled", cancellationReason: reason ?? null, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async decide(id: string, decision: "Confirmed" | "Rejected", reason?: string): Promise<BookingDocument | null> {
    const { bookings } = getCollections();
    const set: AnyRecord = { status: decision, updatedAt: new Date() };
    if (decision === "Rejected") set.rejectionReason = reason ?? null;
    return asDoc<BookingDocument>(
      await bookings.findOneAndUpdate(
        { $and: [idFilter(id), { status: "Pending" }] } as Filter<AnyRecord>,
        { $set: set },
        { returnDocument: "after" }
      )
    );
  }

  async updateStatus(id: string, status: BookingStatus, completedAt: Date | null = null): Promise<BookingDocument | null> {
    const { bookings } = getCollections();
    const set: AnyRecord = { status, updatedAt: new Date() };
    if (status === "Completed") set.completedAt = completedAt ?? new Date();
    return asDoc<BookingDocument>(
      await bookings.findOneAndUpdate(idFilter(id), { $set: set }, { returnDocument: "after" })
    );
  }

  async reservePayment(id: string, transactionId: string): Promise<boolean> {
    const { bookings } = this.database
      ? getCollections(this.database)
      : getCollections();
    const result = await bookings.updateOne(
      {
        $and: [
          idFilter(id),
          { status: { $in: ["Confirmed", "Preparation", "In Progress", "Completed"] } },
          { paymentStatus: { $nin: ["Pending", "Paid", "Refunded"] } },
        ],
      } as Filter<AnyRecord>,
      {
        $set: {
          paymentStatus: "Pending",
          transactionId,
          updatedAt: new Date(),
        },
      }
    );
    return result.modifiedCount === 1;
  }

  async setPayment(id: string, paymentStatus: BookingPaymentStatus, transactionId: string | null = null): Promise<BookingDocument | null> {
    const { bookings } = this.database
      ? getCollections(this.database)
      : getCollections();
    return asDoc<BookingDocument>(
      await bookings.findOneAndUpdate(
        idFilter(id),
        { $set: { paymentStatus, transactionId, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }
}

export class MongoTransactionRepository implements TransactionRepository {
  async findById(id: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    const filters: AnyRecord[] = [{ _id: id }, { transactionId: id }];
    if (ObjectId.isValid(id)) filters.unshift({ _id: new ObjectId(id) });
    return asDoc<TransactionDocument>(
      await transactions.findOne({ $or: filters } as Filter<AnyRecord>)
    );
  }

  async findByTransactionId(transactionId: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    return asDoc<TransactionDocument>(await transactions.findOne({ transactionId }));
  }

  async findPendingForBooking(bookingId: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    return asDoc<TransactionDocument>(
      await transactions.findOne({ bookingId, status: "Pending" }, { sort: { createdAt: -1 } })
    );
  }

  async findByBookingId(bookingId: string, status?: "Pending" | "Paid" | "Failed"): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    const filters: AnyRecord[] = [{ bookingId }];
    if (status) filters.push({ status });
    return asDoc<TransactionDocument>(
      await transactions.findOne({ $and: filters } as Filter<AnyRecord>)
    );
  }

  async create(input: Omit<TransactionDocument, "_id">): Promise<TransactionDocument> {
    const { transactions } = getCollections();
    const doc = { _id: new ObjectId(), ...input } as TransactionDocument;
    await transactions.insertOne(doc as unknown as AnyRecord);
    return doc;
  }

  async attachGatewaySession(id: string, sessionKey: string | null, gatewayUrl: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    return asDoc<TransactionDocument>(
      await transactions.findOneAndUpdate(
        idFilter(id),
        { $set: { gatewaySessionKey: sessionKey, gatewayUrl, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async markPaid(id: string, valId: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    return asDoc<TransactionDocument>(
      await transactions.findOneAndUpdate(
        { $and: [idFilter(id), { status: { $ne: "Paid" } }] } as Filter<AnyRecord>,
        { $set: { status: "Paid", valId, paidAt: new Date(), updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async markFailed(id: string, reason: string): Promise<TransactionDocument | null> {
    const { transactions } = getCollections();
    return asDoc<TransactionDocument>(
      await transactions.findOneAndUpdate(
        { $and: [idFilter(id), { status: "Pending" }] } as Filter<AnyRecord>,
        { $set: { status: "Failed", failureReason: reason, updatedAt: new Date() } },
        { returnDocument: "after" }
      )
    );
  }

  async list(query: { status?: TransactionStatus; bookingId?: string; customerId?: string; managerId?: string; page: number; limit: number }): Promise<Paginated<TransactionDocument>> {
    const { transactions } = getCollections();
    const filters: AnyRecord[] = [];
    if (query.status) filters.push({ status: query.status });
    if (query.bookingId) filters.push({ bookingId: query.bookingId });
    if (query.customerId) filters.push({ customerId: query.customerId });
    if (query.managerId) filters.push({ managerId: query.managerId });
    const filter = filters.length ? ({ $and: filters } as Filter<AnyRecord>) : ({} as Filter<AnyRecord>);
    const [items, total] = await Promise.all([
      transactions.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      transactions.countDocuments(filter),
    ]);
    return paginated(asDocs<TransactionDocument>(items), total, query.page, query.limit);
  }
}

export class MongoReviewRepository implements ReviewRepository {
  async findByBooking(bookingId: string): Promise<ReviewDocument | null> {
    const { reviews } = getCollections();
    return asDoc<ReviewDocument>(await reviews.findOne({ bookingId }));
  }

  async findById(id: string): Promise<ReviewDocument | null> {
    const { reviews } = getCollections();
    return asDoc<ReviewDocument>(await reviews.findOne(idFilter(id)));
  }

  async create(input: Omit<ReviewDocument, "_id">): Promise<ReviewDocument> {
    const { reviews } = getCollections();
    const doc = { _id: new ObjectId(), ...input } as ReviewDocument;
    await reviews.insertOne(doc as unknown as AnyRecord);
    return doc;
  }

  async list(query: { page: number; limit: number; packageId?: string; featured?: boolean }): Promise<Paginated<ReviewDocument>> {
    const { reviews } = getCollections();
    const filters: AnyRecord[] = [];
    if (query.packageId) filters.push({ packageId: query.packageId });
    if (query.featured) filters.push({ isFeatured: true });
    const filter = filters.length ? ({ $and: filters } as Filter<AnyRecord>) : ({} as Filter<AnyRecord>);
    const [items, total] = await Promise.all([
      reviews.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      reviews.countDocuments(filter),
    ]);
    return paginated(asDocs<ReviewDocument>(items), total, query.page, query.limit);
  }

  async remove(id: string): Promise<boolean> {
    const { reviews } = getCollections();
    const result = await reviews.deleteOne(idFilter(id));
    return result.deletedCount > 0;
  }
}

export class MongoContactRepository implements ContactRepository {
  async create(input: Omit<ContactMessageDocument, "_id">): Promise<ContactMessageDocument> {
    const { contactMessages } = getCollections();
    const doc = { _id: new ObjectId(), ...input } as ContactMessageDocument;
    await contactMessages.insertOne(doc as unknown as AnyRecord);
    return doc;
  }

  async list(query: { page: number; limit: number }): Promise<Paginated<ContactMessageDocument>> {
    const { contactMessages } = getCollections();
    const [items, total] = await Promise.all([
      contactMessages.find({}).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).toArray(),
      contactMessages.countDocuments({}),
    ]);
    return paginated(asDocs<ContactMessageDocument>(items), total, query.page, query.limit);
  }
}

export const defaultRepositories = {
  users: new MongoUserRepository(),
  categories: new MongoCategoryRepository(),
  packages: new MongoPackageRepository(),
  bookings: new MongoBookingRepository(),
  transactions: new MongoTransactionRepository(),
  reviews: new MongoReviewRepository(),
  contacts: new MongoContactRepository(),
};

export type DefaultRepositories = typeof defaultRepositories;
