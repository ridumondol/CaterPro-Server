import { ObjectId, type ClientSession, type Collection, type Document } from "mongodb";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { MongoPackageRepository } from "../src/repositories/mongo.js";
import { AppError } from "../src/utils/AppError.js";
import type { CategoryDocument, ManagerSnapshot, MenuItemDocument } from "../src/domain/types.js";
import type { CreatePackageInput } from "../src/domain/schemas.js";

const mockGetDb = vi.hoisted(() => vi.fn());
const mockStartSession = vi.hoisted(() => vi.fn());
const mockGetCollections = vi.hoisted(() => vi.fn());

vi.mock("../src/config/db.js", () => ({
  getDb: mockGetDb,
  startSession: mockStartSession,
  getCollections: mockGetCollections,
}));

const mockSession: ClientSession = {
  supportsTransactions: () => true,
  withTransaction: async (callback: () => Promise<unknown>) => callback(),
  endSession: async () => {},
} as unknown as ClientSession;

const mockCollection = (insertOne: (doc: Document) => Promise<unknown>, docs: Document[] = []) => ({
  insertOne,
  findOne: async (filter: Document) => docs.find((doc) => Object.entries(filter).every(([key, value]) => doc[key] instanceof ObjectId && value instanceof ObjectId ? doc[key].equals(value) : doc[key] === value)) ?? null,
  deleteOne: async (filter: Document) => {
    const index = docs.findIndex((doc) => Object.entries(filter).every(([key, value]) => doc[key] instanceof ObjectId && value instanceof ObjectId ? doc[key].equals(value) : doc[key] === value));
    if (index < 0) return { deletedCount: 0 };
    docs.splice(index, 1); return { deletedCount: 1 };
  },
});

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

describe("MongoPackageRepository.create transaction safety", () => {
  let packagesDocs: Document[];
  let locksDocs: Document[];

  beforeEach(() => {
    packagesDocs = [];
    locksDocs = [];

    const packagesColl = mockCollection(
      async (doc: Document) => { packagesDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; },
      packagesDocs,
    );
    const locksColl = mockCollection(
      async (doc: Document) => { locksDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; },
      locksDocs,
    );

    const mockDb = {
      collection: (name: string) => {
        if (name === "packages") return packagesColl;
        if (name === "migration_locks") return locksColl;
        return mockCollection(async () => ({}), []);
      },
    };

    vi.mocked(mockGetDb).mockImplementation(() => mockDb);
    vi.mocked(mockStartSession).mockImplementation(async () => mockSession);
    vi.mocked(mockGetCollections).mockImplementation(() => ({
      packages: packagesColl,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a package inside a transaction, acquires and releases the lock", async () => {
    const repo = new MongoPackageRepository();
    const result = await repo.create({ manager, category, fields: packageInput, menuItems: [] });

    expect(result.categoryId).toBe(category._id.toHexString());
    expect(result.name).toBe("Wedding Package");
    expect(packagesDocs).toHaveLength(1);
    // Lock must be released inside the transaction: no stale lock remains.
    expect(locksDocs).toHaveLength(0);
  });

  it("creates a package directly on standalone deployments that do not support transactions", async () => {
    const standaloneDb = {
      collection: (name: string) => {
        if (name === "packages") return mockCollection(
          async (doc: Document) => { packagesDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; },
          packagesDocs,
        );
        return mockCollection(async () => ({}), []);
      },
      admin: () => ({ command: async () => ({ ok: 1, setName: undefined }) }),
    };
    vi.mocked(mockGetDb).mockImplementation(() => standaloneDb as never);
    vi.mocked(mockStartSession).mockClear();

    const repo = new MongoPackageRepository();
    const result = await repo.create(
      { manager, category, fields: packageInput, menuItems: [] },
      undefined,
      standaloneDb as never,
    );

    expect(result.name).toBe("Wedding Package");
    expect(packagesDocs).toHaveLength(1);
    expect(locksDocs).toHaveLength(0);
    expect(mockStartSession).not.toHaveBeenCalled();
  });

  it("refuses package creation when the category lock is held (E11000 concurrent lock)", async () => {
    // Simulate a lock already held by a concurrent rollback: insertOne throws E11000.
    const heldLocksDocs: Document[] = [];
    const lockedLocksColl = {
      insertOne: async () => { const err: any = new Error("E11000 duplicate key"); err.code = 11000; throw err; },
      findOne: async () => null,
      deleteOne: async () => ({ deletedCount: 1 }),
    };
    const mockDb = {
      collection: (name: string) => {
        if (name === "packages") return mockCollection(async (doc) => { packagesDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; }, packagesDocs);
        if (name === "migration_locks") return lockedLocksColl;
        return mockCollection(async () => ({}), []);
      },
    };
    vi.mocked(mockGetDb).mockImplementation(() => mockDb);

    const repo = new MongoPackageRepository();
    await expect(repo.create({ manager, category, fields: packageInput, menuItems: [] })).rejects.toBeInstanceOf(AppError);
    await expect(repo.create({ manager, category, fields: packageInput, menuItems: [] })).rejects.toMatchObject({
      statusCode: 409,
      code: "CATEGORY_LOCKED_FOR_ROLLBACK",
    });
    // No package was inserted because the lock could not be acquired.
    expect(packagesDocs).toHaveLength(0);
  });

  it("propagates transaction failure and creates no package", async () => {
    const failingSession = {
      ...mockSession,
      withTransaction: async () => { throw new Error("transaction commit failed"); },
    } as unknown as ClientSession;
    const repo = new MongoPackageRepository();
    await expect(repo.create({ manager, category, fields: packageInput, menuItems: [] }, failingSession)).rejects.toThrow(/transaction commit failed/);
    expect(packagesDocs).toHaveLength(0);
    expect(locksDocs).toHaveLength(0);
  });

  it("aborts when lock release fails inside the transaction", async () => {
    const failingLocksColl = {
      insertOne: async () => ({ acknowledged: true, insertedId: new ObjectId() }),
      findOne: async () => null,
      deleteOne: async () => { throw new Error("lock release failed"); },
    };
    const mockDb = {
      collection: (name: string) => {
        if (name === "packages") return mockCollection(async (doc) => { packagesDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; }, packagesDocs);
        if (name === "migration_locks") return failingLocksColl;
        return mockCollection(async () => ({}), []);
      },
    };
    vi.mocked(mockGetDb).mockImplementation(() => mockDb);

    const repo = new MongoPackageRepository();
    await expect(repo.create({ manager, category, fields: packageInput, menuItems: [] })).rejects.toThrow(/lock release failed/);
  });

  it("uses caller-supplied session without ending it", async () => {
    let sessionEnded = false;
    const callerSession = {
      ...mockSession,
      endSession: async () => { sessionEnded = true; },
    } as unknown as ClientSession;
    const repo = new MongoPackageRepository();
    await repo.create({ manager, category, fields: packageInput, menuItems: [] }, callerSession);
    expect(sessionEnded).toBe(false);
    expect(packagesDocs).toHaveLength(1);
    expect(locksDocs).toHaveLength(0);
  });
});
