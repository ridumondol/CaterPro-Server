import {
  ClientSession,
  Collection,
  Db,
  IndexDescription,
  MongoClient,
  ServerApiVersion,
} from "mongodb";
import { requireMongoEnv } from "./env.js";
import type { UserDocument } from "../types/auth.types.js";

export const BETTER_AUTH_COLLECTIONS = {
  users: "user",
  sessions: "session",
  accounts: "account",
  verifications: "verification",
  jwks: "jwks",
} as const;

export const APP_COLLECTIONS = {
  categories: "categories",
  packages: "packages",
  bookings: "bookings",
  transactions: "transactions",
  reviews: "reviews",
  contactMessages: "contactMessages",
} as const;

let mongoClient: MongoClient | null = null;
let database: Db | null = null;

export function getMongoClient(): MongoClient {
  if (!mongoClient) {
    throw new Error("Database client not initialized. Call connectDatabase() first.");
  }
  return mongoClient;
}

export async function startSession(): Promise<ClientSession> {
  return getMongoClient().startSession();
}

export async function connectDatabase(): Promise<Db> {
  if (database && mongoClient) {
    return database;
  }

  const { uri, dbName } = requireMongoEnv();
  const client = new MongoClient(uri, {
    retryWrites: false,
    serverApi: {
      version: ServerApiVersion.v1,
      strict: false,
      deprecationErrors: true,
    },
  });

  await client.connect();
  const db = client.db(dbName);
  await db.command({ ping: 1 });

  console.info("[mongo-debug] Express client connected", {
    databaseName: db.databaseName,
    retryWrites: client.options.retryWrites,
  });

  mongoClient = client;
  database = db;
  return db;
}

export function getDb(): Db {
  if (!database) {
    throw new Error(
      "Database not initialized. Call connectDatabase() before accessing collections."
    );
  }
  return database;
}

export async function pingDatabase(): Promise<boolean> {
  if (!database) return false;
  try {
    await database.command({ ping: 1 });
    return true;
  } catch {
    return false;
  }
}

export async function closeDatabase(): Promise<void> {
  if (mongoClient) {
    await mongoClient.close();
    mongoClient = null;
    database = null;
  }
}

export function getCollections(db: Db = getDb()): {
  users: Collection<UserDocument>;
  accounts: Collection<Record<string, unknown>>;
  categories: Collection<Record<string, unknown>>;
  packages: Collection<Record<string, unknown>>;
  bookings: Collection<Record<string, unknown>>;
  transactions: Collection<Record<string, unknown>>;
  reviews: Collection<Record<string, unknown>>;
  contactMessages: Collection<Record<string, unknown>>;
} {
  return {
    users: db.collection<UserDocument>(BETTER_AUTH_COLLECTIONS.users),
    accounts: db.collection(BETTER_AUTH_COLLECTIONS.accounts),
    categories: db.collection(APP_COLLECTIONS.categories),
    packages: db.collection(APP_COLLECTIONS.packages),
    bookings: db.collection(APP_COLLECTIONS.bookings),
    transactions: db.collection(APP_COLLECTIONS.transactions),
    reviews: db.collection(APP_COLLECTIONS.reviews),
    contactMessages: db.collection(APP_COLLECTIONS.contactMessages),
  };
}

export interface CollectionIndexSpec {
  collection: string;
  indexes: IndexDescription[];
}

export const APP_INDEX_SPECS: readonly CollectionIndexSpec[] = [
  {
    collection: APP_COLLECTIONS.categories,
    indexes: [
      { key: { slug: 1 }, name: "uniq_category_slug", unique: true },
      { key: { name: 1 }, name: "uniq_category_name", unique: true },
      { key: { isActive: 1 }, name: "idx_category_active" },
    ],
  },
  {
    collection: APP_COLLECTIONS.packages,
    indexes: [
      { key: { managerId: 1, createdAt: -1 }, name: "idx_pkg_manager" },
      {
        key: { isActive: 1, isArchived: 1, categoryId: 1, pricePerPerson: 1 },
        name: "idx_pkg_catalog_filter",
      },
      {
        key: { isFeatured: 1, isActive: 1, isArchived: 1 },
        name: "idx_pkg_featured",
      },
      {
        key: { name: "text", description: "text" },
        name: "idx_pkg_text_search",
      },
    ],
  },
  {
    collection: APP_COLLECTIONS.bookings,
    indexes: [
      { key: { bookingCode: 1 }, name: "uniq_booking_code", unique: true },
      { key: { customerId: 1, createdAt: -1 }, name: "idx_booking_customer" },
      {
        key: { managerId: 1, status: 1, eventDate: 1 },
        name: "idx_booking_manager_status",
      },
      {
        key: { status: 1, paymentStatus: 1 },
        name: "idx_booking_status_payment",
      },
      { key: { packageId: 1 }, name: "idx_booking_package" },
    ],
  },
  {
    collection: APP_COLLECTIONS.transactions,
    indexes: [
      {
        key: { transactionId: 1 },
        name: "uniq_transaction_id",
        unique: true,
      },
      { key: { bookingId: 1, status: 1 }, name: "idx_tx_booking_status" },
      { key: { customerId: 1, createdAt: -1 }, name: "idx_tx_customer" },
      {
        key: { managerId: 1, status: 1, createdAt: -1 },
        name: "idx_tx_manager_status",
      },
      {
        key: { bookingId: 1 },
        name: "uniq_paid_booking_transaction",
        unique: true,
        partialFilterExpression: { status: "Paid" },
      },
    ],
  },
  {
    collection: APP_COLLECTIONS.reviews,
    indexes: [
      { key: { bookingId: 1 }, name: "uniq_review_booking", unique: true },
      { key: { packageId: 1, createdAt: -1 }, name: "idx_review_package" },
      { key: { isFeatured: 1, rating: -1 }, name: "idx_review_featured" },
    ],
  },
  {
    collection: APP_COLLECTIONS.contactMessages,
    indexes: [{ key: { createdAt: -1 }, name: "idx_contact_created" }],
  },
];

/**
 * Creates indexes only for application collections.
 * BetterAuth-managed collections (user, session, account, verification, jwks)
 * are intentionally left untouched to prevent index option conflicts.
 */
export async function ensureAppIndexes(db: Db = getDb()): Promise<void> {
  await Promise.all(
    APP_INDEX_SPECS.map(({ collection, indexes }) =>
      db.collection(collection).createIndexes(indexes)
    )
  );
}
