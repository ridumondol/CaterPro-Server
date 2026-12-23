import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ObjectId, type ClientSession, type Collection, type Document } from "mongodb";
import { describe, expect, it } from "vitest";
import {
  FileManifestPersistence,
  FileMigrationJournal,
  buildCategoryDryRunSummary,
  executeRollback,
  insertCategoriesWithManifest,
  planCategoryMigration,
  createMigrationManifest,
  validateMigrationManifest,
  requireDurableManifestConfig,
  reconcilePendingIntents,
  resolvePendingIntent,
  validateCategoryMigrationSourceDatabase,
  validateFiveSourceCategories,
} from "../src/scripts/migrateCategories.js";

const mockCollection = (insertOne: (doc: Document) => Promise<unknown>, docs: Document[] = []) => ({
  insertOne,
  findOne: async (filter: Document) => docs.find((doc) => Object.entries(filter).every(([key, value]) => doc[key] instanceof ObjectId && value instanceof ObjectId ? doc[key].equals(value) : doc[key] === value)) ?? null,
  deleteOne: async (filter: Document) => {
    const index = docs.findIndex((doc) => Object.entries(filter).every(([key, value]) => doc[key] instanceof ObjectId && value instanceof ObjectId ? doc[key].equals(value) : doc[key] === value));
    if (index < 0) return { deletedCount: 0 };
    docs.splice(index, 1); return { deletedCount: 1 };
  },
  deleteMany: async (filter: Document) => {
    const match = (doc: Document, clause: Document) =>
      Object.entries(clause).every(([key, value]) =>
        doc[key] instanceof ObjectId && value instanceof ObjectId ? doc[key].equals(value) : doc[key] === value
      );
    const toDelete = docs.filter((doc) =>
      Array.isArray(filter.$or)
        ? (filter.$or as Document[]).some((clause) => match(doc, clause))
        : match(doc, filter),
    );
    for (const doc of toDelete) {
      const index = docs.indexOf(doc);
      if (index >= 0) docs.splice(index, 1);
    }
    return { deletedCount: toDelete.length, acknowledged: true };
  },
});

const mockSession: ClientSession = {
  supportsTransactions: () => true,
  withTransaction: async (callback: () => Promise<unknown>) => callback(),
  endSession: async () => {},
} as unknown as ClientSession;

const mockLockCollection = (insertOne: (doc: Document) => Promise<unknown>, docs: Document[] = []) => ({
  ...mockCollection(insertOne, docs),
  insertOne,
});

const testJournal = {
  recordIntent: async ({ runId, category, timestamp }: { runId: string; category: { _id: unknown; name: unknown; slug: unknown }; timestamp: string }) => ({ version: 1 as const, runId, operationId: randomUUID(), sourceId: String(category._id), expectedTarget: { _id: String(category._id), name: String(category.name), slug: String(category.slug) }, status: "intent" as const, timestamp, checksum: "mock" }),
  confirm: async () => {},
};

function makeSourceCategories(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    _id: new ObjectId(),
    name: `Category ${index + 1}`,
    slug: `category-${index + 1}`,
  }));
}

