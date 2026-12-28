import type { AppContext } from "../context.js";
import { randomToken } from "../lib/crypto.js";
import { fingerprints } from "../preflight/agree.js";
import { type Lookups, liveDns } from "../preflight/dns.js";
import { type Finding, type FromWeb, runChecks, type Stage, summary } from "../preflight/index.js";
import { strangers } from "../preflight/settings.js";
import { type Buckets, liveBuckets } from "../preflight/storage.js";
import { enqueue } from "../queue/queue.js";
import { audit } from "./operator.js";

/**
 * The setup check as run from /ops/setup. The web service asks, the worker does it: the worker's settings are the ones
 * that send texts and emails, and they include some the web service doesn't have. What it found is kept in setup_checks.
 */

const KEPT = 10;
/** A run nobody has finished by now isn't coming: the worker is down, or was stopped half way. */
export const GIVE_UP_MS = 5 * 60_000;

type Options = { stage: Stage; askAi: boolean; web: FromWeb };
export type SetupCheck = { id: string; requested_at: Date; requested_by: string; options: Options; finished_at: Date | null; findings: Finding[] | null };

/** The outside world, in one place so the tests can stand in for it. */
export const outside: { fetch: typeof fetch; dns: () => Lookups; buckets: Buckets } = { fetch: (...a) => fetch(...a), dns: liveDns, buckets: liveBuckets };

export async function lastSetupChecks(ctx: AppContext): Promise<{ running: SetupCheck | null; done: SetupCheck | null }> {
  const all = (await ctx.db.query<SetupCheck>(`SELECT * FROM setup_checks ORDER BY requested_at DESC LIMIT $1`, [KEPT])).rows;
  const newest = all[0];
  return { running: newest && !newest.finished_at ? newest : null, done: all.find((x) => x.finished_at) ?? null };
}

/** Starts one, unless one is already under way (two quick presses). */
export async function requestSetupCheck(ctx: AppContext, by: string, o: { stage: Stage; askAi: boolean; address: FromWeb["address"] }): Promise<void> {
  const now = ctx.clock.now();
  const { running } = await lastSetupChecks(ctx);
  if (running && now.getTime() - running.requested_at.getTime() < GIVE_UP_MS) return;
  const salt = randomToken(9);
  const options: Options = { stage: o.stage, askAi: o.askAi, web: { salt, prints: fingerprints(ctx.config, salt), address: o.address } };
  await ctx.db.tx(async (t) => {
    const id = (await t.query<{ id: string }>(`INSERT INTO setup_checks (requested_at, requested_by, options) VALUES ($1, $2, $3) RETURNING id`, [now, by, JSON.stringify(options)])).rows[0]!.id;
    await t.query(`DELETE FROM setup_checks WHERE id NOT IN (SELECT id FROM setup_checks ORDER BY requested_at DESC LIMIT $1)`, [KEPT]);
    await enqueue(ctx, "ops.setup_check", { checkId: id }, { db: t, maxAttempts: 2 });
    await audit({ ...ctx, db: t }, { operator: by, action: "setup-check", detail: `${o.stage === "launch" ? "for opening day" : "while setting up"}${o.askAi ? ", with one question to the AI" : ""}` });
  });
}

export async function runSetupCheck(ctx: AppContext, id: string): Promise<void> {
  const row = (await ctx.db.query<SetupCheck>(`SELECT * FROM setup_checks WHERE id = $1 AND finished_at IS NULL`, [id])).rows[0];
  if (!row) return;
  const findings = await runChecks({
    config: ctx.config,
    unreadable: [], // the app doesn't start with one
    strangers: strangers(process.env),
    stage: row.options.stage,
    askAi: row.options.askAi,
    now: ctx.clock.now(),
    where: "worker",
    db: ctx.db,
    fetch: outside.fetch,
    dns: outside.dns(),
    buckets: outside.buckets,
    fromWeb: row.options.web,
  });
  await ctx.db.query(`UPDATE setup_checks SET finished_at = $2, findings = $3 WHERE id = $1`, [id, ctx.clock.now(), JSON.stringify(findings)]);
  ctx.log.info("setup check done", { result: summary(findings) });
}
