import type { VoicemailStep } from "./types.js";

/** What a caller hears before each question. Also quoted on the public missed-calls page. */
export const CALL_PROMPTS: Record<Exclude<VoicemailStep, "end">, (biz: string) => string> = {
  // Saying the call is recorded covers the states that need every party's consent to record.
  name: (biz) => `Thanks for calling ${biz}. Sorry we couldn't pick up. This call is recorded so we can pass your message on. After the tone, please say your name.`,
  job: () => "Thanks. After the tone, tell us what you need done and the address.",
  urgency: () => "Last question. After the tone, tell us how urgent this is.",
};
