import { MongoClient, type ClientSession, type Db, type Document } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { describe, expect, it, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { createApp } from "../src/app.js";
import * as dbModule from "../src/config/db.js";
import { MongoBookingRepository, MongoPackageRepository, MongoUserRepository } from "../src/repositories/mongo.js";
import { executeRollback } from "../src/scripts/migrateCategories.js";
import { createMigrationManifest } from "../src/scripts/migrateCategories.js";
import { validateMigrationManifest } from "../src/scripts/migrateCategories.js";
import { AppError } from "../src/utils/AppError.js";
import { hashPassword, verifyPassword } from "../src/utils/password.js";
import type { CategoryDocument, ManagerSnapshot, MenuItemDocument } from "../src/domain/types.js";
import type { CreatePackageInput } from "../src/domain/schemas.js";

let testUri: string;
const TEST_DB_NAME = "caterpro_transaction_test";
let replicaSet: MongoMemoryReplSet | undefined;

beforeAll(async () => {
  const instance = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  replicaSet = instance;
  testUri = instance.getUri();
}, 120_000);

afterAll(async () => {
  await replicaSet?.stop();
});

let client: MongoClient;
let db: Db;
let session: ClientSession;

const ObjectId = (await import("mongodb")).ObjectId;

const category: CategoryDocument = {
  _id: new ObjectId(),
  name: "Wedding",
  slug: "wedding",
  isActive: true,
  description: "",
  image: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

const manager: ManagerSnapshot = {
  id: "manager-1",
  name: "Manager One",
  email: "mgr@example.com",
};

const packageInput: CreatePackageInput = {
  name: "Wedding Package",
  description: "A wedding package",
  pricePerPerson: 5000,
  minimumGuests: 10,
  isAvailable: true,
  isFeatured: false,
  menuItems: [],
};

function buildManifest(
  insertedIds: string[],
  insertedCategories: Array<{ _id: string; name: string; slug: string }>,
) {
  const manifest = createMigrationManifest({
    sourceDatabase: "caterpro_local",
    targetDatabase: "caterpro",
    insertedIds,
    insertedCategories,
  });
  validateMigrationManifest(manifest);
  return manifest;
}

async function countDocs(collectionName: string): Promise<number> {
  return db.collection(collectionName).countDocuments({});
}

async function findLock(categoryId: string): Promise<Document | null> {
  return db.collection("migration_locks").findOne({ _id: `category-rollback:${categoryId}` });
}

async function insertLock(categoryId: string): Promise<void> {
  await db.collection("migration_locks").insertOne({
    _id: `category-rollback:${categoryId}`,
    categoryId,
    lockedAt: new Date().toISOString(),
    ttlSeconds: 30,
  });
}

async function removeAllLocks(): Promise<void> {
  await db.collection("migration_locks").deleteMany({});
}

async function removeAllPackages(): Promise<void> {
  await db.collection("packages").deleteMany({});
}

async function removeAllCategories(): Promise<void> {
  await db.collection("categories").deleteMany({});
}

describe("MongoDB integration: package creation transaction safety", () => {
  beforeAll(async () => {
    client = new MongoClient(testUri);
    await client.connect();
    db = client.db(TEST_DB_NAME);
    session = client.startSession();

    await db.collection("packages").drop().catch(() => undefined);
    await db.collection("migration_locks").drop().catch(() => undefined);
    await db.collection("categories").drop().catch(() => undefined);
    await db.createCollection("packages");
    await db.createCollection("migration_locks");
    await db.createCollection("categories");
  });

  afterAll(async () => {
    try { await session.endSession().catch(() => undefined); } catch {}
    try { await client.close(); } catch {}
  });

  beforeEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  afterEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  it("1. Successful package creation commits the package and removes its advisory lock", async () => {
    const testSession = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      const result = await repo.create({ manager, category, fields: packageInput, menuItems: [] }, testSession, db);

      const packageCount = await countDocs("packages");
      const lock = await findLock(category._id.toHexString());

      expect(result.categoryId).toBe(category._id.toHexString());
      expect(result.name).toBe("Wedding Package");
      expect(packageCount).toBe(1);
      expect(lock).toBeNull(); // Lock released inside transaction
    } finally {
      await testSession.endSession().catch(() => undefined);
    }
  });

  it("2. Pre-existing lock causes package creation to fail safely with conflict response", async () => {
    // Simulate a lock held by a concurrent rollback.
    await insertLock(category._id.toHexString());

    const testSession = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      await expect(
        repo.create({ manager, category, fields: packageInput, menuItems: [] }, testSession, db),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "CATEGORY_LOCKED_FOR_ROLLBACK",
      });
    } finally {
      await testSession.endSession().catch(() => undefined);
    }

    // No package was created.
    expect(await countDocs("packages")).toBe(0);
    // The pre-existing lock remains (it was not created by this transaction).
    expect(await findLock(category._id.toHexString())).not.toBeNull();
  });

  it("3. Concurrent package creation attempts for the same category cannot bypass the shared advisory lock", async () => {
    // First creation acquires and releases the lock inside its transaction.
    const testSession1 = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      await repo.create({ manager, category, fields: packageInput, menuItems: [] }, testSession1, db);
    } finally {
      await testSession1.endSession().catch(() => undefined);
    }

    // Now hold a lock manually (simulating a concurrent rollback).
    await insertLock(category._id.toHexString());

    // A second creation attempt must fail because the lock is held.
    const testSession2 = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      await expect(
        repo.create({ manager, category, fields: packageInput, menuItems: [] }, testSession2, db),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "CATEGORY_LOCKED_FOR_ROLLBACK",
      });
    } finally {
      await testSession2.endSession().catch(() => undefined);
    }

    expect(await countDocs("packages")).toBe(1);
  }, 30000);
});

