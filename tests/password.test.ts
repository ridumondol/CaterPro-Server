import {
  hashPassword as betterAuthHashPassword,
  verifyPassword as betterAuthVerifyPassword,
} from "@better-auth/utils/password";
import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../src/utils/password.js";

describe("Seeded admin password compatibility", () => {
  it("uses the same scrypt hash format as BetterAuth and verifies both ways", async () => {
    const password = "StrongPass123!";

    const seededHash = await hashPassword(password);
    expect(seededHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await verifyPassword(seededHash, password)).toBe(true);
    expect(await betterAuthVerifyPassword(seededHash, password)).toBe(true);

    const betterAuthHash = await betterAuthHashPassword(password);
    expect(await verifyPassword(betterAuthHash, password)).toBe(true);
    expect(await verifyPassword(seededHash, "WrongPassword123!")).toBe(false);
  });
});
