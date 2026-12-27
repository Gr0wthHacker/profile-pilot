import type { AppContext } from "../context.js";
import { formatUsPhone } from "../lib/phone.js";
import { DAY } from "../lib/time.js";
import { type Account, firstName } from "./accounts.js";
import { trialDaysFor } from "./billing.js";
import { NAME_SQL, type State, STATE_SQL } from "./operator.js";
import { repeatTrial } from "./repeat-trial.js";

/**
 * Who has been at the same setup step for more than a day, with a plain message the operator can send them from their
 * own phone or mail. The app sends nothing: it only suggests the words.
 */
export type Stuck = { account: Account; name: string; state: State; since: Date; message: string };

/** The last step forward we know of. */
const MOVED = `GREATEST(a.created_at, a.email_confirmed_at, a.subscription_started_at, a.setup_moved_at, a.consent_at)`;

export async function stuckInSetup(ctx: AppContext): Promise<Stuck[]> {
  const r = await ctx.db.query<Account & { shown_name: string; state: State; since: Date }>(
    `SELECT * FROM (SELECT a.*, ${NAME_SQL} AS shown_name, ${STATE_SQL} AS state, ${MOVED} AS since FROM accounts a WHERE a.status = 'pending' AND a.sms_opted_out_at IS NULL) s
     WHERE s.state LIKE 'setup%' AND s.since < $1 ORDER BY s.since DESC LIMIT 50`,
    [new Date(ctx.clock.now().getTime() - DAY)],
  );
  const out: Stuck[] = [];
  for (const { shown_name, state, since, ...a } of r.rows) out.push({ account: a as Account, name: shown_name, state, since, message: (await setupMessage(ctx, a as Account, state))! });
  return out;
}

/** What to write to someone at this step. Null when they aren't in setup. */
export async function setupMessage(ctx: AppContext, a: Account, state: State): Promise<string | null> {
  const hi = `Hi ${firstName(a.owner_name)}, `;
  const back = `Pick it up here: ${ctx.config.PUBLIC_BASE_URL}/login`;
  const line = formatUsPhone(a.texting_line);
  switch (state) {
    case "setup_email":
      return `${hi}did the Profile Pilot email with your setup link reach you? It may be in your spam folder. The link works for an hour, and you can get a new one at ${ctx.config.PUBLIC_BASE_URL}/login. If the address was wrong, tell me the right one.`;
    case "setup_card": {
      const days = await trialDaysFor(ctx, a);
      return `${hi}you're one step into setting up Profile Pilot. Next it asks for a card. ${days ? `Nothing is charged for ${days} days, you get an email before anything is, and you can cancel with one text. ` : ""}${back}. Anything you'd like to ask first?`;
    }
    case "setup_google":
      return `${hi}the next step in Profile Pilot is connecting Google. Use the Google account you manage your business profile with. If someone else set the profile up and you're not sure which account that is, tell me and we'll work it out. ${back}`;
    case "setup_location":
      return `${hi}Google is connected, so you only have to pick your business from the list. If it isn't in the list, the profile is under another Google account. Tell me and we'll find it. ${back}`;
    case "setup_consent":
      return (await repeatTrial(ctx, a))
        ? `${hi}Profile Pilot is asking you about your free trial, because your business had one on an earlier account. You haven't been charged. Tell me if it isn't clear, or if you took the business over since. ${back}`
        : `${hi}you're nearly there. The next page asks for your permission to post for you. Review replies still wait for your YES each time, unless you turn on the automatic ones. ${back}`;
    case "setup_texting":
      return a.sms_consent_at
        ? `${hi}there's one step left in Profile Pilot: reply YES to the text from ${line}. If it never came, open ${ctx.config.PUBLIC_BASE_URL}/login and press Text me again, or tell me if your number has changed.`
        : `${hi}there's one step left in Profile Pilot: text START to ${line} from your phone. That turns the texts on, and your first draft follows.`;
    default:
      return null;
  }
}

/** Links that open the operator's own messages or mail with the words in place. */
export const sendLinks = (to: { mobile?: string | null; email?: string | null }, words: string, subject: string): { sms: string | null; mailto: string | null } => ({
  sms: to.mobile ? `sms:${to.mobile}?&body=${encodeURIComponent(words)}` : null,
  mailto: to.email ? `mailto:${encodeURIComponent(to.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(words)}` : null,
});
