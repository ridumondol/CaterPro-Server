import { readFile } from "node:fs/promises";
import { ObjectId, type Db, type Document } from "mongodb";
import { describe, expect, it } from "vitest";
import {
  isProductionRiskTarget,
  managerSeedEnvSchema,
  runManagerSeed,
  seedManagerAccount,
  validateManagerSeedEnv,
} from "../src/scripts/seedManager.js";
import { verifyPassword } from "../src/utils/password.js";

interface FakeCollection {
  collectionName: string;
  docs: Document[];
  insertError?: Error;
  find(filter?: Document): {
    limit(count: number): { toArray(): Promise<Document[]> };
  };
  insertOne(doc: Document): Promise<{ insertedId: unknown }>;
  deleteOne(filter: Document): Promise<{ deletedCount: number }>;
  updateOne(filter: Document, update: Document): Promise<{ modifiedCount: number }>;
}

function normalized(value: unknown): unknown {
  return value instanceof ObjectId ? value.toHexString() : value;
}

function matches(doc: Document, filter: Document): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "$or") {
      if (!(expected as Document[]).some((clause) => matches(doc, clause))) return false;
      continue;
    }
    if (key === "$and") {
      if (!(expected as Document[]).every((clause) => matches(doc, clause))) return false;
      continue;
    }
    if (normalized(doc[key]) !== normalized(expected)) return false;
  }
  return true;
}

function createFakeCollection(name: string, docs: Document[] = []): FakeCollection {
  const collection: FakeCollection = {
    collectionName: name,
    docs,
    find(filter: Document = {}) {
      const matched = collection.docs.filter((doc) => matches(doc, filter));
      return {
        limit(count: number) {
          return {
            async toArray() {
              return matched.slice(0, count);
            },
          };
        },
      };
    },
    async insertOne(doc: Document) {
      if (collection.insertError) throw collection.insertError;
      collection.docs.push({ ...doc });
      return { insertedId: doc._id };
    },
    async deleteOne(filter: Document) {
      const index = collection.docs.findIndex((doc) => matches(doc, filter));
      if (index === -1) return { deletedCount: 0 };
      collection.docs.splice(index, 1);
      return { deletedCount: 1 };
    },
    async updateOne(filter: Document, update: Document) {
      const doc = collection.docs.find((item) => matches(item, filter));
      if (!doc) return { modifiedCount: 0 };
      const set = (update.$set ?? {}) as Document;
      Object.assign(doc, set);
      return { modifiedCount: 1 };
    },
  };
  return collection;
}

function createFakeDb(seed: {
  users?: Document[];
  accounts?: Document[];
  failAccountInsert?: Error;
} = {}) {
  const collections = new Map<string, FakeCollection>();
  const users = createFakeCollection("user", seed.users ?? []);
  const accounts = createFakeCollection("account", seed.accounts ?? []);
  accounts.insertError = seed.failAccountInsert;
  collections.set("user", users);
  collections.set("account", accounts);
  for (const name of [
    "categories",
    "packages",
    "bookings",
    "transactions",
    "reviews",
    "contactMessages",
  ]) {
    collections.set(name, createFakeCollection(name));
  }

  const db = {
    collection(name: string) {
      const collection = collections.get(name);
      if (!collection) throw new Error(`Unexpected collection ${name}`);
      return collection;
    },
  } as unknown as Db;

  return { db, users, accounts };
}

