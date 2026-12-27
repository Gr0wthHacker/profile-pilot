import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { createFreshDatabase, openDb, realPg } from "./helpers.js";

const run = promisify(execFile);
/** Runs a script as someone at a terminal would. Returns everything it printed. */
async function script(file: string, args: string[], env: Record<string, string>): Promise<string> {
  const opts = { env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? "/tmp", ...env } };
  return run("node_modules/.bin/tsx", [file, ...args], opts).then(
    (r) => r.stdout + r.stderr,
    (e: { stdout: string; stderr: string }) => e.stdout + e.stderr,
  );
}

describe.runIf(realPg)("command line scripts", () => {
  it("use the same database encryption setting as the app", async () => {
    const url = await createFreshDatabase();
    await migrate(openDb(url));
    expect(await script("scripts/ops.ts", ["status"], { DATABASE_URL: url })).toContain("Needs you: nothing");
    // The test server has no encryption, so being told so is the proof that they asked for it.
    const ssl = { DATABASE_URL: url, DATABASE_SSL: "require" };
    expect(await script("scripts/ops.ts", ["status"], ssl)).toContain("does not support SSL");
    expect(await script("scripts/forget-caller.ts", ["(512) 555-0199"], ssl)).toContain("does not support SSL");
  });

  it("forgetting a caller counts anywhere, but deletes only where it can reach the files", async () => {
    const url = await createFreshDatabase();
    await migrate(openDb(url));
    expect(await script("scripts/forget-caller.ts", ["(512) 555-0199"], { DATABASE_URL: url })).toContain('"deleted":false');
    expect(await script("scripts/forget-caller.ts", ["(512) 555-0199", "--delete"], { DATABASE_URL: url })).toContain("Deleting needs the live storage and Telnyx settings.");
  });
});
