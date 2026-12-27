import type { VoicemailStep } from "./types.js";

/** What a caller hears before each question. Also quoted on the public missed-calls page. */
export const CALL_PROMPTS: Record<Exclude<VoicemailStep, "end">, (biz: string) => string> = {
  // The first sentence says the call is recorded, before anything is, for the states that need every party's consent;
  // the second that a machine writes it down. The 911 line is for the few callers in real danger: nobody is listening live.
  name: (biz) =>
    `You've reached ${biz}, and this call is being recorded. We can't pick up right now, so an automated system will write down your message and send it to us. If anyone is in danger, hang up and call 911. After the tone, please say your name.`,
  job: () => "Thanks. After the tone, tell us what you need done and the address.",
  urgency: () => "Last question. After the tone, tell us how urgent this is.",
};