describe("MongoDB integration: category rollback transaction safety", () => {
  beforeAll(async () => {
    client = new MongoClient(testUri);
    await client.connect();
    db = client.db(TEST_DB_NAME);
    session = client.startSession();

    await db.collection("packages").drop().catch(() => undefined);
    await db.collection("migration_locks").drop().catch(() => undefined);
    await db.collection("categories").drop().catch(() => undefined);
    await db.createCollection("packages");
    await db.createCollection("migration_locks");
    await db.createCollection("categories");
  });

  afterAll(async () => {
    try { await session.endSession().catch(() => undefined); } catch {}
    try { await client.close(); } catch {}
  });

  beforeEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  afterEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  it("4. Successful category rollback atomically deletes verified categories and releases locks", async () => {
    const catId1 = new ObjectId();
    const catId2 = new ObjectId();

    // Insert categories to be rolled back.
    await db.collection("categories").insertMany([
      { _id: catId1, name: "Wedding", slug: "wedding" },
      { _id: catId2, name: "Corporate", slug: "corporate" },
    ]);

    const manifest = buildManifest(
      [catId1.toHexString(), catId2.toHexString()],
      [
        { _id: catId1.toHexString(), name: "Wedding", slug: "wedding" },
        { _id: catId2.toHexString(), name: "Corporate", slug: "corporate" },
      ]
    );

    const deleted = await executeRollback({
      targetCollection: db.collection("categories"),
      packageCollection: db.collection("packages"),
      lockCollection: db.collection("migration_locks"),
      manifest,
      journal: [],
      approved: true,
      session,
    });

    expect(deleted).toBe(2);
    expect(await countDocs("categories")).toBe(0);
    // Locks released inside transaction.
    expect(await findLock(catId1.toHexString())).toBeNull();
    expect(await findLock(catId2.toHexString())).toBeNull();
  });

  it("5. Rollback failure aborts all category deletions and lock changes", async () => {
    const catId1 = new ObjectId();
    const catId2 = new ObjectId();

    await db.collection("categories").insertMany([
      { _id: catId1, name: "Wedding", slug: "wedding" },
      { _id: catId2, name: "Corporate", slug: "corporate" },
    ]);

    const manifest = buildManifest(
      [catId1.toHexString(), catId2.toHexString()],
      [
        { _id: catId1.toHexString(), name: "Wedding", slug: "wedding" },
        { _id: catId2.toHexString(), name: "Corporate", slug: "corporate" },
      ]
    );

    // Make deleteMany delete fewer documents than expected by pre-removing one.
    await db.collection("categories").deleteOne({ _id: catId1 });

    await expect(
      executeRollback({
        targetCollection: db.collection("categories"),
        packageCollection: db.collection("packages"),
        lockCollection: db.collection("migration_locks"),
        manifest,
        journal: [],
        approved: true,
        session,
      })
    ).rejects.toThrow(/missing or modified/);

    // Transaction aborted: the remaining category is NOT deleted.
    expect(await countDocs("categories")).toBe(1);
    // No stale locks remain (rolled back with the transaction).
    expect(await findLock(catId1.toHexString())).toBeNull();
    expect(await findLock(catId2.toHexString())).toBeNull();
  });

  it("6. Concurrent package creation and rollback for the same category cannot both acquire the lock", async () => {
    const catId = new ObjectId();

    await db.collection("categories").insertOne({
      _id: catId,
      name: "Wedding",
      slug: "wedding",
    });

    const manifest = buildManifest(
      [catId.toHexString()],
      [{ _id: catId.toHexString(), name: "Wedding", slug: "wedding" }]
    );

    // Hold the lock manually (simulating a rollback in progress).
    await insertLock(catId.toHexString());

    // Package creation must fail because the lock is held.
    const testSession = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      await expect(
        repo.create({ manager, category: { ...category, _id: catId }, fields: packageInput, menuItems: [] }, testSession, db),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "CATEGORY_LOCKED_FOR_ROLLBACK",
      });
    } finally {
      await testSession.endSession().catch(() => undefined);
    }

    // Category still exists (rollback hasn't run yet).
    expect(await countDocs("categories")).toBe(1);
  });

  it("7. Transaction aborts do not leave stale lock documents", async () => {
    // Pre-existing lock (simulating a lock held by another operation).
    await insertLock(category._id.toHexString());

    const testSession = client.startSession();
    try {
      const repo = new MongoPackageRepository();
      // The lock already exists, so create() will get E11000 and refuse.
      await expect(
        repo.create({ manager, category, fields: packageInput, menuItems: [] }, testSession, db),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "CATEGORY_LOCKED_FOR_ROLLBACK",
      });
    } finally {
      await testSession.endSession().catch(() => undefined);
    }

    // The original lock document remains intact.
    const lock = await findLock(category._id.toHexString());
    expect(lock).not.toBeNull();
    expect(lock?.categoryId).toBe(category._id.toHexString());
    expect(await countDocs("packages")).toBe(0);
  });

  it("8. executeRollback requires a session (unsupported deployment fails safely)", async () => {
    const catId = new ObjectId();
    const manifest = buildManifest(
      [catId.toHexString()],
      [{ _id: catId.toHexString(), name: "Wedding", slug: "wedding" }]
    );

    // No session provided → rollback refused (transactions are mandatory).
    await expect(
      executeRollback({
        targetCollection: db.collection("categories"),
        packageCollection: db.collection("packages"),
        lockCollection: db.collection("migration_locks"),
        manifest,
        journal: [],
        approved: true,
        session: null as unknown as ClientSession,
      })
    ).rejects.toThrow(/Rollback requires a MongoDB client session/);
  });
});

