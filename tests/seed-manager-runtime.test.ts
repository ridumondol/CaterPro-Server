import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

describe("Manager seed runtime", () => {
  it("can load the server-only BetterAuth module without connecting to MongoDB", () => {
    const authModule = pathToFileURL(
      resolve(process.cwd(), "../client/src/lib/auth.ts"),
    ).href;
    const result = spawnSync(
      process.execPath,
      [
        "--conditions=react-server",
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(authModule)})`,
      ],
      { cwd: process.cwd(), encoding: "utf8" },
    );

    expect(result.status).toBe(0);
  }, 15_000);
});
