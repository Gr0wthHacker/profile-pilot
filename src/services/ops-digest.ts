import type { AppContext } from "../context.js";
import { DAY, localParts, shortDate } from "../lib/time.js";
import { enqueue } from "../queue/queue.js";
import { backupHealth, copyLine } from "./backup.js";
import { reasonLabel, recentFeedback } from "./feedback.js";
import { inviteCounts, listInvites } from "./invite-console.js";
import { type NeedsYou, needsYou, noteFirstPayments, OPERATOR_TZ, operatorDay, overview, scrub, spend, STATES, yesterday } from "./operator.js";

/**
 * The morning email to whoever runs Profile Pilot: 8 AM Eastern, only on days when something needs a person,
 * and every Monday with the week's numbers. No email means nothing to do.
 */

export const DIGEST_HOUR = 8;
/** If the worker was down at 8, the email still goes later that day, but not at night. */
const DIGEST_LAST_HOUR = 20;
const MAX_LINES_PER_SECTION = 10;

const SECTIONS: Array<[NeedsYou["kind"], string]> = [
  ["closing", "Closings near Google's deadline"],
  ["dispute", "Card disputes"],
  ["backup", "Database copies"],
  ["refund", "Refunds"],
  ["question", "Owners who asked something"],
  ["notice", "Notices that didn't arrive"],
  ["job", "Jobs that gave up"],
  ["post", "Not posted to Google"],
  ["text", "Texts not delivered"],
  ["email", "Email addresses that stopped working"],
  ["payment", "Failed payments and ended subscriptions"],
  ["setup", "Stuck in setup"],
  ["feedback", "What owners say"],
  ["google", "Google disconnected"],
];

/** Called by every scheduler tick. */
export async function queueOperatorWork(ctx: AppContext): Promise<void> {
  await noteFirstPayments(ctx);
  const now = ctx.clock.now();
  const { hour } = localParts(now, OPERATOR_TZ);
  if (hour < DIGEST_HOUR || hour >= DIGEST_LAST_HOUR) return;
  const day = operatorDay(now);
  // One job per person, so a failure for one can't send the other a second copy.
  for (const to of ctx.config.operatorEmails) await enqueue(ctx, "ops.digest", { day, to }, { dedupeKey: `ops_digest:${day}:${to}`, reviveFailed: false });
}

export async function sendDigest(ctx: AppContext, to: string, day: string): Promise<void> {
  if (!ctx.config.operatorEmails.includes(to)) return; // taken off the list since
  if (operatorDay(ctx.clock.now()) !== day) return; // yesterday's email is old news; today has its own
  const mail = await buildDigest(ctx);
  if (mail) await ctx.adapters.email.send({ to, ...mail });
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

export async function buildDigest(ctx: AppContext): Promise<{ subject: string; text: string } | null> {
  const now = ctx.clock.now();
  const today = localParts(now, OPERATOR_TZ);
  const monday = today.weekday === 1;
  const all = await needsYou(ctx);
  const news = all.filter((n) => n.daily);
  if (!news.length && !monday) return null;

  // Monday lists everything still open, not only what's new.
  const items = monday ? all : news;
  const base = `${ctx.config.PUBLIC_BASE_URL}/ops`;
  const lines: string[] = [];
  for (const [kind, title] of SECTIONS) {
    const mine = items.filter((i) => i.kind === kind);
    if (!mine.length) continue;
    lines.push(title);
    for (const i of mine.slice(0, MAX_LINES_PER_SECTION)) lines.push(`- ${scrub(i.text)}${i.accountId ? `\n  ${base}/customers/${i.accountId}` : kind === "job" ? `\n  ${base}/jobs` : i.link ? `\n  ${ctx.config.PUBLIC_BASE_URL}${i.link}` : ""}`);
    if (mine.length > MAX_LINES_PER_SECTION) lines.push(`- and ${mine.length - MAX_LINES_PER_SECTION} more\n  ${base}?all=1`);
    lines.push("");
  }
  if (!items.length) lines.push("Nothing needs you today.", "");

  const y = yesterday(now);
  const spent = await spend(ctx, y.from, y.to);
  if (monday) {
    const left = await recentFeedback(ctx, "leaving", new Date(now.getTime() - 7 * DAY));
    if (left.length) lines.push("Why people left this week", ...left.map((x) => `- ${x.name}: ${reasonLabel(x.reason)}${x.answer ? `. "${scrub(x.answer)}"` : ""}`), "");
    const invites = inviteCounts(await listInvites(ctx));
    const o = await overview(ctx);
    const n = (s: string) => o.states.filter((x) => x.state.startsWith(s)).reduce((t, x) => t + x.n, 0);
    lines.push(
      "This week's numbers",
      `- ${usd(o.mrr)} a month from ${n("active")} paying customers${o.mrrOverdue ? `, plus ${usd(o.mrrOverdue)} overdue` : ""}`,
      `- ${n("trialing")} in trial, ${o.trialsEnding.length} ending in the next 7 days`,
      `- ${n("setup")} in setup${setupSteps(o.states)}`,
      ...(invites ? [`- Invites: ${invites}`] : []),
      `- ${o.newCustomers30d} new and ${o.lostCustomers30d} lost in 30 days`,
      `- ${o.trials90d.ended ? `${o.trials90d.paid} of ${o.trials90d.ended} trials that ended in the last 90 days paid${o.trials90d.unfinished ? `, ${o.trials90d.unfinished} never finished setup` : ""}` : "No trials have ended yet"}`,
      `- Estimated spend: ${usd(o.spend30d.total)} in 30 days, ${usd(o.spend30d.perCustomer)} a customer`,
      `- Estimated spend yesterday: ${usd(spent.total)}`,
      `- Last copy of the database outside the host: ${copyLine(await backupHealth(ctx))}`,
      "",
    );
  } else {
    lines.push(`Estimated spend yesterday: ${usd(spent.total)}`, "");
  }
  lines.push(`Console: ${base}`);
  const count = items.length;
  const subject = monday
    ? `Profile Pilot, week of ${shortDate(today)}: ${count ? `${count} to look at` : "all clear"}`
    : `Profile Pilot, ${shortDate(today)}: ${count} to look at`;
  return { subject, text: lines.join("\n") };
}

function setupSteps(states: Array<{ state: keyof typeof STATES; n: number }>): string {
  const parts = states.filter((s) => s.state.startsWith("setup") && s.n).map((s) => `${s.n} ${STATES[s.state].replace("Setup: ", "")}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}