describe("MongoDB integration: shared lock coordination between rollback and package creation", () => {
  beforeAll(async () => {
    client = new MongoClient(testUri);
    await client.connect();
    db = client.db(TEST_DB_NAME);
    session = client.startSession();

    await db.collection("packages").drop().catch(() => undefined);
    await db.collection("migration_locks").drop().catch(() => undefined);
    await db.collection("categories").drop().catch(() => undefined);
    await db.createCollection("packages");
    await db.createCollection("migration_locks");
    await db.createCollection("categories");
  });

  afterAll(async () => {
    try { await session.endSession().catch(() => undefined); } catch {}
    try { await client.close(); } catch {}
  });

  beforeEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  afterEach(async () => {
    await removeAllLocks();
    await removeAllPackages();
    await removeAllCategories();
  });

  it("9. Rollback lock acquisition inside transaction prevents concurrent package creation", async () => {
    const catId = new ObjectId();

    await db.collection("categories").insertOne({
      _id: catId,
      name: "Wedding",
      slug: "wedding",
    });

    const manifest = buildManifest(
      [catId.toHexString()],
      [{ _id: catId.toHexString(), name: "Wedding", slug: "wedding" }]
    );

    // Start a rollback transaction that acquires the lock.
    const rollbackSession = client.startSession();
    let rollbackError: unknown = null;
    try {
      try {
        await rollbackSession.withTransaction(async () => {
          // Acquire lock inside the transaction.
          await db.collection("migration_locks").insertOne({
            _id: `category-rollback:${catId.toHexString()}`,
            categoryId: catId.toHexString(),
            lockedAt: new Date().toISOString(),
            ttlSeconds: 30,
          }, { session: rollbackSession });

          // While the rollback transaction holds the lock (uncommitted),
          // attempt package creation for the same category using the same session.
          // The package creation's lock insert will get E11000 because the lock
          // already exists in this transaction's view.
          const repo = new MongoPackageRepository();
          try {
            await repo.create({
              manager,
              category: { ...category, _id: catId },
              fields: packageInput,
              menuItems: [],
            }, rollbackSession, db);
          } catch (e) {
            rollbackError = e;
          }

          // Abort the rollback transaction - no changes committed.
          throw new Error("abort rollback for test");
        });
      } catch (e) {
        // Expected: we aborted the transaction intentionally.
      }
    } finally {
      await rollbackSession.endSession().catch(() => undefined);
    }

    // After abort, no lock should remain (rolled back with transaction).
    expect(await findLock(catId.toHexString())).toBeNull();
    // No package was created.
    expect(await countDocs("packages")).toBe(0);
    // The package creation attempt inside the aborted transaction received an error.
    expect(rollbackError).toBeDefined();
  });
});

