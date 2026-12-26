import dotenv from "dotenv";
import { ObjectId, type Db, type Document } from "mongodb";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  BETTER_AUTH_COLLECTIONS,
  closeDatabase,
  connectDatabase,
  ensureAppIndexes,
  getCollections,
} from "../config/db.js";
import { hashPassword } from "../utils/password.js";

dotenv.config();

export const managerSeedEnvSchema = z.object({
  SEED_MANAGER_EMAIL: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.email("SEED_MANAGER_EMAIL must be a valid email address.")),
  SEED_MANAGER_NAME: z.string().trim().min(2).default("CaterPro Manager"),
  SEED_MANAGER_PASSWORD: z
    .string()
    .min(8, "SEED_MANAGER_PASSWORD must be at least 8 characters long.")
    .max(128, "SEED_MANAGER_PASSWORD must be no more than 128 characters long."),
});

export interface ManagerSeedCredentials {
  name: string;
  email: string;
  password: string;
}

export type ManagerSeedCheck =
  | { ok: true; credentials: ManagerSeedCredentials }
  | { ok: false; message: string; exitCode: 1 };

const LOCAL_MONGO_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "[::1]",
]);

/** Remote hosts and the production `caterpro` database require explicit confirmation. */
export function isProductionRiskTarget(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env.MONGODB_DB_NAME?.trim() === "caterpro") return true;

  const uri = env.MONGODB_URI?.trim();
  if (!uri) return true;

  try {
    const host = new URL(uri).hostname.toLowerCase();
    return !LOCAL_MONGO_HOSTS.has(host);
  } catch {
    return true;
  }
}

export function validateManagerSeedEnv(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
): ManagerSeedCheck {
  const parsed = managerSeedEnvSchema.safeParse(env);
  if (!parsed.success) {
    return {
      ok: false,
      exitCode: 1,
      message: `Invalid Manager seed environment configuration: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    };
  }


  if (isProductionRiskTarget(env) && !argv.includes("--confirm-production")) {
    return {
      ok: false,
      exitCode: 1,
      message:
        "Refusing to seed a remote or production-risk database without --confirm-production.",
    };
  }

  return {
    ok: true,
    credentials: {
      name: parsed.data.SEED_MANAGER_NAME,
      email: parsed.data.SEED_MANAGER_EMAIL,
      password: parsed.data.SEED_MANAGER_PASSWORD,
    },
  };
}

function credentialAccountFilters(userId: unknown) {
  const userIdString = String(userId);
  const filters: Array<Record<string, unknown>> = [
    { userId },
    { userId: userIdString },
  ];
  if (ObjectId.isValid(userIdString)) {
    filters.push({ userId: new ObjectId(userIdString) });
  }
  return { $or: filters, providerId: "credential" };
}

export async function seedManagerAccount(
  db: Db,
  credentials: Pick<ManagerSeedCredentials, "name" | "email" | "password">
): Promise<{ created: boolean; userId: string }> {
  const { users, accounts } = getCollections(db);
  if (
    users.collectionName !== BETTER_AUTH_COLLECTIONS.users ||
    accounts.collectionName !== BETTER_AUTH_COLLECTIONS.accounts
  ) {
    throw new Error("Unexpected BetterAuth collection mapping.");
  }

  const existingUsers = await users
    .find({ email: credentials.email }, { projection: { _id: 1 } })
    .limit(2)
    .toArray();
  if (existingUsers.length > 1) {
    throw new Error(
      "Multiple users share the Manager email; refusing an ambiguous update."
    );
  }

  const now = new Date();
  const passwordHash = await hashPassword(credentials.password);

  if (existingUsers.length === 0) {
    const userId = new ObjectId();
    await users.insertOne({
      _id: userId,
      name: credentials.name,
      email: credentials.email,
      emailVerified: true,
      image: null,
      role: "manager",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    } as never);

    try {
      await accounts.insertOne({
        _id: new ObjectId(),
        accountId: userId.toHexString(),
        providerId: "credential",
        userId,
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      });
    } catch (error) {
      await users.deleteOne({ _id: userId });
      throw error;
    }

    return { created: true, userId: userId.toHexString() };
  }

  const existingUser = existingUsers[0] as Document;
  const userIdString = String(existingUser._id);
  const credentialAccounts = (await accounts
    .find(credentialAccountFilters(existingUser._id))
    .limit(2)
    .toArray()) as Document[];

  if (credentialAccounts.length > 1) {
    throw new Error(
      "Manager has multiple credential accounts; refusing an ambiguous update."
    );
  }

  if (credentialAccounts.length === 1) {
    await accounts.updateOne(
      { _id: credentialAccounts[0]._id },
      {
        $set: {
          accountId: userIdString,
          password: passwordHash,
          updatedAt: now,
        },
      }
    );
  } else {
    await accounts.insertOne({
      _id: new ObjectId(),
      accountId: userIdString,
      providerId: "credential",
      userId: existingUser._id,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });
  }

  await users.updateOne(
    { _id: existingUser._id },
    {
      $set: {
        role: "manager",
        isActive: true,
        emailVerified: true,
        updatedAt: now,
      },
    }
  );

  return { created: false, userId: userIdString };
}

export async function runManagerSeed(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const check = validateManagerSeedEnv(env, argv);
  if (!check.ok) {
    console.error(check.message);
    process.exitCode = check.exitCode;
    return;
  }

  const db = await connectDatabase();
  try {
    await ensureAppIndexes(db);
    const result = await seedManagerAccount(db, check.credentials);
    console.log(
      result.created
        ? `Seeded new Manager account for ${check.credentials.email}`
        : `Updated existing Manager account for ${check.credentials.email}`
    );
  } finally {
    await closeDatabase();
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  runManagerSeed().catch((error: unknown) => {
    const errorType = error instanceof Error ? error.name : "Unknown error";
    console.error(
      `Failed to seed Manager account (${errorType}); credential values were not logged.`
    );
    process.exitCode = 1;
  });
}
