/**
 * The console's reads from a terminal, for when the web app is down. Needs only DATABASE_URL
 * (and DATABASE_SSL=require when connecting from outside the host's network):
 *   npm run ops -- status
 *   npm run ops -- customer <name, business, mobile, email or id>
 *   npm run ops -- failed-jobs
 *   npm run ops -- retry <job id> [why]
 *   npm run ops -- invites, and "invite" to make, show and withdraw one
 *   npm run ops -- notices, and "notice" to write, test and send one (README, "Telling customers about a change")
 * In the production image (no tsx there): node dist/scripts/ops.js status
 */
import { readFileSync } from "node:fs";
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
import { announcementEmail, AUDIENCES, confirmWords, getAnnouncement, listAnnouncements, people, progress, sendProblem, waitingFor } from "../src/services/announcements.js";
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
  sendNotice,
  shortList,
  STATES,
  stateOf,
  testNotice,
  timeline,
  when,
  writeNotice,
} from "../src/services/operator.js";
import { cancelInvite, createInvite, inviteMessage, inviteWarnings, listInvites } from "../src/services/invite-console.js";
import { cancelsUnfinished } from "../src/services/unfinished.js";

const USAGE = [
  "Usage: npm run ops -- <command>",
  "  status                what needs you, customers, money, queue",
  "  customer <query>      find by name, business, mobile, email or id; one match shows its history",
  "  failed-jobs           jobs that gave up in the last 7 days",
  "  retry <job id> [why]  run a failed job again",
  "  invites               personal invites and how each is going",
  '  invite new "<first name>" "<business>" [--mobile <number>] [--email <address>] [--days <free days>] [--note "<private note>"]',
  "  invite show <id>      the message to send, again",
  "  invite withdraw <id>",
  "  notices               notices to customers about a price or terms change",
  '  notice new <all|pilot|calls> <YYYY-MM-DD> "<subject>" <file with the message>',
  "  notice show <id>      the email, how many get it, and how it went",
  "  notice test <id> <your email>",
  "  notice send <id> SEND <number of customers>",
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
  if (command === "invites") return invites(ctx, print);
  if (command === "invite") return invite(ctx, rest, print, who);
  if (command === "notices") return notices(ctx, print);
  if (command === "notice") return notice(ctx, rest, print, who);
  print(USAGE);
  return 2;
}

async function invites(ctx: AppContext, print: (line: string) => void): Promise<number> {
  const all = await listInvites(ctx);
  if (!all.length) print("None.");
  for (const i of all) print(`${i.id}  ${i.account_name ?? i.business_name ?? "(details deleted)"}${i.first_name ? `, ${i.first_name}` : ""}: ${i.status}. ${i.free_days} free days${i.note ? `. ${scrub(i.note)}` : ""}`);
  return 0;
}

async function invite(ctx: AppContext, args: string[], print: (line: string) => void, who: string): Promise<number> {
  const [step, ...more] = args;
  if (step === "new") {
    const words: string[] = [];
    const flags: Record<string, string> = {};
    for (let i = 0; i < more.length; i++) {
      const flag = /^--(mobile|email|days|note)$/.exec(more[i]!)?.[1];
      if (flag && more[i + 1] !== undefined) flags[flag] = more[++i]!;
      else words.push(more[i]!);
    }
    if (words.length !== 2) {
      print('Give the first name and the business name, each in quotes: invite new "Maria" "Rivera Plumbing"');
      return 2;
    }
    const r = await createInvite(ctx, who, { firstName: words[0]!, businessName: words[1]!, ...flags });
    print(r.message);
    return r.id ? showInvite(ctx, r.id, print) : 1;
  }
  const id = more[0] ?? "";
  if (!isUuid(id) || !["show", "withdraw"].includes(step ?? "")) {
    print(USAGE);
    return 2;
  }
  if (step === "show") return showInvite(ctx, id, print);
  const r = await cancelInvite(ctx, who, id);
  print(r.message);
  return r.ok ? 0 : 1;
}

