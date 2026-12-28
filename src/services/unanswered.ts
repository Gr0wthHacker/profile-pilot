import type { AppContext } from "../context.js";

/**
 * Something an owner texted that the app has no real answer for: "can you change my number on Google?". They get a
 * stock reply at most once a day, so without this nobody would ever know they asked. It is marked on the text
 * itself, and shows under "Needs you" and in the morning email.
 */
export const OWNER_QUESTION = "owner_question";

/** "Thanks!", "ok great", "sounds good": nothing to answer. */
const PLEASANTRY = /^(?:(?:ok(?:ay)?|k|thanks?|thank you|thx|ty|great|good|perfect|cool|nice|awesome|got it|will do|sounds good|all good|no problem|np|yes|yep|no|nope|lol|you too|appreciate (?:it|you)|love it|looks good|so much|very much|a lot|man|guys?|job|work|stuff)[\s.,!]*)+$/i;

export function wantsAnAnswer(text: string): boolean {
  const t = text.trim().replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").trim();
  if (!t || PLEASANTRY.test(t)) return false;
  return t.includes("?") || t.split(/\s+/).length >= 3;
}

/** True when it is a question a person has to answer, now on the operator's list. */
export async function noteQuestion(ctx: AppContext, messageId: string | null, text: string): Promise<boolean> {
  if (!messageId || !wantsAnAnswer(text)) return false;
  await ctx.db.query(`UPDATE messages SET kind = $2 WHERE id = $1 AND kind = 'owner_text'`, [messageId, OWNER_QUESTION]);
  return true;
}