describe("category-only migration planning", () => {
  it("preserves source _id values and plans conflict-free inserts", () => {
    const id = new ObjectId();
    const plan = planCategoryMigration(
      [{ _id: id, name: "Wedding", slug: "wedding" }],
      [],
    );

    expect(plan.safe).toBe(true);
    expect(plan.insertCount).toBe(1);
    expect(plan.inserts[0]._id).toBe(id);
  });

  it("blocks duplicate source slugs and names", () => {
    const first = new ObjectId();
    const second = new ObjectId();
    const plan = planCategoryMigration(
      [
        { _id: first, name: "Wedding", slug: "wedding" },
        { _id: second, name: "Wedding", slug: "wedding" },
      ],
      [],
    );

    expect(plan.safe).toBe(false);
    expect(plan.insertCount).toBe(1);
    expect(plan.conflictCount).toBe(1);
  });

  it("blocks target slug and name conflicts", () => {
    const targetId = new ObjectId();
    const sourceId = new ObjectId();
    const plan = planCategoryMigration(
      [{ _id: sourceId, name: "Wedding", slug: "wedding" }],
      [{ _id: targetId, name: "Wedding", slug: "wedding" }],
    );

    expect(plan.safe).toBe(false);
    expect(plan.insertCount).toBe(0);
    expect(plan.conflicts).toHaveLength(1);
  });

  it("treats an exact source and target _id match as already migrated", () => {
    const id = new ObjectId();
    const plan = planCategoryMigration(
      [{ _id: id, name: "Wedding", slug: "wedding" }],
      [{ _id: id, name: "Wedding", slug: "wedding" }],
    );

    expect(plan.safe).toBe(true);
    expect(plan.insertCount).toBe(0);
    expect(plan.alreadyPresentCount).toBe(1);
  });

  it("blocks a same-_id category whose name or slug changed", () => {
    const id = new ObjectId();
    const plan = planCategoryMigration(
      [{ _id: id, name: "Wedding", slug: "wedding" }],
      [{ _id: id, name: "Corporate", slug: "corporate" }],
    );

    expect(plan.safe).toBe(false);
    expect(plan.insertCount).toBe(0);
    expect(plan.conflicts[0].reason).toBe("target-id-field-mismatch");
  });

  it("does not include BetterAuth collection names in any migration operation", () => {
    const plan = planCategoryMigration(
      [{ _id: new ObjectId(), name: "Wedding", slug: "wedding" }],
      [],
    );
    const serialized = JSON.stringify(plan);

    expect(serialized).not.toContain('"user"');
    expect(serialized).not.toContain('"session"');
    expect(serialized).not.toContain('"account"');
    expect(serialized).not.toContain('"jwks"');
  });

  it("builds a read-only dry-run summary without document contents", () => {
    const sources = makeSourceCategories(5);
    const summary = buildCategoryDryRunSummary(
      sources,
      [],
    );

    expect(summary.dryRun).toBe(true);
    expect(summary.sourceCategoryCount).toBe(5);
    expect(summary.targetCategoryCount).toBe(0);
    expect(summary.insertCount).toBe(5);
    expect(summary.selectedCategories).toHaveLength(5);
    expect(summary.plannedInsertIds).toEqual(sources.map((source) => (source._id as ObjectId).toHexString()).sort());
  });

  it.each([0, 4, 6])("rejects a source set with %i categories", (count) => {
    expect(() => validateFiveSourceCategories(makeSourceCategories(count))).toThrow(/exactly five/);
  });

  it("accepts five unique categories and rejects missing or duplicate identity fields", () => {
    expect(validateFiveSourceCategories(makeSourceCategories(5))).toHaveLength(5);
    const duplicate = makeSourceCategories(5);
    duplicate[4].slug = duplicate[3].slug;
    expect(() => validateFiveSourceCategories(duplicate)).toThrow(/duplicate/);
    const missing = makeSourceCategories(5);
    missing[0].name = " ";
    expect(() => validateFiveSourceCategories(missing)).toThrow(/invalid/);
  });

  it("requires the exact source database identity", () => {
    expect(validateCategoryMigrationSourceDatabase("caterpro_local")).toBe("caterpro_local");
    for (const value of [undefined, "", " ", "caterpro", "other_db"]) {
      expect(() => validateCategoryMigrationSourceDatabase(value)).toThrow(/exactly caterpro_local/);
    }
  });

  it("persists a deterministic manifest and reloads it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-migration-"));
    const manifestPath = join(directory, "manifest.json");
    const persistence = new FileManifestPersistence(manifestPath);
    const id = new ObjectId();

    try {
      await insertCategoriesWithManifest({
        collection: mockCollection(async () => ({ acknowledged: true, insertedId: id })) as unknown as Collection<Document>,
        categories: [{ _id: id, name: "Wedding", slug: "wedding" }],
        persistence,
        journal: testJournal,
        sourceDatabase: "caterpro_local",
        targetDatabase: "caterpro",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

      const manifest = await persistence.load();
      expect(manifest.insertedIds).toEqual([id.toHexString()]);
      expect(manifest.status).toBe("success");
      expect(manifest.rollbackCollection).toBe("categories");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists successful IDs and remains partial when a later insert fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-migration-"));
    const manifestPath = join(directory, "manifest.json");
    const persistence = new FileManifestPersistence(manifestPath);
    const firstId = new ObjectId();
    const secondId = new ObjectId();
    let insertCount = 0;

    try {
      await expect(insertCategoriesWithManifest({
        collection: mockCollection(async () => {
            insertCount += 1;
            if (insertCount === 2) throw new Error("simulated insert failure");
            return { acknowledged: true, insertedId: firstId };
          }) as unknown as Collection<Document>,
        categories: [
          { _id: firstId, name: "Wedding", slug: "wedding" },
          { _id: secondId, name: "Corporate", slug: "corporate" },
        ],
        persistence,
        journal: testJournal,
        sourceDatabase: "caterpro_local",
        targetDatabase: "caterpro",
        createdAt: "2026-01-01T00:00:00.000Z",
      })).rejects.toThrow(/simulated insert failure/);

      const manifest = await persistence.load();
      expect(manifest.status).toBe("partial");
      expect(manifest.insertedIds).toEqual([firstId.toHexString()]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rolls back only verified manifest-listed categories", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding", description: "" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const result = await executeRollback({
      targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, manifest,
      packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>,
      lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>,
      session: mockSession,
      approved: true,
    });

    expect(result).toBe(1);
    expect(docs).toHaveLength(0);
  });

  it("prevents overwriting an existing manifest", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-migration-"));
    const path = join(directory, "manifest.json"); const persistence = new FileManifestPersistence(path);
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] });
    try { await persistence.persist(manifest); await expect(persistence.persist(manifest)).rejects.toThrow(/overwrite is prohibited/); expect(await persistence.load()).toEqual(manifest); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("serializes concurrent manifest creation without replacing the winner", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-migration-")); const path = join(directory, "manifest.json");
    const persistence = new FileManifestPersistence(path);
    const a = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [], runId: randomUUID() });
    const b = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [], runId: randomUUID() });
    try { const outcomes = await Promise.allSettled([persistence.persist(a), persistence.persist(b)]); expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1); expect([a.runId, b.runId]).toContain((await persistence.load()).runId); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("preserves prior IDs when a partial run is followed by a successful rerun", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-migration-")); const persistence = new FileManifestPersistence(join(directory, "manifest.json"));
    const a = new ObjectId(); const b = new ObjectId(); const runId = randomUUID();
    try {
      const first = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [a], insertedCategories: [{ _id: a, name: "Aaa", slug: "aaa" }], runId, status: "partial" });
      await persistence.persist(first);
      await persistence.append(createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [b], insertedCategories: [{ _id: b, name: "Bbb", slug: "bbb" }], runId }));
      expect((await persistence.load()).insertedIds).toEqual([a.toHexString(), b.toHexString()].sort());
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("preserves the original insertion error when manifest persistence also fails", async () => {
    const id = new ObjectId(); const original = new Error("original insert issue");
    try {
      await insertCategoriesWithManifest({ collection: mockCollection(async () => ({})) as unknown as Collection<Document>, categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => { throw new Error("disk issue"); }, append: async () => { throw new Error("disk issue"); }, load: async () => { throw new Error("disk issue"); }, loadIfExists: async () => null }, journal: { ...testJournal, confirm: async () => { throw original; } }, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() });
      throw new Error("Expected migration failure");
    } catch (error) {
      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors[0]).toBe(original);
      expect((error as Error).message).toContain("disk issue");
    }
  });

  it("rejects malformed, duplicate, tampered, or mismatched manifests", () => {
    const id = new ObjectId(); const valid = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    expect(() => validateMigrationManifest({ ...valid, insertedIds: ["bad"] })).toThrow();
    expect(() => validateMigrationManifest({ ...valid, insertedIds: [id.toHexString(), id.toHexString()] })).toThrow();
    expect(() => validateMigrationManifest({ ...valid, runId: randomUUID() })).toThrow(/checksum/);
    expect(() => validateMigrationManifest({ ...valid, integrityChecksum: "0".repeat(64) })).toThrow(/checksum/);
    expect(() => validateMigrationManifest({ ...valid, runId: "not-a-run-id" })).toThrow(/schema/);
  });

  it("refuses rollback when a recorded category was modified", async () => {
    const id = new ObjectId(); const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const docs: Document[] = [{ _id: id, name: "Renamed", slug: "wedding" }];
    await expect(executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: mockSession, manifest, approved: true })).rejects.toThrow(/modified/);
    expect(docs).toHaveLength(1);
  });

  it("refuses rollback when a package references a migrated category", async () => {
    const id = new ObjectId();
    const categoryDocs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const packageDocs: Document[] = [{ _id: new ObjectId(), categoryId: id.toHexString() }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    await expect(executeRollback({ targetCollection: mockCollection(async () => ({}), categoryDocs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), packageDocs) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: mockSession, manifest, approved: true })).rejects.toThrow(new RegExp(id.toHexString()));
    expect(categoryDocs).toHaveLength(1);
    expect(packageDocs).toHaveLength(1);
  });

  it("refuses rollback and deletes nothing when any category in a multi-category manifest is modified", async () => {
    const keptId = new ObjectId();
    const modifiedId = new ObjectId();
    const categoryDocs: Document[] = [
      { _id: keptId, name: "Wedding", slug: "wedding" },
      { _id: modifiedId, name: "Renamed", slug: "corporate" },
    ];
    const manifest = createMigrationManifest({
      sourceDatabase: "caterpro_local",
      targetDatabase: "caterpro",
      insertedIds: [keptId, modifiedId],
      insertedCategories: [
        { _id: keptId, name: "Wedding", slug: "wedding" },
        { _id: modifiedId, name: "Corporate", slug: "corporate" },
      ],
    });
    await expect(executeRollback({
      targetCollection: mockCollection(async () => ({}), categoryDocs) as unknown as Collection<Document>,
      packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>,
      lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>,
      session: mockSession,
      manifest,
      approved: true,
    })).rejects.toThrow(/modified/);
    expect(categoryDocs).toHaveLength(2);
  });

  it("refuses rollback and deletes nothing when a package references any migrated category", async () => {
    const keptId = new ObjectId();
    const referencedId = new ObjectId();
    const categoryDocs: Document[] = [
      { _id: keptId, name: "Wedding", slug: "wedding" },
      { _id: referencedId, name: "Corporate", slug: "corporate" },
    ];
    const packageDocs: Document[] = [{ _id: new ObjectId(), categoryId: referencedId.toHexString() }];
    const manifest = createMigrationManifest({
      sourceDatabase: "caterpro_local",
      targetDatabase: "caterpro",
      insertedIds: [keptId, referencedId],
      insertedCategories: [
        { _id: keptId, name: "Wedding", slug: "wedding" },
        { _id: referencedId, name: "Corporate", slug: "corporate" },
      ],
    });
    await expect(executeRollback({
      targetCollection: mockCollection(async () => ({}), categoryDocs) as unknown as Collection<Document>,
      packageCollection: mockCollection(async () => ({}), packageDocs) as unknown as Collection<Document>,
      lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>,
      session: mockSession,
      manifest,
      approved: true,
    })).rejects.toThrow(new RegExp(referencedId.toHexString()));
    expect(categoryDocs).toHaveLength(2);
    expect(packageDocs).toHaveLength(1);
  });

  it("deletes all verified categories in a single rollback when none are modified or referenced", async () => {
    const firstId = new ObjectId();
    const secondId = new ObjectId();
    const categoryDocs: Document[] = [
      { _id: firstId, name: "Wedding", slug: "wedding" },
      { _id: secondId, name: "Corporate", slug: "corporate" },
    ];
    const manifest = createMigrationManifest({
      sourceDatabase: "caterpro_local",
      targetDatabase: "caterpro",
      insertedIds: [firstId, secondId],
      insertedCategories: [
        { _id: firstId, name: "Wedding", slug: "wedding" },
        { _id: secondId, name: "Corporate", slug: "corporate" },
      ],
    });
    const result = await executeRollback({
      targetCollection: mockCollection(async () => ({}), categoryDocs) as unknown as Collection<Document>,
      packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>,
      lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>,
      session: mockSession,
      manifest,
      approved: true,
    });
    expect(result).toBe(2);
    expect(categoryDocs).toHaveLength(0);
  });

  it("requires explicit durable manifest configuration", () => {
    expect(() => requireDurableManifestConfig({})).toThrow(/DURABLE=YES/);
    expect(requireDurableManifestConfig({ CATERPRO_MIGRATION_MANIFEST_PATH: "D:/durable/manifest.json", CATERPRO_MIGRATION_MANIFEST_DURABLE: "YES" })).toContain("manifest.json");
  });

  it("rechecks source and target before insertion", async () => {
    const id = new ObjectId(); const source = [{ _id: id, name: "Changed", slug: "wedding" }];
    await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => ({})) as unknown as Collection<Document>, sourceCollection: mockCollection(async () => ({}), source) as unknown as Collection<Document>, categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => {}, append: async () => {}, load: async () => createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] }), loadIfExists: async () => null }, journal: testJournal, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/Source category changed/);
  });

  it("aborts when a target slug conflict appears immediately before insert", async () => {
    const id = new ObjectId(); const competingId = new ObjectId(); const target = [{ _id: competingId, name: "Other", slug: "wedding" }];
    await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => ({}), target) as unknown as Collection<Document>, categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => {}, append: async () => {}, load: async () => createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] }), loadIfExists: async () => null }, journal: testJournal, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/Target category conflict appeared/);
  });

  it("aborts when a previously observed target changes before insert", async () => {
    const id = new ObjectId(); const otherId = new ObjectId(); const target = [{ _id: otherId, name: "Changed", slug: "corporate" }];
    await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => ({}), target) as unknown as Collection<Document>, expectedTargets: [{ _id: otherId, name: "Corporate", slug: "corporate" }], categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => {}, append: async () => {}, load: async () => createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] }), loadIfExists: async () => null }, journal: testJournal, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/Target category changed after dry-run/);
  });

  it("aborts before insert when durable intent persistence fails", async () => {
    let inserted = false;
    const journal = { ...testJournal, recordIntent: async () => { throw new Error("journal unavailable"); } };
    await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => { inserted = true; return {}; }) as unknown as Collection<Document>, categories: [{ _id: new ObjectId(), name: "Wedding", slug: "wedding" }], persistence: { persist: async () => {}, append: async () => {}, load: async () => createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] }), loadIfExists: async () => null }, journal, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/journal unavailable/);
    expect(inserted).toBe(false);
  });

  it("keeps the intent recoverable when insert succeeds but confirmation persistence fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl"));
    const id = new ObjectId(); let inserted = false;
    try {
      await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => { inserted = true; return {}; }) as unknown as Collection<Document>, categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => {}, append: async () => {}, load: async () => createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] }), loadIfExists: async () => null }, journal: { recordIntent: (input) => journal.recordIntent(input), confirm: async () => { throw new Error("confirmation write failed"); } }, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/confirmation write failed/);
      expect(inserted).toBe(true);
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("retains a confirmed journal ID if the manifest update fails after insertion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl")); const id = new ObjectId();
    try {
      await expect(insertCategoriesWithManifest({ collection: mockCollection(async () => ({})) as unknown as Collection<Document>, categories: [{ _id: id, name: "Wedding", slug: "wedding" }], persistence: { persist: async () => { throw new Error("manifest unavailable"); }, append: async () => { throw new Error("manifest unavailable"); }, load: async () => { throw new Error("manifest unavailable"); }, loadIfExists: async () => null }, journal, sourceDatabase: "caterpro_local", targetDatabase: "caterpro", createdAt: new Date(0).toISOString() })).rejects.toThrow(/manifest unavailable/);
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent", "confirmed"]);
      expect((await journal.loadAll())[1].insertedId).toBe(id.toHexString());
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("reconciles pending intents with read-only target checks and flags conflicts for review", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl"));
    const matchingId = new ObjectId(); const conflictId = new ObjectId(); const absentId = new ObjectId();
    try {
      const records = [];
      for (const [index, id] of [matchingId, conflictId, absentId].entries()) records.push(await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: index === 1 ? "Expected" : `Name${index}`, slug: `slug${index}` }, timestamp: new Date(0).toISOString() }));
      const targets: Document[] = [{ _id: matchingId, name: "Name0", slug: "slug0" }, { _id: conflictId, name: "Changed", slug: "slug1" }];
      const report = await reconcilePendingIntents({ journal: records, targetCollection: mockCollection(async () => ({}), targets) as unknown as Collection<Document> });
      expect(report.map((item) => item.result)).toEqual(["target-matches-intent", "target-conflict", "target-absent"]);
      expect(report.every((item) => item.requiresReview)).toBe(true);
      expect((await journal.loadAll()).filter((record) => record.status === "intent")).toHaveLength(3);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("detects a process interruption after the target insert and before journal confirmation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl"));
    const id = new ObjectId(); const intent = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
    const target = [{ _id: id, name: "Wedding", slug: "wedding" }];
    try {
      const report = await reconcilePendingIntents({ journal: await journal.loadAll(), targetCollection: mockCollection(async () => ({}), target) as unknown as Collection<Document> });
      expect(report).toEqual([{ operationId: intent.operationId, sourceId: id.toHexString(), result: "target-matches-intent", requiresReview: true }]);
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("rejects concurrent intents and duplicate operations for the same source", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl")); const id = new ObjectId();
    try {
      const outcomes = await Promise.allSettled([journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() }), journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() })]);
      expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      await expect(journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() })).rejects.toThrow(/already contains an operation/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("detects journal corruption and checksum mismatch", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const path = join(directory, "ops.jsonl"); const journal = new FileMigrationJournal(path);
    try {
      const record = await journal.recordIntent({ runId: randomUUID(), category: { _id: new ObjectId(), name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
      await expect(journal.loadAll()).resolves.toHaveLength(1);
      await (await import("node:fs/promises")).writeFile(path, `${JSON.stringify({ ...record, checksum: "0".repeat(64) })}\n`);
      await expect(journal.loadAll()).rejects.toThrow(/checksum/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("requires explicit reviewed resolution and preserves the full journal history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl"));
    const manifestPath = join(directory, "manifest.json"); const persistence = new FileManifestPersistence(manifestPath); const id = new ObjectId();
    try {
      const intent = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
      const target = [{ _id: id, name: "Wedding", slug: "wedding" }];
      await resolvePendingIntent({ journal, persistence, targetCollection: mockCollection(async () => ({}), target) as unknown as Collection<Document>, operationId: intent.operationId, resolution: "confirmed" });
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent", "confirmed"]);
      expect((await persistence.load()).insertedIds).toEqual([id.toHexString()]);
      await expect(journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(2).toISOString() })).rejects.toThrow(/already contains an operation/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("refuses explicit confirmation when a target was modified", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl")); const id = new ObjectId();
    try {
      const intent = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
      await expect(resolvePendingIntent({ journal, persistence: new FileManifestPersistence(join(directory, "manifest.json")), targetCollection: mockCollection(async () => ({}), [{ _id: id, name: "Changed", slug: "wedding" }]) as unknown as Collection<Document>, operationId: intent.operationId, resolution: "confirmed" })).rejects.toThrow(/does not match/);
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("allows a new operation only after an absent pending intent is explicitly abandoned", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl")); const id = new ObjectId();
    try {
      const intent = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
      await expect(resolvePendingIntent({ journal, persistence: new FileManifestPersistence(join(directory, "manifest.json")), targetCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, operationId: intent.operationId, resolution: "abandoned" })).resolves.toBeUndefined();
      const retry = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(1).toISOString() });
      expect(retry.operationId).not.toBe(intent.operationId);
      expect((await journal.loadAll()).map((record) => record.status)).toEqual(["intent", "abandoned", "intent"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("includes confirmed journal IDs in rollback when the manifest update was lost", async () => {
    const directory = await mkdtemp(join(tmpdir(), "caterpro-journal-")); const journal = new FileMigrationJournal(join(directory, "ops.jsonl")); const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    try {
      const intent = await journal.recordIntent({ runId: randomUUID(), category: { _id: id, name: "Wedding", slug: "wedding" }, timestamp: new Date(0).toISOString() });
      await journal.confirm(intent, id.toHexString(), new Date(1).toISOString());
      const emptyManifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [] });
      const deleted = await executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: mockSession, manifest: emptyManifest, journal: await journal.loadAll(), approved: true });
      expect(deleted).toBe(1);
      expect(docs).toHaveLength(0);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it("aborts all changes when the transaction fails (atomic rollback)", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const failingSession = {
      ...mockSession,
      withTransaction: async () => { throw new Error("transaction commit failed"); },
    } as unknown as ClientSession;
    await expect(executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: failingSession, manifest, approved: true })).rejects.toThrow(/transaction commit failed/);
    expect(docs).toHaveLength(1);
  });

  it("refuses rollback when a category is already locked by a concurrent operation", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const lockedLockCollection = mockLockCollection(async () => { const err: any = new Error("E11000 duplicate key"); err.code = 11000; throw err; }, []) as unknown as Collection<Document>;
    await expect(executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: lockedLockCollection, session: mockSession, manifest, approved: true })).rejects.toThrow(/locked by a concurrent operation/);
    expect(docs).toHaveLength(1);
  });

  it("refuses rollback and deletes nothing when deleteMany deletes fewer categories than expected", async () => {
    const firstId = new ObjectId();
    const secondId = new ObjectId();
    const docs: Document[] = [
      { _id: firstId, name: "Wedding", slug: "wedding" },
      { _id: secondId, name: "Corporate", slug: "corporate" },
    ];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [firstId, secondId], insertedCategories: [{ _id: firstId, name: "Wedding", slug: "wedding" }, { _id: secondId, name: "Corporate", slug: "corporate" }] });
    const partialDeleteCollection = mockCollection(async () => ({}), docs) as unknown as Collection<Document>;
    const originalDeleteMany = partialDeleteCollection.deleteMany;
    partialDeleteCollection.deleteMany = async () => ({ deletedCount: 1, acknowledged: true });
    await expect(executeRollback({ targetCollection: partialDeleteCollection, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: mockSession, manifest, approved: true })).rejects.toThrow(/changed during rollback/);
    expect(docs).toHaveLength(2);
  });

  it("refuses rollback and propagates the error when the transaction cannot start", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const failingSession = {
      ...mockSession,
      withTransaction: async () => { throw new Error("No transactions provided by deployment"); },
    } as unknown as ClientSession;
    await expect(executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: failingSession, manifest, approved: true })).rejects.toThrow(/No transactions provided/);
    expect(docs).toHaveLength(1);
  });

  it("rolls back only verified categories when all pre-delete checks pass within the transaction", async () => {
    const firstId = new ObjectId();
    const secondId = new ObjectId();
    const docs: Document[] = [
      { _id: firstId, name: "Wedding", slug: "wedding" },
      { _id: secondId, name: "Corporate", slug: "corporate" },
    ];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [firstId, secondId], insertedCategories: [{ _id: firstId, name: "Wedding", slug: "wedding" }, { _id: secondId, name: "Corporate", slug: "corporate" }] });
    const result = await executeRollback({ targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>, packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>, lockCollection: mockLockCollection(async () => ({}), []) as unknown as Collection<Document>, session: mockSession, manifest, approved: true });
    expect(result).toBe(2);
    expect(docs).toHaveLength(0);
  });

  it("releases all advisory locks after a successful rollback (no stale locks)", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const lockDocs: Document[] = [];
    const trackingLockCollection = {
      insertOne: async (doc: Document) => { lockDocs.push(doc); return { acknowledged: true, insertedId: doc._id }; },
      findOne: async () => null,
      deleteOne: async (filter: Document) => {
        const index = lockDocs.findIndex((d) => d._id === filter._id);
        if (index < 0) return { deletedCount: 0 };
        lockDocs.splice(index, 1);
        return { deletedCount: 1 };
      },
      deleteMany: async () => ({ deletedCount: 0, acknowledged: true }),
    } as unknown as Collection<Document>;
    const result = await executeRollback({
      targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>,
      packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>,
      lockCollection: trackingLockCollection,
      session: mockSession,
      manifest,
      approved: true,
    });
    expect(result).toBe(1);
    expect(docs).toHaveLength(0);
    expect(lockDocs).toHaveLength(0);
  });

  it("aborts the transaction when lock release fails inside the transaction", async () => {
    const id = new ObjectId();
    const docs: Document[] = [{ _id: id, name: "Wedding", slug: "wedding" }];
    const manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [id], insertedCategories: [{ _id: id, name: "Wedding", slug: "wedding" }] });
    const failingLockCollection = {
      insertOne: async () => ({ acknowledged: true }),
      findOne: async () => null,
      deleteOne: async () => { throw new Error("lock release failed"); },
      deleteMany: async () => ({ deletedCount: 0, acknowledged: true }),
    } as unknown as Collection<Document>;
    // The mock withTransaction does not simulate transaction rollback, so
    // docs may already be modified by deleteMany before the lock release
    // error propagates. The key assertion is that executeRollback rejects.
    await expect(executeRollback({
      targetCollection: mockCollection(async () => ({}), docs) as unknown as Collection<Document>,
      packageCollection: mockCollection(async () => ({}), []) as unknown as Collection<Document>,
      lockCollection: failingLockCollection,
      session: mockSession,
      manifest,
      approved: true,
    })).rejects.toThrow(/lock release failed/);
  });
});
