import { mkdir, readFile, open, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  ClientSession,
  ObjectId,
  type Collection,
  type Document,
} from "mongodb";
import { closeDatabase, connectDatabase, getDb } from "../config/db.js";

export interface CategoryMigrationCandidate {
  _id: unknown;
  name: unknown;
  slug: unknown;
  [key: string]: unknown;
}

export interface CategoryMigrationPlan {
  insertCount: number;
  conflictCount: number;
  duplicateSourceCount: number;
  alreadyPresentCount: number;
  unsafeCount: number;
  safe: boolean;
  inserts: CategoryMigrationCandidate[];
  conflicts: Array<{ sourceId: string; reason: string }>;
}

export interface MigrationManifest {
  version: 1;
  migration: "category-only";
  sourceDatabase: "caterpro_local";
  targetDatabase: "caterpro";
  runId: string;
  createdAt: string;
  insertedIds: string[];
  insertedCategories: Array<{
    _id: string;
    name: string;
    slug: string;
  }>;
  rollbackCollection: "categories";
  status: "success" | "partial";
  integrityChecksum: string;
}

export interface ManifestPersistence {
  persist(manifest: MigrationManifest): Promise<void>;
  append(manifest: MigrationManifest): Promise<void>;
  load(): Promise<MigrationManifest>;
  loadIfExists(): Promise<MigrationManifest | null>;
}

export interface MigrationJournalRecord {
  version: 1;
  runId: string;
  operationId: string;
  sourceId: string;
  expectedTarget: { _id: string; name: string; slug: string };
  status: "intent" | "confirmed" | "abandoned";
  insertedId?: string;
  timestamp: string;
  checksum: string;
}

export interface MigrationJournal {
  recordIntent(input: { runId: string; category: CategoryMigrationCandidate; timestamp: string }): Promise<MigrationJournalRecord>;
  confirm(intent: MigrationJournalRecord, insertedId: string, timestamp: string): Promise<void>;
  abandon(intent: MigrationJournalRecord, timestamp: string): Promise<void>;
  loadAll(): Promise<MigrationJournalRecord[]>;
}

function journalChecksum(record: Omit<MigrationJournalRecord, "checksum">): string {
  return createHash("sha256").update(JSON.stringify(record)).digest("hex");
}

export function validateJournalRecord(record: MigrationJournalRecord): void {
  if (!record || record.version !== 1 || !/^[0-9a-f-]{36}$/i.test(record.runId) ||
      !/^[0-9a-f-]{36}$/i.test(record.operationId) || !/^[0-9a-f]{24}$/.test(record.sourceId) ||
      !record.expectedTarget || record.expectedTarget._id !== record.sourceId ||
      typeof record.expectedTarget.name !== "string" || !record.expectedTarget.name ||
      typeof record.expectedTarget.slug !== "string" || !record.expectedTarget.slug ||
      !["intent", "confirmed", "abandoned"].includes(record.status) ||
      (record.status === "confirmed" && record.insertedId !== record.sourceId) ||
      (record.status !== "confirmed" && record.insertedId !== undefined) ||
      typeof record.timestamp !== "string" || Number.isNaN(Date.parse(record.timestamp))) {
    throw new Error("Invalid migration journal record schema.");
  }
  const { checksum, ...payload } = record;
  if (typeof checksum !== "string" || checksum !== journalChecksum(payload)) throw new Error("Migration journal checksum is invalid.");
}

export function validateJournalHistory(records: readonly MigrationJournalRecord[]): void {
  const intents = new Map<string, MigrationJournalRecord>();
  const sourceIds = new Set<string>();
  const terminal = new Set<string>();
  const abandoned = new Set<string>();
  const terminalOperations = new Set<string>();
  for (const record of records) {
    validateJournalRecord(record);
    if (record.status === "intent") {
      if (intents.has(record.operationId) || terminalOperations.has(record.operationId) ||
          (sourceIds.has(record.sourceId) && !abandoned.has(record.sourceId))) throw new Error("Migration journal contains duplicate operations.");
      intents.set(record.operationId, record); sourceIds.add(record.sourceId); terminal.delete(record.sourceId); abandoned.delete(record.sourceId);
    } else {
      const intent = intents.get(record.operationId);
      if (!intent || terminalOperations.has(record.operationId) || intent.runId !== record.runId || intent.sourceId !== record.sourceId ||
          JSON.stringify(intent.expectedTarget) !== JSON.stringify(record.expectedTarget)) throw new Error("Migration journal contains an inconsistent confirmation.");
      terminal.add(record.sourceId); terminalOperations.add(record.operationId);
      if (record.status === "abandoned") abandoned.add(record.sourceId);
    }
  }
}

function stableId(value: unknown): string {
  if (value instanceof ObjectId) return value.toHexString();
  if (typeof value === "string" || typeof value === "number") return String(value);
  return "";
}

