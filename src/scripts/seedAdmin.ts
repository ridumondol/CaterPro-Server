import dotenv from "dotenv";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
  closeDatabase,
  connectDatabase,
  ensureAppIndexes,
  getCollections,
} from "../config/db.js";
import { hashPassword } from "../utils/password.js";

dotenv.config();

const seedEnvSchema = z.object({
  SEED_ADMIN_NAME: z.string().trim().min(2).default("CaterPro Admin"),
  SEED_ADMIN_EMAIL: z.email("SEED_ADMIN_EMAIL must be a valid email address."),
  SEED_ADMIN_PASSWORD: z
    .string()
    .min(8, "SEED_ADMIN_PASSWORD must be at least 8 characters long."),
});

async function seedAdmin(): Promise<void> {
  const parsed = seedEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error(
      "Invalid admin seed environment configuration:",
      parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    );
    process.exitCode = 1;
    return;
  }

  const adminName = parsed.data.SEED_ADMIN_NAME;
  const adminEmail = parsed.data.SEED_ADMIN_EMAIL.toLowerCase();
  const hashedPassword = await hashPassword(parsed.data.SEED_ADMIN_PASSWORD);

  const db = await connectDatabase();
  await ensureAppIndexes(db);

  const { users, accounts } = getCollections(db);
  const now = new Date();

  const existingUser = await users.findOne({ email: adminEmail });

  if (!existingUser) {
    const userId = new ObjectId();
    await users.insertOne({
      _id: userId,
      name: adminName,
      email: adminEmail,
      emailVerified: true,
      image: null,
      role: "admin",
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });

    await accounts.insertOne({
      _id: new ObjectId(),
      accountId: userId.toHexString(),
      providerId: "credential",
      userId,
      password: hashedPassword,
      createdAt: now,
      updatedAt: now,
    });

    console.log(`Seeded new admin account for ${adminEmail}`);
    return;
  }

  await users.updateOne(
    { _id: existingUser._id },
    {
      $set: {
        name: adminName,
        role: "admin",
        isActive: true,
        emailVerified: true,
        updatedAt: now,
      },
    }
  );

  const existingCredentialAccount = await accounts.findOne({
    userId: existingUser._id,
    providerId: "credential",
  });

  if (existingCredentialAccount) {
    await accounts.updateOne(
      { _id: existingCredentialAccount._id },
      { $set: { password: hashedPassword, updatedAt: now } }
    );
  } else {
    const accountId =
      existingUser._id instanceof ObjectId
        ? existingUser._id.toHexString()
        : String(existingUser._id);

    await accounts.insertOne({
      _id: new ObjectId(),
      accountId,
      providerId: "credential",
      userId: existingUser._id,
      password: hashedPassword,
      createdAt: now,
      updatedAt: now,
    });
  }

  console.log(`Synchronized admin privileges and credentials for ${adminEmail}`);
}

seedAdmin()
  .catch((error: unknown) => {
    console.error("Failed to seed admin account:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