async function showInvite(ctx: AppContext, id: string, print: (line: string) => void): Promise<number> {
  const i = (await listInvites(ctx, id))[0];
  if (!i) {
    print("There is no such invite.");
    return 1;
  }
  print(`${i.id}: ${i.status}`);
  if (i.phase !== "not_opened" && i.phase !== "opened") return 0;
  for (const w of await inviteWarnings(ctx, i)) print(`Note: ${w}`);
  if (ctx.config.PUBLIC_BASE_URL.startsWith("http://localhost")) print("Note: set PUBLIC_BASE_URL to your site's address first, or the link below won't work.");
  print("");
  print(inviteMessage(ctx, i));
  return 0;
}

async function notices(ctx: AppContext, print: (line: string) => void): Promise<number> {
  const all = await listAnnouncements(ctx);
  if (!all.length) print("None.");
  for (const n of all) print(`${n.id}  ${n.sent_at ? `sent ${when(n.sent_at)}` : "not sent"}, starts ${n.effective_on}  ${n.subject}`);
  return 0;
}

/** The same steps as in the console. The worker sends the emails, so nothing leaves from this machine. */
async function notice(ctx: AppContext, args: string[], print: (line: string) => void, who: string): Promise<number> {
  const [step, id = "", ...more] = args;
  const say = (r: { ok: boolean; message: string }) => {
    print(r.message);
    return r.ok ? 0 : 1;
  };
  if (step === "new" && more.length === 3) {
    const [effectiveOn, subject, file] = more as [string, string, string];
    let body: string;
    try {
      body = readFileSync(file, "utf8");
    } catch {
      return say({ ok: false, message: `Can't read ${file}.` });
    }
    const r = await writeNotice(ctx, who, { audience: id, effectiveOn, subject, body });
    return say(r.id ? { ok: true, message: `Saved as ${r.id}. Next: notice show ${r.id}, then notice test ${r.id} <your email>.` } : r);
  }
  const n = isUuid(id) ? await getAnnouncement(ctx, id) : null;
  if (!n || !["show", "test", "send"].includes(step ?? "")) {
    print(isUuid(id) && !n ? "There is no such notice." : USAGE);
    return isUuid(id) && !n ? 1 : 2;
  }
  if (step === "test") return say(await testNotice(ctx, n.id, who, more[0] ?? ""));
  if (step === "send") return say(await sendNotice(ctx, n.id, who, more.join(" ")));
  const mail = announcementEmail(ctx, n, "Maria");
  const count = (await waitingFor(ctx, n)).length;
  print(`To: ${AUDIENCES[n.audience]}`);
  print(`Subject: ${mail.subject}`);
  print("");
  print(mail.text);
  print("");
  print(n.sent_at ? `Sent ${when(n.sent_at)} by ${n.sent_by}.` : n.tested_at ? `Tested ${when(n.tested_at)}.` : "Not tested yet.");
  if (n.sent_at) {
    const p = await progress(ctx, n.id);
    print(`${p.sent} sent, ${p.waiting} waiting, ${p.left} left before it went, ${p.unreached.length} not reached.`);
    for (const u of p.unreached) print(`  - ${u.name}, ${u.email}: ${u.why} (${u.account_id})`);
  }
  const problem = sendProblem(ctx, n, count);
  print(problem ?? `To send it to ${people(count)}: notice send ${n.id} ${confirmWords(count)}`);
  return 0;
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
  print(`Worker last checked in: ${seen === null ? "never" : `${seen}s ago`}. Five minute round last ran: ${when(o.lastTick)}`);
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
  for (const b of blockers(a, now, { cancelsUnfinished: cancelsUnfinished(ctx) })) print(`  - ${b}`);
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
  // laptop needs no other key and can't text, post or charge anything. The rest only decides what is shown.
  const shown = ["DATABASE_SSL", "BACKUP_PUBLIC_KEY", "API_CONTENT_RETENTION_DAYS", "UNFINISHED_SETUP", "TRIAL_DAYS", "OPERATOR_EMAILS", "PUBLIC_BASE_URL", "SUPPORT_EMAIL", "SUPPORT_HOURS_TEXT", "COMPANY_NAME", "COMPANY_POSTAL_ADDRESS"];
  const config = loadConfig({ DATABASE_URL: url, ...Object.fromEntries(shown.map((k) => [k, process.env[k]])), ADAPTER_MODE: "mock" });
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