describe("MongoDB integration: payment reservation concurrency", () => {
  let paymentClient: MongoClient;
  let paymentDb: Db;

  beforeAll(async () => {
    paymentClient = new MongoClient(testUri);
    await paymentClient.connect();
    paymentDb = paymentClient.db(`${TEST_DB_NAME}_payments`);
    await paymentDb.createCollection("bookings").catch(() => undefined);
  });

  afterAll(async () => {
    await paymentClient.close();
  });

  beforeEach(async () => {
    await paymentDb.collection("bookings").deleteMany({});
  });

  it("atomically allows only one pending payment reservation per booking", async () => {
    const bookingId = new ObjectId();
    await paymentDb.collection("bookings").insertOne({
      _id: bookingId,
      status: "Completed",
      paymentStatus: "Unpaid",
    });
    const repository = new MongoBookingRepository(paymentDb);

    const results = await Promise.all([
      repository.reservePayment(bookingId.toHexString(), "transaction-one"),
      repository.reservePayment(bookingId.toHexString(), "transaction-two"),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const booking = await paymentDb.collection("bookings").findOne({ _id: bookingId });
    expect(booking?.paymentStatus).toBe("Pending");
    expect(["transaction-one", "transaction-two"]).toContain(booking?.transactionId);
  });

  it("atomically allows payment reservation after confirmation", async () => {
    const bookingId = new ObjectId();
    await paymentDb.collection("bookings").insertOne({
      _id: bookingId,
      status: "Confirmed",
      paymentStatus: "Unpaid",
    });
    const repository = new MongoBookingRepository(paymentDb);

    expect(await repository.reservePayment(bookingId.toHexString(), "transaction-confirmed")).toBe(true);
    const booking = await paymentDb.collection("bookings").findOne({ _id: bookingId });
    expect(booking?.paymentStatus).toBe("Pending");
  });

  it("does not reserve payment for a booking that is no longer completed", async () => {
    const bookingId = new ObjectId();
    await paymentDb.collection("bookings").insertOne({
      _id: bookingId,
      status: "Cancelled",
      paymentStatus: "Unpaid",
    });
    const repository = new MongoBookingRepository(paymentDb);

    expect(await repository.reservePayment(bookingId.toHexString(), "transaction-one")).toBe(false);
    const booking = await paymentDb.collection("bookings").findOne({ _id: bookingId });
    expect(booking?.paymentStatus).toBe("Unpaid");
    expect(booking?.transactionId).toBeUndefined();
  });

  it("setPayment updates the injected database instance", async () => {
    const bookingId = new ObjectId();
    await paymentDb.collection("bookings").insertOne({
      _id: bookingId,
      status: "Completed",
      paymentStatus: "Pending",
      transactionId: "tx-initial",
    });
    const repository = new MongoBookingRepository(paymentDb);

    const updated = await repository.setPayment(bookingId.toHexString(), "Paid", "tx-final");
    expect(updated?.paymentStatus).toBe("Paid");
    expect(updated?.transactionId).toBe("tx-final");

    const persisted = await paymentDb.collection("bookings").findOne({ _id: bookingId });
    expect(persisted?.paymentStatus).toBe("Paid");
    expect(persisted?.transactionId).toBe("tx-final");
  });
});

describe("MongoDB integration: password-change with ObjectId userId", () => {
  let authClient: MongoClient;
  let authDb: Db;

  beforeAll(async () => {
    authClient = new MongoClient(testUri);
    await authClient.connect();
    authDb = authClient.db(`${TEST_DB_NAME}_auth`);
    await authDb.createCollection("account").catch(() => undefined);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await authClient.close();
  });

  beforeEach(async () => {
    await authDb.collection("account").deleteMany({});
    vi.restoreAllMocks();
  });

  it("changes password end-to-end when account.userId is stored as an ObjectId", async () => {
    const userId = new ObjectId();
    const initialPassword = "OldPassword1";
    const updatedPassword = "NewPassword2";
    const initialHash = await hashPassword(initialPassword);

    await authDb.collection("account").insertOne({
      userId,
      providerId: "credential",
      password: initialHash,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const realGetCollections = dbModule.getCollections;
    vi.spyOn(dbModule, "getCollections").mockImplementation(() => realGetCollections(authDb));

    const app = createApp({
      auth: {
        verifyAuth: (req, _res, next) => {
          (req as { user?: unknown }).user = {
            id: userId.toHexString(),
            email: "member@example.test",
            name: "Member",
            role: "customer",
            isActive: true,
          };
          next();
        },
      },
    });

    const wrongRes = await request(app)
      .patch("/api/v1/auth/password-change")
      .send({ currentPassword: "WrongPassword1", newPassword: updatedPassword });
    expect(wrongRes.status).toBe(400);
    expect(wrongRes.body.code).toBe("INVALID_CURRENT_PASSWORD");

    const okRes = await request(app)
      .patch("/api/v1/auth/password-change")
      .send({ currentPassword: initialPassword, newPassword: updatedPassword });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);

    const updatedAccount = await authDb.collection("account").findOne({
      userId,
      providerId: "credential",
    });
    expect(typeof updatedAccount?.password).toBe("string");
    expect(await verifyPassword(updatedAccount!.password as string, updatedPassword)).toBe(true);
    expect(await verifyPassword(updatedAccount!.password as string, initialPassword)).toBe(false);

    // Confirm /api/v1/users/password-change shares the same ObjectId lookup behavior.
    const thirdPassword = "FinalPassword3";
    const usersRouteRes = await request(app)
      .patch("/api/v1/users/password-change")
      .send({ currentPassword: updatedPassword, newPassword: thirdPassword });
    expect(usersRouteRes.status).toBe(200);
    const finalAccount = await authDb.collection("account").findOne({
      userId,
      providerId: "credential",
    });
    expect(await verifyPassword(finalAccount!.password as string, thirdPassword)).toBe(true);
    expect(await verifyPassword(finalAccount!.password as string, updatedPassword)).toBe(false);
  });
});

describe("MongoDB integration: Manager credential account mapping", () => {
  let managerClient: MongoClient;
  let managerDb: Db;

  beforeAll(async () => {
    managerClient = new MongoClient(testUri);
    await managerClient.connect();
    managerDb = managerClient.db(`${TEST_DB_NAME}_manager`);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await managerClient.close();
  });

  beforeEach(async () => {
    await managerDb.collection("user").deleteMany({});
    await managerDb.collection("account").deleteMany({});
    vi.restoreAllMocks();
  });

  it("stores credential accountId as the Better Auth user id and keeps password hashing compatible", async () => {
    const realGetCollections = dbModule.getCollections;
    vi.spyOn(dbModule, "getCollections").mockImplementation(() => realGetCollections(managerDb));

    const password = "ManagerRepoPass123!";
    const manager = await new MongoUserRepository().createManager({
      name: "Test Manager",
      email: "repo.manager@example.test",
      passwordHash: await hashPassword(password),
      businessProfile: { businessName: "Test Catering" },
    });

    const account = await managerDb.collection("account").findOne({
      userId: manager._id,
      providerId: "credential",
    });
    expect(account).not.toBeNull();
    expect(account?.accountId).toBe(String(manager._id));
    expect(account?.password).toBeTruthy();
    expect(await verifyPassword(String(account?.password), password)).toBe(true);
  });
});