function normalized(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function validateCategoryMigrationSourceDatabase(value: unknown): "caterpro_local" {
  if (typeof value !== "string" || value.trim() !== "caterpro_local") {
    throw new Error("CATERPRO_SOURCE_DB_NAME must be exactly caterpro_local for this migration.");
  }
  return "caterpro_local";
}

export function validateFiveSourceCategories(categories: readonly CategoryMigrationCandidate[]): CategoryMigrationCandidate[] {
  if (categories.length !== 5) throw new Error(`Category migration requires exactly five source categories; found ${categories.length}.`);
  const ids = new Set<string>();
  const names = new Set<string>();
  const slugs = new Set<string>();
  for (const category of categories) {
    const id = stableId(category._id);
    const name = typeof category.name === "string" ? category.name.trim() : "";
    const slug = typeof category.slug === "string" ? category.slug.trim() : "";
    if (!/^[0-9a-f]{24}$/.test(id) || name.length < 2 || name.length > 80 ||
        !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 80) {
      throw new Error("Source category set contains a missing or invalid _id, name, or slug.");
    }
    const normalizedName = normalized(name);
    const normalizedSlug = normalized(slug);
    if (ids.has(id) || names.has(normalizedName) || slugs.has(normalizedSlug)) {
      throw new Error("Source category set contains duplicate _id, name, or slug values.");
    }
    ids.add(id); names.add(normalizedName); slugs.add(normalizedSlug);
  }
  return [...categories];
}

export function planCategoryMigration(
  sourceCategories: readonly CategoryMigrationCandidate[],
  targetCategories: readonly CategoryMigrationCandidate[],
): CategoryMigrationPlan {
  const sourceSeenIds = new Set<string>();
  const sourceSlugs = new Map<string, string>();
  const sourceNames = new Map<string, string>();
  const targetSlugs = new Map<string, string>();
  const targetNames = new Map<string, string>();
  const targetById = new Map<string, { slug: string; name: string }>();
  const inserts: CategoryMigrationCandidate[] = [];
  const conflicts: Array<{ sourceId: string; reason: string }> = [];
  let duplicateSourceCount = 0;
  let alreadyPresentCount = 0;

  for (const target of targetCategories) {
    const id = stableId(target._id);
    const slug = normalized(target.slug);
    const name = normalized(target.name);
    if (slug) targetSlugs.set(slug, id);
    if (name) targetNames.set(name, id);
    if (id) targetById.set(id, { slug, name });
  }

  for (const source of sourceCategories) {
    const sourceId = stableId(source._id);
    const slug = normalized(source.slug);
    const name = normalized(source.name);

    if (!sourceId) {
      conflicts.push({ sourceId: "", reason: "missing-source-id" });
      continue;
    }

    if (!slug || !name) {
      conflicts.push({ sourceId: sourceId, reason: "missing-slug-or-name" });
      continue;
    }

    if (sourceSeenIds.has(sourceId)) {
      duplicateSourceCount += 1;
      conflicts.push({ sourceId: sourceId, reason: "duplicate-source-id" });
      continue;
    }
    sourceSeenIds.add(sourceId);

    if (sourceSlugs.has(slug)) {
      duplicateSourceCount += 1;
      conflicts.push({ sourceId: sourceId, reason: "duplicate-source-slug" });
      continue;
    }
    if (sourceNames.has(name)) {
      duplicateSourceCount += 1;
      conflicts.push({ sourceId: sourceId, reason: "duplicate-source-name" });
      continue;
    }
    sourceSlugs.set(slug, sourceId);
    sourceNames.set(name, sourceId);

    const exactTarget = targetById.get(sourceId);
    if (
      exactTarget &&
      exactTarget.slug === slug &&
      exactTarget.name === name
    ) {
      alreadyPresentCount += 1;
      continue;
    }
    if (exactTarget) {
      conflicts.push({ sourceId: sourceId, reason: "target-id-field-mismatch" });
      continue;
    }

    const targetSlugId = targetSlugs.get(slug);
    if (targetSlugId) {
      conflicts.push({ sourceId: sourceId, reason: "target-slug-conflict" });
      continue;
    }

    const targetNameId = targetNames.get(name);
    if (targetNameId === sourceId) {
      alreadyPresentCount += 1;
      continue;
    }
    if (targetNameId) {
      conflicts.push({ sourceId: sourceId, reason: "target-name-conflict" });
      continue;
    }

    inserts.push(source);
  }

  const insertCount = inserts.length;
  const conflictCount = conflicts.length;
  return {
    insertCount,
    conflictCount,
    duplicateSourceCount,
    alreadyPresentCount,
    unsafeCount: conflictCount,
    safe: conflictCount === 0,
    inserts,
    conflicts,
  };
}

export function sortManifestIds(ids: readonly (string | ObjectId)[]): string[] {
  return [...new Set(ids.map((id) => stableId(id)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}

function canonicalManifestPayload(manifest: Omit<MigrationManifest, "integrityChecksum">): string {
  return JSON.stringify({
    version: manifest.version,
    migration: manifest.migration,
    sourceDatabase: manifest.sourceDatabase,
    targetDatabase: manifest.targetDatabase,
    runId: manifest.runId,
    createdAt: manifest.createdAt,
    insertedIds: [...manifest.insertedIds],
    insertedCategories: [...manifest.insertedCategories].sort((a, b) =>
      a._id.localeCompare(b._id)
    ),
    rollbackCollection: manifest.rollbackCollection,
    status: manifest.status,
  });
}

export function calculateManifestChecksum(
  manifest: Omit<MigrationManifest, "integrityChecksum">,
): string {
  return createHash("sha256").update(canonicalManifestPayload(manifest)).digest("hex");
}

export function validateMigrationManifest(manifest: MigrationManifest): void {
  if (
    manifest.version !== 1 ||
    manifest.migration !== "category-only" ||
    manifest.sourceDatabase !== "caterpro_local" ||
    manifest.targetDatabase !== "caterpro" ||
    manifest.rollbackCollection !== "categories" ||
    typeof manifest.runId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(manifest.runId) ||
    typeof manifest.createdAt !== "string" ||
    !Array.isArray(manifest.insertedIds) ||
    !Array.isArray(manifest.insertedCategories) ||
    (manifest.status !== "success" && manifest.status !== "partial")
  ) {
    throw new Error("Invalid migration manifest schema.");
  }

  const sortedIds = [...manifest.insertedIds].sort((a, b) => a.localeCompare(b));
  if (
    manifest.insertedIds.length !== new Set(manifest.insertedIds).size ||
    manifest.insertedIds.some((id) => typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) ||
    manifest.insertedIds.join("\0") !== sortedIds.join("\0")
  ) {
    throw new Error("Migration manifest IDs are duplicate or not deterministically ordered.");
  }

  const categoryIds = manifest.insertedCategories.map((category) => category._id);
  if (
    categoryIds.length !== new Set(categoryIds).size ||
    categoryIds.join("\0") !== [...categoryIds].sort((a, b) => a.localeCompare(b)).join("\0") ||
    categoryIds.some((id) => typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) ||
    manifest.insertedCategories.some((category) =>
      typeof category.name !== "string" ||
      !category.name ||
      typeof category.slug !== "string" ||
      !category.slug
    )
  ) {
    throw new Error("Migration manifest category records are invalid or duplicate.");
  }

  if (
    new Set(manifest.insertedIds).size !== manifest.insertedCategories.length ||
    manifest.insertedIds.some((id) =>
      !manifest.insertedCategories.some((category) => category._id === id)
    )
  ) {
    throw new Error("Migration manifest IDs do not match category records.");
  }

  const { integrityChecksum, ...payload } = manifest;
  if (
    typeof integrityChecksum !== "string" ||
    integrityChecksum !== calculateManifestChecksum(payload)
  ) {
    throw new Error("Migration manifest integrity checksum is invalid.");
  }
}

export function buildCategoryDryRunSummary(
  sourceCategories: readonly CategoryMigrationCandidate[],
  targetCategories: readonly CategoryMigrationCandidate[],
) {
  const selectedCategories = validateFiveSourceCategories(sourceCategories);
  const plan = planCategoryMigration(selectedCategories, targetCategories);
  return {
    dryRun: true,
    sourceCategoryCount: sourceCategories.length,
    targetCategoryCount: targetCategories.length,
    insertCount: plan.insertCount,
    plannedInsertIds: sortManifestIds(
      plan.inserts.map((category) => category._id as string | ObjectId),
    ),
    selectedCategories: selectedCategories.map((category) => ({
      id: stableId(category._id),
      name: String(category.name).trim(),
      slug: String(category.slug).trim(),
    })),
    alreadyPresentCount: plan.alreadyPresentCount,
    existingTargetIdCount: targetCategories.length,
    conflictCount: plan.conflictCount,
    safe: plan.safe,
    conflictTypes: [...new Set(plan.conflicts.map((conflict) => conflict.reason))].sort(),
  };
}

export function createMigrationManifest(input: {
  sourceDatabase: "caterpro_local";
  targetDatabase: "caterpro";
  insertedIds: readonly (string | ObjectId)[];
  insertedCategories?: readonly CategoryMigrationCandidate[];
  runId?: string;
  createdAt?: string;
  status?: "success" | "partial";
}): MigrationManifest {
  const insertedIds = sortManifestIds(input.insertedIds);
  const insertedCategories = (input.insertedCategories ?? [])
    .filter((category) => typeof category.name === "string" && typeof category.slug === "string")
    .map((category) => ({
      _id: stableId(category._id),
      name: String(category.name),
      slug: String(category.slug),
    }))
    .filter((category) => category._id)
    .sort((a, b) => a._id.localeCompare(b._id));

  const manifestWithoutChecksum: Omit<MigrationManifest, "integrityChecksum"> = {
    version: 1,
    migration: "category-only",
    sourceDatabase: input.sourceDatabase,
    targetDatabase: input.targetDatabase,
    runId: input.runId ?? randomUUID(),
    createdAt: input.createdAt ?? new Date(0).toISOString(),
    insertedIds,
    insertedCategories,
    rollbackCollection: "categories",
    status: input.status ?? "success",
  };
  return {
    ...manifestWithoutChecksum,
    integrityChecksum: calculateManifestChecksum(manifestWithoutChecksum),
  };
}

export class FileManifestPersistence implements ManifestPersistence {
  constructor(private readonly manifestPath: string) {}

  async assertAvailable(): Promise<void> {
    const absolutePath = resolve(this.manifestPath);
    await mkdir(resolve(absolutePath, ".."), { recursive: true });
    const probePath = `${absolutePath}.${randomUUID()}.probe`;
    const handle = await open(probePath, "wx", 0o600);
    try { await handle.writeFile("manifest-storage-check", "utf8"); await handle.sync(); }
    finally { await handle.close(); await unlink(probePath).catch(() => undefined); }
  }

  async persist(manifest: MigrationManifest): Promise<void> {
    const absolutePath = resolve(this.manifestPath);
    await mkdir(resolve(absolutePath, ".."), { recursive: true });
    validateMigrationManifest(manifest);
    const lockPath = `${absolutePath}.lock`;
    let lock;
    try { lock = await open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Manifest is being created or updated concurrently; refusing unsafe creation.");
      throw error;
    }
    try {
      let handle;
      try {
        handle = await open(absolutePath, "wx", 0o600);
      } catch (error) {
        const errnoError = error as NodeJS.ErrnoException;
        if (errnoError.code === "EEXIST") throw new Error("Manifest already exists; overwrite is prohibited.");
        throw error;
      }
      try {
        await handle.writeFile(JSON.stringify(manifest) + "\n", { encoding: "utf8" });
        await handle.sync();
      } finally {
        await handle.close();
      }
    } finally {
      await lock.close();
      await unlink(lockPath).catch(() => undefined);
    }
  }

  async append(manifest: MigrationManifest): Promise<void> {
    const absolutePath = resolve(this.manifestPath);
    await mkdir(resolve(absolutePath, ".."), { recursive: true });
    validateMigrationManifest(manifest);
    const lockPath = `${absolutePath}.lock`;
    let lock;
    try {
      lock = await open(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Manifest is being updated concurrently; refusing unsafe append.");
      throw error;
    }
    try {
      const previous = await this.loadIfExists();
      if (previous && previous.runId !== manifest.runId) throw new Error("Manifest run identity conflict; refusing append.");
      const ids = new Set([...(previous?.insertedIds ?? []), ...manifest.insertedIds]);
      const categories = new Map((previous?.insertedCategories ?? []).map((record) => [record._id, record]));
      for (const record of manifest.insertedCategories) {
        const existing = categories.get(record._id);
        if (existing && (existing.name !== record.name || existing.slug !== record.slug)) throw new Error(`Manifest record conflict for category ${record._id}; refusing append.`);
        categories.set(record._id, record);
      }
      const merged = createMigrationManifest({
        sourceDatabase: "caterpro_local", targetDatabase: "caterpro",
        insertedIds: [...ids], insertedCategories: [...categories.values()],
        runId: manifest.runId, createdAt: previous?.createdAt ?? manifest.createdAt,
        status: manifest.status,
      });
      validateMigrationManifest(merged);
      const tempPath = `${absolutePath}.${randomUUID()}.tmp`;
      const handle = await open(tempPath, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(merged) + "\n", "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(tempPath, absolutePath);
    } finally {
      await lock.close();
      await unlink(lockPath).catch(() => undefined);
    }
  }

  async load(): Promise<MigrationManifest> {
    const raw = await readFile(resolve(this.manifestPath), "utf8");
    const records = raw
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as MigrationManifest);

    if (records.length === 0) {
      throw new Error("Migration manifest is empty.");
    }

    const runIds = new Set(records.map((record) => record.runId));
    if (runIds.size !== 1) {
      throw new Error("Migration manifest contains multiple or missing run identities.");
    }
    if (records.length !== 1) throw new Error("Migration manifest must contain exactly one canonical record.");
    const mergedIds = new Set<string>();
    const mergedCategories = new Map<string, MigrationManifest["insertedCategories"][number]>();
    let status: "success" | "partial" = "success";
    for (const record of records) {
      validateMigrationManifest(record);
      if (record.status === "partial") status = "partial";
      for (const id of record.insertedIds) {
        if (mergedIds.has(id)) {
          throw new Error("Migration manifest contains duplicate inserted IDs.");
        }
        mergedIds.add(id);
      }
      for (const category of record.insertedCategories) {
        if (mergedCategories.has(category._id)) {
          throw new Error("Migration manifest contains duplicate category records.");
        }
        mergedCategories.set(category._id, category);
      }
    }

    const first = records[0];
    const insertedIds = [...mergedIds].sort((a, b) => a.localeCompare(b));
    const insertedCategories = [...mergedCategories.values()].sort((a, b) =>
      a._id.localeCompare(b._id)
    );
    const manifestWithoutChecksum: Omit<MigrationManifest, "integrityChecksum"> = {
      version: 1,
      migration: "category-only",
      sourceDatabase: "caterpro_local",
      targetDatabase: "caterpro",
      runId: first.runId,
      createdAt: first.createdAt,
      insertedIds,
      insertedCategories,
      rollbackCollection: "categories",
      status,
    };
    return {
      ...manifestWithoutChecksum,
      integrityChecksum: calculateManifestChecksum(manifestWithoutChecksum),
    };
  }

  async loadIfExists(): Promise<MigrationManifest | null> {
    try {
      return await this.load();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}

function createJournalRecord(input: Omit<MigrationJournalRecord, "checksum">): MigrationJournalRecord {
  return { ...input, checksum: journalChecksum(input) };
}

export class FileMigrationJournal implements MigrationJournal {
  constructor(private readonly journalPath: string) {}

  async assertAvailable(): Promise<void> {
    const path = resolve(this.journalPath);
    await mkdir(resolve(path, ".."), { recursive: true });
    const probePath = `${path}.${randomUUID()}.probe`;
    const handle = await open(probePath, "wx", 0o600);
    try { await handle.writeFile("journal-storage-check", "utf8"); await handle.sync(); }
    finally { await handle.close(); await unlink(probePath).catch(() => undefined); }
  }

  private async append(record: MigrationJournalRecord): Promise<void> {
    validateJournalRecord(record);
    const path = resolve(this.journalPath);
    await mkdir(resolve(path, ".."), { recursive: true });
    const lockPath = `${path}.lock`;
    let lock;
    try { lock = await open(lockPath, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Migration journal is locked by another process; refusing concurrent operation.");
      throw error;
    }
    try {
      const records = await this.loadAll();
      const sourceHistory = records.filter((item) => item.sourceId === record.sourceId);
      const latestSource = sourceHistory[sourceHistory.length - 1];
      if (record.status === "intent" && latestSource && latestSource.status !== "abandoned") {
        throw new Error(`Migration journal already contains an operation for source ${record.sourceId}; reconcile or review it before retrying.`);
      }
      if (record.status !== "intent") {
        const latest = [...records].reverse().find((item) => item.operationId === record.operationId);
        if (!latest || latest.status !== "intent" || latest.runId !== record.runId || latest.sourceId !== record.sourceId) {
          throw new Error("Migration journal confirmation has no matching pending intent.");
        }
      }
      const handle = await open(path, "a", 0o600);
      try { await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8"); await handle.sync(); }
      finally { await handle.close(); }
    } finally {
      await lock.close();
      await unlink(lockPath).catch(() => undefined);
    }
  }

  async recordIntent(input: { runId: string; category: CategoryMigrationCandidate; timestamp: string }): Promise<MigrationJournalRecord> {
    const sourceId = stableId(input.category._id);
    if (!/^[0-9a-f]{24}$/.test(sourceId) || typeof input.category.name !== "string" || typeof input.category.slug !== "string") {
      throw new Error("Cannot journal an invalid category identity.");
    }
    const intent = createJournalRecord({ version: 1, runId: input.runId, operationId: randomUUID(), sourceId,
      expectedTarget: { _id: sourceId, name: input.category.name, slug: input.category.slug }, status: "intent", timestamp: input.timestamp });
    await this.append(intent);
    return intent;
  }

  async confirm(intent: MigrationJournalRecord, insertedId: string, timestamp: string): Promise<void> {
    validateJournalRecord(intent);
    if (insertedId !== intent.expectedTarget._id) throw new Error("Inserted ID does not match the journal intent.");
    await this.append(createJournalRecord({ version: 1, runId: intent.runId, operationId: intent.operationId,
      sourceId: intent.sourceId, expectedTarget: intent.expectedTarget, status: "confirmed", insertedId, timestamp }));
  }

  async abandon(intent: MigrationJournalRecord, timestamp: string): Promise<void> {
    validateJournalRecord(intent);
    await this.append(createJournalRecord({ version: 1, runId: intent.runId, operationId: intent.operationId,
      sourceId: intent.sourceId, expectedTarget: intent.expectedTarget, status: "abandoned", timestamp }));
  }

  async loadAll(): Promise<MigrationJournalRecord[]> {
    let raw: string;
    try { raw = await readFile(resolve(this.journalPath), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const records = raw.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as MigrationJournalRecord);
    validateJournalHistory(records);
    return records;
  }
}

export async function reconcilePendingIntents(input: {
  journal: readonly MigrationJournalRecord[];
  targetCollection: Pick<Collection<Document>, "findOne">;
}): Promise<Array<{ operationId: string; sourceId: string; result: "target-matches-intent" | "target-absent" | "target-conflict"; requiresReview: true }>> {
  validateJournalHistory(input.journal);
  const latest = new Map<string, MigrationJournalRecord>();
  for (const record of input.journal) {
    validateJournalRecord(record);
    latest.set(record.operationId, record);
  }
  const pending = [...latest.values()].filter((record) => record.status === "intent");
  const results: Array<{ operationId: string; sourceId: string; result: "target-matches-intent" | "target-absent" | "target-conflict"; requiresReview: true }> = [];
  for (const intent of pending) {
    const target = await input.targetCollection.findOne({ _id: new ObjectId(intent.sourceId) } as Document);
    const result = !target ? "target-absent" : target.name === intent.expectedTarget.name && target.slug === intent.expectedTarget.slug
      ? "target-matches-intent" : "target-conflict";
    results.push({ operationId: intent.operationId, sourceId: intent.sourceId, result, requiresReview: true as const });
  }
  return results;
}

export async function resolvePendingIntent(input: {
  journal: MigrationJournal;
  persistence: ManifestPersistence;
  targetCollection: Pick<Collection<Document>, "findOne">;
  operationId: string;
  resolution: "confirmed" | "abandoned";
  timestamp?: string;
}): Promise<void> {
  const history = await input.journal.loadAll();
  const latest = [...history].reverse().find((record) => record.operationId === input.operationId);
  if (!latest || latest.status !== "intent") throw new Error("Operator resolution requires an unresolved journal intent.");
  const target = await input.targetCollection.findOne({ _id: new ObjectId(latest.sourceId) } as Document);
  if (input.resolution === "confirmed") {
    if (!target || target.name !== latest.expectedTarget.name || target.slug !== latest.expectedTarget.slug) {
      throw new Error("Cannot confirm intent: target is absent or does not match the recorded identity.");
    }
    await input.journal.confirm(latest, latest.sourceId, input.timestamp ?? new Date().toISOString());
    const priorManifest = await input.persistence.loadIfExists();
    const record = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro",
      insertedIds: [latest.sourceId], insertedCategories: [{ _id: latest.sourceId, name: latest.expectedTarget.name, slug: latest.expectedTarget.slug }],
      runId: priorManifest?.runId ?? latest.runId, createdAt: priorManifest?.createdAt ?? input.timestamp ?? new Date().toISOString(), status: "success" });
    await input.persistence.append(record);
    return;
  }
  if (target) throw new Error("Cannot abandon intent: a target document exists and requires operator review.");
  await input.journal.abandon(latest, input.timestamp ?? new Date().toISOString());
}

export function requireDurableManifestConfig(env: NodeJS.ProcessEnv): string {
  const path = env.CATERPRO_MIGRATION_MANIFEST_PATH?.trim();
  if (!path || env.CATERPRO_MIGRATION_MANIFEST_DURABLE !== "YES") {
    throw new Error("Execute requires CATERPRO_MIGRATION_MANIFEST_PATH and CATERPRO_MIGRATION_MANIFEST_DURABLE=YES pointing to explicitly configured durable storage.");
  }
  return path;
}

export async function persistPartialManifest(input: {
  persistence: ManifestPersistence;
  sourceDatabase: "caterpro_local";
  targetDatabase: "caterpro";
  insertedIds: readonly (string | ObjectId)[];
  insertedCategories?: readonly CategoryMigrationCandidate[];
  createdAt: string;
  status: "partial";
}): Promise<MigrationManifest> {
  const manifest = createMigrationManifest({
    sourceDatabase: input.sourceDatabase,
    targetDatabase: input.targetDatabase,
    insertedIds: input.insertedIds,
    insertedCategories: input.insertedCategories,
    createdAt: input.createdAt,
    status: input.status,
  });
  await input.persistence.persist(manifest);
  return manifest;
}

export async function insertCategoriesWithManifest(input: {
  collection: Collection<Document>;
  sourceCollection?: Collection<Document>;
  expectedTargets?: readonly CategoryMigrationCandidate[];
  categories: readonly CategoryMigrationCandidate[];
  persistence: ManifestPersistence;
  journal: MigrationJournal;
  sourceDatabase: "caterpro_local";
  targetDatabase: "caterpro";
  createdAt: string;
  runId?: string;
  journalRunId?: string;
  statusOnFailure?: "partial";
}): Promise<{ insertedIds: string[]; manifest: MigrationManifest }> {
  const insertedIds: string[] = [];
  const insertedCategories: CategoryMigrationCandidate[] = [];
  const runId = input.runId ?? randomUUID();
  const journalRunId = input.journalRunId ?? runId;

  const persist = async (status: "partial" | "success") => {
    const manifest = createMigrationManifest({ sourceDatabase: input.sourceDatabase, targetDatabase: input.targetDatabase,
      insertedIds, insertedCategories, createdAt: input.createdAt, runId, status });
    if (insertedIds.length) await input.persistence.append(manifest);
    else await input.persistence.persist(manifest);
    return manifest;
  };

  if (input.categories.length === 0) {
    const existing = await input.persistence.loadIfExists();
    if (existing) return { insertedIds, manifest: existing };
  }

  for (const category of input.categories) {
    const id = stableId(category._id);
    if (!id) throw new Error("Category _id is missing.");
    try {
      if (input.sourceCollection) {
        const current = await input.sourceCollection.findOne({ _id: category._id } as Document);
        if (!current || JSON.stringify(current) !== JSON.stringify(category)) throw new Error(`Source category changed after dry-run: ${id}`);
      }
      const currentId = await input.collection.findOne({ _id: category._id } as Document);
      const currentSlug = await input.collection.findOne({ slug: category.slug } as Document);
      const currentName = await input.collection.findOne({ name: category.name } as Document);
      if (currentId || currentSlug || currentName) throw new Error(`Target category conflict appeared after dry-run: ${id}`);
      for (const expected of input.expectedTargets ?? []) {
        const stillPresent = await input.collection.findOne({ _id: expected._id } as Document);
        if (!stillPresent || stillPresent.name !== expected.name || stillPresent.slug !== expected.slug) {
          throw new Error(`Target category changed after dry-run: ${stableId(expected._id)}`);
        }
      }
      const intent = await input.journal.recordIntent({ runId: journalRunId, category, timestamp: new Date().toISOString() });
      await input.collection.insertOne({ ...category } as Document);
      insertedIds.push(id);
      insertedCategories.push(category);
      await input.journal.confirm(intent, id, new Date().toISOString());
      await persist("partial");
    } catch (error: unknown) {
      try { if (insertedIds.length) await persist("partial"); }
      catch (manifestError) { throw new AggregateError([error, manifestError], `Migration failed: ${error instanceof Error ? error.message : String(error)}; manifest persistence also failed: ${manifestError instanceof Error ? manifestError.message : String(manifestError)}`); }
      throw error;
    }
  }

  let manifest: MigrationManifest;
  try { manifest = await persist("success"); }
  catch (manifestError) {
    throw new AggregateError([manifestError], `Migration inserted ${insertedIds.length} categories but manifest persistence failed: ${manifestError instanceof Error ? manifestError.message : String(manifestError)}`);
  }
  return { insertedIds, manifest };
}

const ROLLBACK_LOCK_PREFIX = "category-rollback:";
const ROLLBACK_LOCK_TTL_SECONDS = 30;

interface RollbackLockRecord {
  _id: string;
  categoryId: string;
  lockedAt: string;
  ttlSeconds: number;
}

function rollbackLockId(categoryId: string): string {
  return `${ROLLBACK_LOCK_PREFIX}${categoryId}`;
}

async function acquireRollbackLock(
  lockCollection: Collection<Document>,
  categoryId: string,
  session: ClientSession,
): Promise<void> {
  const lockId = rollbackLockId(categoryId);
  try {
    await lockCollection.insertOne(
      {
        _id: lockId,
        categoryId,
        lockedAt: new Date().toISOString(),
        ttlSeconds: ROLLBACK_LOCK_TTL_SECONDS,
      } as unknown as Document,
      { session },
    );
  } catch (error: unknown) {
    const mongoError = error as { code?: number };
    // E11000 duplicate key means another operation already holds the lock.
    if (mongoError.code === 11000) {
      throw new Error(`Rollback refused: category ${categoryId} is locked by a concurrent operation.`);
    }
    throw error;
  }
}

async function releaseRollbackLock(
  lockCollection: Collection<Document>,
  categoryId: string,
  session: ClientSession,
): Promise<void> {
  await lockCollection.deleteOne({ _id: rollbackLockId(categoryId) } as unknown as Document, { session });
}

export async function executeRollback(input: {
  targetCollection: Collection<Document>;
  packageCollection: Pick<Collection<Document>, "findOne">;
  lockCollection: Collection<Document>;
  manifest: MigrationManifest;
  journal?: readonly MigrationJournalRecord[];
  approved: boolean;
  session?: ClientSession | null;
}): Promise<number> {
  if (!input.approved) {
    throw new Error("Rollback is disabled; explicit rollback confirmation is required.");
  }
  if (
    input.manifest.migration !== "category-only" ||
    input.manifest.sourceDatabase !== "caterpro_local" ||
    input.manifest.targetDatabase !== "caterpro" ||
    input.manifest.rollbackCollection !== "categories"
  ) {
    throw new Error("Rollback refused: manifest targets a collection or database outside the migration scope.");
  }
  validateMigrationManifest(input.manifest);

  if (!input.session) {
    throw new Error("Rollback requires a MongoDB client session; transactions are mandatory for category rollback.");
  }
  const session = input.session;
  // Transactions are mandatory. If the deployment does not support them,
  // session.withTransaction() will throw below and rollback is refused safely.

  let manifest = input.manifest;
  if (input.journal) {
    validateJournalHistory(input.journal);
    const latest = new Map<string, MigrationJournalRecord>();
    for (const record of input.journal) { validateJournalRecord(record); latest.set(record.operationId, record); }
    const ids = new Set(manifest.insertedIds);
    const records = new Map(manifest.insertedCategories.map((record) => [record._id, record]));
    for (const operation of latest.values()) {
      if (operation.status !== "confirmed") continue;
      const category = { _id: operation.sourceId, name: operation.expectedTarget.name, slug: operation.expectedTarget.slug };
      const existing = records.get(category._id);
      if (existing && (existing.name !== category.name || existing.slug !== category.slug)) throw new Error(`Rollback refused: journal and manifest disagree for ${category._id}.`);
      ids.add(category._id); records.set(category._id, category);
    }
    manifest = createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro", insertedIds: [...ids], insertedCategories: [...records.values()], runId: manifest.runId, createdAt: manifest.createdAt, status: manifest.status });
  }

  const ids = manifest.insertedIds;
  const objectIds = ids.map((id) => {
    if (!ObjectId.isValid(id)) throw new Error("Rollback refused: invalid category _id.");
    return new ObjectId(id);
  });
  if (objectIds.length === 0) return 0;
  const records = manifest.insertedCategories;

  let deleted = 0;
  try {
    deleted = await session.withTransaction(async () => {
      // Acquire advisory locks on every category before any validation or delete.
      // This is the write coordination that prevents concurrent package creation
      // from referencing a category being rolled back.
      for (const record of records) {
        await acquireRollbackLock(input.lockCollection, record._id, session);
      }

      // Validate that every migrated category still exists and is unmodified.
      for (const record of records) {
        const current = await input.targetCollection.findOne({ _id: new ObjectId(record._id) } as Document, { session });
        if (!current || current.name !== record.name || current.slug !== record.slug) {
          throw new Error(`Rollback refused: migrated category ${record._id} is missing or modified.`);
        }
      }

      // Re-check package references inside the same transaction so a package
      // created after the initial read but before the delete is caught here.
      const referencedCategoryIds: string[] = [];
      for (const record of records) {
        const packageReference = await input.packageCollection.findOne({ categoryId: record._id } as Document, { session });
        if (packageReference) referencedCategoryIds.push(record._id);
      }
      if (referencedCategoryIds.length) {
        throw new Error(`Rollback refused: packages reference migrated category IDs: ${referencedCategoryIds.sort().join(", ")}.`);
      }

      // Delete every verified category in one conditional operation within the transaction.
      // Each clause requires the exact recorded _id, name and slug, so a concurrently
      // modified category is never removed. deleteMany inside a transaction is atomic:
      // either all matching documents are deleted or the transaction aborts.
      const result = await input.targetCollection.deleteMany(
        {
          $or: records.map((record) => ({
            _id: new ObjectId(record._id),
            name: record.name,
            slug: record.slug,
          })),
        } as unknown as Document,
        { session },
      );
      if (result.deletedCount !== records.length) {
        throw new Error(`Rollback refused: ${records.length - result.deletedCount} category/categories changed during rollback.`);
      }
      // Release locks inside the transaction so lock cleanup is atomic with
      // the category deletion. If the transaction commits, locks are gone.
      // If the transaction aborts, lock inserts are rolled back too.
      for (const record of records) {
        await releaseRollbackLock(input.lockCollection, record._id, session);
      }

      return result.deletedCount;
    });
  } finally {
    // No lock release here: locks are released inside the transaction above.
    // On commit, lock deletions are committed atomically with the deletes.
    // On abort, lock inserts are rolled back by MongoDB, leaving no stale locks.
  }
  return deleted;
}

async function runExecuteMigration(): Promise<void> {
  const sourceName = validateCategoryMigrationSourceDatabase(process.env.CATERPRO_SOURCE_DB_NAME);
  const manifestPath = requireDurableManifestConfig(process.env);
  const persistence = new FileManifestPersistence(manifestPath);
  await persistence.assertAvailable();
  const journal = new FileMigrationJournal(`${manifestPath}.journal`);
  await journal.assertAvailable();
  await journal.loadAll();
  if (process.env.CATERPRO_CONFIRM_CATEGORY_MIGRATION !== "YES") {
    throw new Error("Production migration is disabled; explicit confirmation is required.");
  }

  const db = await connectDatabase();
  const sourceDb = db.client.db(sourceName);
  const sourceCategories = await sourceDb.collection("categories").find({}, {
    projection: { _id: 1, name: 1, slug: 1, description: 1, image: 1, isActive: 1, seedKey: 1, createdAt: 1, updatedAt: 1 },
  }).toArray();
  const validatedSourceCategories = validateFiveSourceCategories(sourceCategories as CategoryMigrationCandidate[]);
  const targetDb = getDb();
  if (targetDb.databaseName !== "caterpro") {
    throw new Error("Target database must be named caterpro.");
  }
  const targetCategories = await targetDb.collection("categories").find({}, {
    projection: { _id: 1, name: 1, slug: 1 },
  }).toArray();

  const plan = planCategoryMigration(
    validatedSourceCategories,
    targetCategories as CategoryMigrationCandidate[],
  );
  if (!plan.safe) {
    throw new Error("Migration blocked: duplicate or conflicting categories detected.");
  }

  const createdAt = new Date().toISOString();
  const priorManifest = await persistence.loadIfExists();
  const runId = priorManifest?.runId ?? randomUUID();
  const result = await insertCategoriesWithManifest({
    collection: targetDb.collection("categories"),
    sourceCollection: sourceDb.collection("categories"),
    expectedTargets: targetCategories as CategoryMigrationCandidate[],
    categories: plan.inserts,
    persistence,
    journal,
    sourceDatabase: sourceName,
    targetDatabase: "caterpro",
    createdAt,
    runId,
    journalRunId: randomUUID(),
  });
  console.log(`Category migration completed: ${result.insertedIds.length} inserted.`);
}

async function main(): Promise<void> {
  const execute = process.argv.includes("--execute");
  const rollback = process.argv.includes("--rollback");
  const reconcile = process.argv.includes("--reconcile");
  const resolveIndex = process.argv.indexOf("--resolve-intent");
  const resolutionIndex = process.argv.indexOf("--resolution");
  if (resolveIndex >= 0) {
    if (process.env.CATERPRO_CONFIRM_CATEGORY_JOURNAL_RESOLUTION !== "YES") {
      throw new Error("Journal resolution requires CATERPRO_CONFIRM_CATEGORY_JOURNAL_RESOLUTION=YES after operator review.");
    }
    const operationId = process.argv[resolveIndex + 1];
    const resolution = process.argv[resolutionIndex + 1];
    if (!operationId || (resolution !== "confirmed" && resolution !== "abandoned")) throw new Error("Provide --resolve-intent <operationId> --resolution confirmed|abandoned.");
    const manifestPath = requireDurableManifestConfig(process.env);
    const journal = new FileMigrationJournal(`${manifestPath}.journal`);
    await journal.assertAvailable();
    const persistence = new FileManifestPersistence(manifestPath);
    await persistence.assertAvailable();
    await connectDatabase();
    const targetDb = getDb();
    if (targetDb.databaseName !== "caterpro") throw new Error("Journal resolution target database must be caterpro.");
    await resolvePendingIntent({ journal, persistence, targetCollection: targetDb.collection("categories"), operationId,
      resolution, timestamp: new Date().toISOString() });
    console.log(JSON.stringify({ operationId, resolution, reviewed: true }));
    return;
  }
  if (reconcile) {
    const manifestPath = requireDurableManifestConfig(process.env);
    const persistence = new FileManifestPersistence(manifestPath);
    await persistence.assertAvailable();
    const journal = new FileMigrationJournal(`${manifestPath}.journal`);
    await journal.assertAvailable();
    const history = await journal.loadAll();
    await connectDatabase();
    const targetDb = getDb();
    if (targetDb.databaseName !== "caterpro") throw new Error("Reconciliation target database must be caterpro.");
    const report = await reconcilePendingIntents({ journal: history, targetCollection: targetDb.collection("categories") });
    console.log(JSON.stringify({ readOnly: true, requiresOperatorReview: true, pendingIntentCount: report.length, operations: report }));
    return;
  }
  if (rollback) {
    if (process.env.CATERPRO_CONFIRM_CATEGORY_ROLLBACK !== "YES") {
      throw new Error("Rollback is disabled; explicit rollback confirmation is required.");
    }
    const manifestPath = requireDurableManifestConfig(process.env);
    const persistence = new FileManifestPersistence(manifestPath);
    await persistence.assertAvailable();
    const journal = new FileMigrationJournal(`${manifestPath}.journal`);
    await journal.assertAvailable();
    const journalHistory = await journal.loadAll();
    const existingManifest = await persistence.loadIfExists();
    const manifest = existingManifest ?? (() => {
      const confirmed = journalHistory.filter((record) => record.status === "confirmed");
      if (confirmed.length === 0) throw new Error("Rollback requires a valid manifest or confirmed journal records.");
      const first = confirmed[0];
      return createMigrationManifest({ sourceDatabase: "caterpro_local", targetDatabase: "caterpro",
        insertedIds: confirmed.map((record) => record.sourceId),
        insertedCategories: confirmed.map((record) => ({ _id: record.sourceId, name: record.expectedTarget.name, slug: record.expectedTarget.slug })),
        runId: first.runId, createdAt: first.timestamp, status: "success" });
    })();
    const db = await connectDatabase();
    const client = db.client;
    const targetDb = getDb();
    if (targetDb.databaseName !== "caterpro") {
      throw new Error("Rollback target database must be caterpro.");
    }
    const lockCollection = targetDb.collection("migration_locks");
    const session = client.startSession();
    try {
      await executeRollback({
        targetCollection: targetDb.collection("categories"),
        packageCollection: targetDb.collection("packages"),
        lockCollection,
        manifest,
        journal: journalHistory,
        approved: true,
        session,
      });
      console.log("Category rollback completed.");
    } finally {
      await session.endSession().catch(() => undefined);
    }
    return;
  }
  if (!execute) {
    const sourceName = validateCategoryMigrationSourceDatabase(process.env.CATERPRO_SOURCE_DB_NAME);
    const db = await connectDatabase();
    const sourceDb = db.client.db(sourceName);
    const targetDb = getDb();
    if (targetDb.databaseName !== "caterpro") {
      throw new Error("Target database must be named caterpro.");
    }
    const sourceCategories = await sourceDb.collection("categories").find({}, {
      projection: { _id: 1, name: 1, slug: 1, description: 1, image: 1, isActive: 1, seedKey: 1, createdAt: 1, updatedAt: 1 },
    }).toArray();
    const targetCategories = await targetDb.collection("categories").find({}, {
      projection: { _id: 1, name: 1, slug: 1 },
    }).toArray();
    const summary = buildCategoryDryRunSummary(
      validateFiveSourceCategories(sourceCategories as CategoryMigrationCandidate[]),
      targetCategories as CategoryMigrationCandidate[],
    );
    console.log(JSON.stringify(summary));
    return;
  }
  await runExecuteMigration();
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Category migration failed.");
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
