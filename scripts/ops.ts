/**
 * The console's reads from a terminal, for when the web app is down. Needs only DATABASE_URL
 * (and DATABASE_SSL=require when connecting from outside the host's network):
 *   npm run ops -- status
 *   npm run ops -- customer <name, business, mobile, email or id>
 *   npm run ops -- failed-jobs
 *   npm run ops -- retry <job id> [why]
 * In the production image (no tsx there): node dist/scripts/ops.js status
 */
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { buildAdapters } from "../src/adapters/index.js";
import { loadConfig } from "../src/config.js";
import { type AppContext, createContext, silentLogger } from "../src/context.js";
import { createPgDb } from "../src/db/db.js";
import { formatUsPhone } from "../src/lib/phone.js";
import { systemClock } from "../src/lib/time.js";
import { businessName, getAccount } from "../src/services/accounts.js";
import { backupHealth, copyLine } from "../src/services/backup.js";
import { workerHealth } from "../src/services/health.js";
import {
  audit,
  blockers,
  failedJobs,
  findCustomers,
  headline,
  isUuid,
  jobAccount,
  jobLabel,
  needsYou,
  overview,
  retryJob,
  retryProblem,
  scrub,
  scrubError,
  shortList,
  STATES,
  stateOf,
  timeline,
  when,
} from "../src/services/operator.js";

const USAGE = [
  "Usage: npm run ops -- <command>",
  "  status                what needs you, customers, money, queue",
  "  customer <query>      find by name, business, mobile, email or id; one match shows its history",
  "  failed-jobs           jobs that gave up in the last 7 days",
  "  retry <job id> [why]  run a failed job again",
].join("\n");

/** Runs one command. Returns the exit code. */
export async function runOps(ctx: AppContext, argv: string[], print: (line: string) => void, who: string): Promise<number> {
  const [command, ...rest] = argv;
  const arg = rest.join(" ").trim();
  if (command === "status") return status(ctx, print);
  if (command === "failed-jobs") return listFailedJobs(ctx, print);
  if (command === "customer" && arg) return customer(ctx, arg, print, who);
  if (command === "retry" && rest[0]) {
    const r = await retryJob(ctx, rest[0], { operator: who, reason: rest.slice(1).join(" ").trim() || "retried from the command line" });
    print(r.message);
    return r.ok ? 0 : 1;
  }
  print(USAGE);
  return 2;
}

async function status(ctx: AppContext, print: (line: string) => void): Promise<number> {
  const o = await overview(ctx);
  const todo = shortList(await needsYou(ctx));
  print(`${when(o.at)} Eastern`);
  print(todo.length ? "Needs you:" : "Needs you: nothing");
  for (const t of todo) print(`  - ${scrub(t.text)}`);
  print("Customers:");
  for (const s of o.states) if (s.n) print(`  ${String(s.n).padStart(5)}  ${STATES[s.state]}`);
  print(`Money: $${o.mrr.toFixed(2)} a month, $${o.mrrOverdue.toFixed(2)} overdue, $${o.mrrInTrial.toFixed(2)} in trial`);
  print(`Texts today: ${o.textsToday.sent} sent, ${o.textsToday.failed} not delivered`);
  const failed = o.failedJobs7d.reduce((n, j) => n + j.n, 0);
  print(`Jobs: ${o.queue.due} due (oldest ${o.queue.oldestDueSeconds}s), ${o.queue.later} for later, ${failed} failed in 7 days`);
  const seen = (await workerHealth(ctx)).workerSeenSecondsAgo;
  print(`Worker last checked in: ${seen === null ? "never" : `${seen}s ago`}. Scheduler last ran: ${when(o.lastTick)}`);
  print(`Last copy of the database outside the host: ${copyLine(await backupHealth(ctx))}`);
  print(`Drafts waiting: ${o.drafts.waitingOnOwner} on owners, ${o.drafts.inLine} in line`);
  print(`Estimated spend in 30 days: $${o.spend30d.total.toFixed(2)}`);
  return 0;
}

async function customer(ctx: AppContext, query: string, print: (line: string) => void, who: string): Promise<number> {
  let id = isUuid(query) ? query : undefined;
  if (!id) {
    const found = await findCustomers(ctx, query);
    if (found.length !== 1) {
      await audit(ctx, { operator: who, action: "searched", detail: `${found.length} results` });
      if (!found.length) print("No one found.");
      for (const f of found) print(`${f.id}  ${f.name}, ${f.owner_name}, ${formatUsPhone(f.mobile)}, ${f.email}, ${STATES[f.state]}`);
      return found.length ? 0 : 1;
    }
    id = found[0]!.id;
  }
  const a = await getAccount(ctx, id);
  if (!a) {
    print("No one found.");
    return 1;
  }
  await audit(ctx, { operator: who, action: "viewed", accountId: a.id });
  const now = ctx.clock.now();
  const state = (await stateOf(ctx, a.id)) ?? "other";
  print(`${businessName(a)} (${a.id})`);
  print(`${a.owner_name}, ${formatUsPhone(a.mobile)}, ${a.email}`);
  print(`${STATES[state]}. ${headline(a, state, now)}`);
  for (const b of blockers(a, now)) print(`  - ${b}`);
  const { items } = await timeline(ctx, a);
  for (const i of items.slice(0, 40)) print(`${when(i.at)}  ${i.what}${i.note ? ` (${i.note})` : ""}${i.body ? `: ${i.body.replace(/\s+/g, " ")}` : ""}`);
  return 0;
}

async function listFailedJobs(ctx: AppContext, print: (line: string) => void): Promise<number> {
  const jobs = await failedJobs(ctx);
  if (!jobs.length) print("None.");
  for (const j of jobs) {
    const a = await jobAccount(ctx, j);
    const problem = await retryProblem(ctx, j, a);
    print(`${j.id}  ${when(j.finished_at)}  ${jobLabel(j.type)}${a ? ` for ${businessName(a)}` : ""}`);
    print(`    ${scrubError(j.last_error)}`);
    print(`    ${problem ? `No need to retry. ${problem}` : "Can be retried."}`);
  }
  return 0;
}

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("Set DATABASE_URL to the database to look at.");
    return 2;
  }
  // The commands only read and write the database. Every outside service stays a mock, so running this from a
  // laptop needs no other key and can't text, post or charge anything.
  const config = loadConfig({ DATABASE_URL: url, DATABASE_SSL: process.env.DATABASE_SSL, API_CONTENT_RETENTION_DAYS: process.env.API_CONTENT_RETENTION_DAYS, BACKUP_PUBLIC_KEY: process.env.BACKUP_PUBLIC_KEY, ADAPTER_MODE: "mock" });
  const db = createPgDb(url, { ssl: config.DATABASE_SSL, max: 2 });
  const ctx = createContext({ config, db, adapters: buildAdapters(config), clock: systemClock, log: silentLogger });
  try {
    return await runOps(ctx, process.argv.slice(2), (line) => console.log(line), `cli:${userInfo().username}`);
  } catch (e) {
    console.error(scrubError((e as Error).message));
    return 1;
  } finally {
    await db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
