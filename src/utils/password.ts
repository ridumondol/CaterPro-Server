import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

/**
 * Matches @better-auth/utils/password Node scrypt parameters so seeded accounts
 * can authenticate seamlessly through BetterAuth's credential provider.
 */
const SCRYPT_CONFIG = {
  N: 16384,
  r: 16,
  p: 1,
  dkLen: 64,
} as const;

function deriveScryptKey(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize("NFKC"),
      salt,
      SCRYPT_CONFIG.dkLen,
      {
        N: SCRYPT_CONFIG.N,
        r: SCRYPT_CONFIG.r,
        p: SCRYPT_CONFIG.p,
        maxmem: 128 * SCRYPT_CONFIG.N * SCRYPT_CONFIG.r * 2,
      },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      }
    );
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derivedKey = await deriveScryptKey(password, salt);
  return `${salt}:${derivedKey.toString("hex")}`;
}

export async function verifyPassword(
  storedHash: string,
  password: string
): Promise<boolean> {
  const [salt, key] = storedHash.split(":");
  if (!salt || !key) return false;
  const derivedKey = await deriveScryptKey(password, salt);
  const actual = Buffer.from(derivedKey.toString("hex"), "utf8");
  const expected = Buffer.from(key, "utf8");
  if (actual.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(actual, expected);
}
