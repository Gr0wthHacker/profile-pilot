import { describe, expect, it } from "vitest";
import { telnyxKeys } from "../src/lib/telnyx-signature.js";
import { claim } from "../src/queue/queue.js";
import { drain } from "../src/queue/worker.js";
import { buildServer } from "../src/web/server.js";
import { createTestEnv } from "./helpers.js";

describe("two versions running during a deploy", () => {
  it("the older worker leaves a kind of job it doesn't know for the newer one", async () => {
    const t = await createTestEnv();
    await t.ctx.db.query(`INSERT INTO jobs (type, payload, run_at, created_at) VALUES ('something.new', '{}', $1, $1)`, [t.clock.now()]);
    for (let i = 0; i < 10; i++) {
      await drain(t.ctx);
      t.clock.advance(60_000);
    }
    expect((await t.ctx.db.query<{ status: string; attempts: number }>(`SELECT status, attempts FROM jobs`)).rows[0]).toEqual({ status: "queued", attempts: 0 });
    // Not for ever: a job nobody knows is given up on, with the reason.
    for (let i = 0; i < 300; i++) {
      t.clock.advance(60_000);
      await drain(t.ctx);
    }
    expect((await t.ctx.db.query(`SELECT status, last_error FROM jobs`)).rows[0]).toEqual({ status: "failed", last_error: "No handler for job type something.new" });
    expect(await claim(t.ctx)).toBeNull();
  });

  it("keeps idle connections open longer than the proxy in front of us does", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    expect(app.server.keepAliveTimeout).toBeGreaterThanOrEqual(120_000);
    await app.close();
  });

  it("names the setting when Telnyx's key was pasted wrong", () => {
    expect(() => telnyxKeys("KEY0123456789")).toThrow(/TELNYX_PUBLIC_KEY/);
  });
});