const TEST_MANAGER_EMAIL = "manager@example.com";
describe("Manager seed runtime", () => {
  it("loads the server-owned seed module without a client dependency or MongoDB connection", async () => {
    expect(typeof runManagerSeed).toBe("function");
    expect(typeof seedManagerAccount).toBe("function");
    expect(managerSeedEnvSchema).toBeDefined();

    const source = await readFile(
      new URL("../src/scripts/seedManager.ts", import.meta.url),
      "utf8"
    );
    expect(source).not.toMatch(/\.\.\/client|client\/src|@\/lib\/auth/);
    expect(source).toMatch(/if \(isMainModule\)/);

    const packageJson = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8")
    ) as { scripts?: Record<string, string> };
    expect(packageJson.scripts?.["seed:manager"]).toBe(
      "tsx src/scripts/seedManager.ts"
    );
  });

  it("validates manager seed environment values and production-risk confirmation", () => {
    const localEnv: NodeJS.ProcessEnv = {
      SEED_MANAGER_EMAIL: "manager@example.com",
      SEED_MANAGER_PASSWORD: "StrongPass123",
      MONGODB_URI: "mongodb://127.0.0.1:27017",
      MONGODB_DB_NAME: "caterpro_local",
    };

    expect(validateManagerSeedEnv(localEnv, ["node", "seedManager.ts"])).toEqual({
      ok: true,
      credentials: {
        name: "CaterPro Manager",
        email: "manager@example.com",
        password: "StrongPass123",
      },
    });

    const withName = validateManagerSeedEnv(
      { ...localEnv, SEED_MANAGER_NAME: "  Ops Manager  " },
      ["node", "seedManager.ts"]
    );
    expect(withName).toMatchObject({
      ok: true,
      credentials: { name: "Ops Manager" },
    });

    expect(
      validateManagerSeedEnv(
        { ...localEnv, SEED_MANAGER_EMAIL: "ops@example.com" },
        ["node", "seedManager.ts"]
      )
    ).toMatchObject({
      ok: true,
      credentials: { email: "ops@example.com" },
    });
    expect(
      validateManagerSeedEnv(
        { ...localEnv, SEED_MANAGER_EMAIL: "not-an-email" },
        ["node", "seedManager.ts"]
      )
    ).toMatchObject({ ok: false, exitCode: 1 });
    expect(
      validateManagerSeedEnv(
        { ...localEnv, SEED_MANAGER_PASSWORD: "short12" },
        ["node", "seedManager.ts"]
      )
    ).toMatchObject({ ok: false, exitCode: 1 });
    expect(
      validateManagerSeedEnv(
        { ...localEnv, SEED_MANAGER_PASSWORD: "a1" + "x".repeat(127) },
        ["node", "seedManager.ts"]
      )
    ).toMatchObject({ ok: false, exitCode: 1 });

    const remoteEnv: NodeJS.ProcessEnv = {
      ...localEnv,
      MONGODB_URI: "mongodb+srv://cluster.example.mongodb.net/caterpro",
    };
    expect(isProductionRiskTarget(localEnv)).toBe(false);
    expect(isProductionRiskTarget(remoteEnv)).toBe(true);
    expect(
      isProductionRiskTarget({
        MONGODB_URI: "mongodb://127.0.0.1:27017",
        MONGODB_DB_NAME: "caterpro",
      })
    ).toBe(true);
    expect(isProductionRiskTarget({})).toBe(true);
    expect(isProductionRiskTarget({ MONGODB_URI: "not a uri" })).toBe(true);

    const refusedRemote = validateManagerSeedEnv(remoteEnv, ["node", "seedManager.ts"]);
    expect(refusedRemote).toMatchObject({ ok: false, exitCode: 1 });
    expect(refusedRemote.ok ? "" : refusedRemote.message).toContain("--confirm-production");
    expect(
      validateManagerSeedEnv(remoteEnv, ["node", "seedManager.ts", "--confirm-production"])
    ).toMatchObject({ ok: true });

    const productionDbEnv: NodeJS.ProcessEnv = {
      ...localEnv,
      MONGODB_DB_NAME: "caterpro",
    };
    expect(
      validateManagerSeedEnv(productionDbEnv, ["node", "seedManager.ts"])
    ).toMatchObject({ ok: false, exitCode: 1 });
    expect(
      validateManagerSeedEnv(productionDbEnv, [
        "node",
        "seedManager.ts",
        "--confirm-production",
      ])
    ).toMatchObject({ ok: true });
  });

  it("creates a password-hashed manager user and credential account when none exists", async () => {
    const { db, users, accounts } = createFakeDb();

    const result = await seedManagerAccount(db, {
      email: TEST_MANAGER_EMAIL,
      name: "CaterPro Manager",
      password: "StrongPass123",
    });

    expect(result.created).toBe(true);
    expect(users.docs).toHaveLength(1);
    expect(accounts.docs).toHaveLength(1);

    const user = users.docs[0];
    const account = accounts.docs[0];
    expect(user._id).toBeInstanceOf(ObjectId);
    expect(result.userId).toBe((user._id as ObjectId).toHexString());
    expect(user).toMatchObject({
      name: "CaterPro Manager",
      email: TEST_MANAGER_EMAIL,
      emailVerified: true,
      role: "manager",
      isActive: true,
    });
    expect(account).toMatchObject({
      accountId: result.userId,
      providerId: "credential",
      userId: user._id,
    });
    expect(account.password).not.toBe("StrongPass123");
    expect(await verifyPassword(String(account.password), "StrongPass123")).toBe(true);
  });

  it("updates an existing manager and password credential account without duplicating the user", async () => {
    const existingId = new ObjectId();
    const { db, users, accounts } = createFakeDb({
      users: [
        {
          _id: existingId,
          name: "Existing Manager",
          email: "manager@example.com",
          emailVerified: false,
          role: "customer",
          isActive: false,
        },
      ],
      accounts: [
        {
          _id: new ObjectId(),
          accountId: "legacy-account-id",
          providerId: "credential",
          userId: existingId.toHexString(),
          password: "old-hash",
        },
      ],
    });

    const result = await seedManagerAccount(db, {
      email: TEST_MANAGER_EMAIL,
      name: "Updated Manager",
      password: "NewStrongPass456",
    });

    expect(result).toEqual({ created: false, userId: existingId.toHexString() });
    expect(users.docs).toHaveLength(1);
    expect(accounts.docs).toHaveLength(1);
    expect(users.docs[0]).toMatchObject({
      _id: existingId,
      role: "manager",
      isActive: true,
      emailVerified: true,
    });
    expect(accounts.docs[0].accountId).toBe(existingId.toHexString());
    expect(accounts.docs[0].password).not.toBe("old-hash");
    expect(
      await verifyPassword(String(accounts.docs[0].password), "NewStrongPass456")
    ).toBe(true);
  });

  it("creates a credential account for an existing manager user that has none", async () => {
    const existingId = new ObjectId();
    const { db, users, accounts } = createFakeDb({
      users: [
        {
          _id: existingId,
          name: "Existing Manager",
          email: "manager@example.com",
          emailVerified: true,
          role: "manager",
          isActive: true,
        },
      ],
    });

    const result = await seedManagerAccount(db, {
      email: TEST_MANAGER_EMAIL,
      name: "Existing Manager",
      password: "NewStrongPass456",
    });

    expect(result).toEqual({ created: false, userId: existingId.toHexString() });
    expect(users.docs).toHaveLength(1);
    expect(accounts.docs).toHaveLength(1);
    expect(accounts.docs[0]).toMatchObject({
      accountId: existingId.toHexString(),
      providerId: "credential",
      userId: existingId,
    });
  });

  it("refuses ambiguous duplicate users or credential accounts", async () => {
    const duplicateUsers = createFakeDb({
      users: [
        { _id: new ObjectId(), email: TEST_MANAGER_EMAIL, role: "manager" },
        { _id: new ObjectId(), email: TEST_MANAGER_EMAIL, role: "customer" },
      ],
    });
    await expect(
      seedManagerAccount(duplicateUsers.db, {
      email: TEST_MANAGER_EMAIL,
        name: "Manager",
        password: "StrongPass123",
      })
    ).rejects.toThrow(/Multiple users share the Manager email/);

    const existingId = new ObjectId();
    const duplicateAccounts = createFakeDb({
      users: [{ _id: existingId, email: TEST_MANAGER_EMAIL, role: "manager" }],
      accounts: [
        { _id: new ObjectId(), userId: existingId, providerId: "credential", password: "a" },
        { _id: new ObjectId(), userId: existingId, providerId: "credential", password: "b" },
      ],
    });
    await expect(
      seedManagerAccount(duplicateAccounts.db, {
      email: TEST_MANAGER_EMAIL,
        name: "Manager",
        password: "StrongPass123",
      })
    ).rejects.toThrow(/multiple credential accounts/);
  });

  it("rolls back a newly inserted user when creating its credential account fails", async () => {
    const { db, users, accounts } = createFakeDb({
      failAccountInsert: new Error("simulated account insert failure"),
    });

    await expect(
      seedManagerAccount(db, { name: "Manager", password: "StrongPass123" })
    ).rejects.toThrow("simulated account insert failure");
    expect(users.docs).toHaveLength(0);
    expect(accounts.docs).toHaveLength(0);
  });
});
