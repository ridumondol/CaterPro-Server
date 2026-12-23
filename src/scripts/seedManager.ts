import dotenv from "dotenv";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";
import { z } from "zod";

dotenv.config();

const seedEnvSchema = z.object({
  SEED_MANAGER_EMAIL: z.email("SEED_MANAGER_EMAIL must be a valid email address."),
  SEED_MANAGER_NAME: z.string().trim().min(2).default("CaterPro Manager"),
  SEED_MANAGER_PASSWORD: z
    .string()
    .min(8, "SEED_MANAGER_PASSWORD must be at least 8 characters long.")
    .max(128, "SEED_MANAGER_PASSWORD must be no more than 128 characters long."),
});

function isProductionRiskTarget(): boolean {
  if (process.env.MONGODB_DB_NAME?.trim() === "caterpro") return true;

  const uri = process.env.MONGODB_URI?.trim();
  if (!uri) return true;

  try {
    const host = new URL(uri).hostname.toLowerCase();
    return !new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]).has(host);
  } catch {
    return true;
  }
}

async function seedManagerAccount(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error(
      "Invalid Manager seed environment configuration:",
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    );
    process.exitCode = 1;
    return;
  }

  const clientRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../client",
  );
  const clientEnvPath = resolve(clientRoot, ".env.local");
  if (!process.env.BETTER_AUTH_SECRET && existsSync(clientEnvPath)) {
    const clientEnv = dotenv.parse(readFileSync(clientEnvPath));
    if (clientEnv.BETTER_AUTH_SECRET?.trim()) {
      process.env.BETTER_AUTH_SECRET = clientEnv.BETTER_AUTH_SECRET;
    }
  }
  const clientLibPath = resolve(clientRoot, "src/lib");
  const [{ MANAGER_SEED_EMAIL, seedManager }, { closeAuthDatabase, getAuth }] =
    await Promise.all([
      import(pathToFileURL(resolve(clientLibPath, "manager-seed.ts")).href),
      import(pathToFileURL(resolve(clientLibPath, "auth.ts")).href),
    ]);

  const managerEmail = parsed.data.SEED_MANAGER_EMAIL.trim().toLowerCase();
  if (managerEmail !== MANAGER_SEED_EMAIL) {
    console.error(`SEED_MANAGER_EMAIL must be ${MANAGER_SEED_EMAIL}.`);
    process.exitCode = 1;
    return;
  }

  if (
    isProductionRiskTarget() &&
    !process.argv.includes("--confirm-production")
  ) {
    console.error(
      "Refusing to seed a remote or production-risk database without --confirm-production.",
    );
    process.exitCode = 1;
    return;
  }

  try {
    const user = await seedManager(getAuth(), {
      name: parsed.data.SEED_MANAGER_NAME,
      password: parsed.data.SEED_MANAGER_PASSWORD,
    });
    console.log("Verified active Manager sign-in.");
  } finally {
    await closeAuthDatabase();
  }
}

seedManagerAccount().catch((error: unknown) => {
  const errorType = error instanceof Error ? error.name : "Unknown error";
  console.error(`Failed to seed Manager account (${errorType}); credential values were not logged.`);
  process.exitCode = 1;
});
