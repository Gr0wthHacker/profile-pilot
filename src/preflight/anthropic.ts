import { ask, at, str } from "./ask.js";
import type { Area, CheckInput } from "./types.js";

export async function checkAnthropic(i: CheckInput, a: Area): Promise<void> {
  const { ANTHROPIC_API_KEY: key, LLM_MODEL: model } = i.config;
  if (!key) return a.todo("Key", "No Anthropic key yet (ANTHROPIC_API_KEY).", "In the Claude Console: API keys, create one. Set a monthly spending limit there too.");
  const headers = { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" };
  const r = await ask(i.fetch, `https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`, { headers });
  if (!r.got) return a.down("Connection", "Anthropic", r.why);
  if (r.status === 401 || r.status === 403) return a.fix("Key", "Anthropic refuses the key in ANTHROPIC_API_KEY.", "In the Claude Console: API keys. Make a new one and paste all of it.");
  if (r.status === 404) return a.fix("Model", `Anthropic has no model called "${model}".`, "Set LLM_MODEL to claude-haiku-5-5.");
  a.ok("Key", `Works, and it may use ${model}.`);

  if (!i.askAi) return a.look("A real answer", "Not tried, because it costs a fraction of a cent. An account with no credit left looks fine until the first review comes in.", "Run this again with the AI question on (npm run doctor -- --ai, or tick the box in /ops/setup).");
  const m = await ask(i.fetch, "https://api.anthropic.com/v1/messages", { method: "POST", headers, body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the one word OK." }] }) });
  if (!m.got) return a.down("A real answer", "Anthropic", m.why);
  if (m.status === 200) return a.ok("A real answer", `${model} answered.`);
  if (/credit balance/i.test(str(at(m.body, "error", "message")))) return a.fix("A real answer", "The Anthropic account has no credit left, so reviews would arrive without a draft.", "In the Claude Console: Billing, add credit and turn on automatic top-up.");
  a.fix("A real answer", `The key is right, but a question got ${m.status} instead of an answer.`, "In the Claude Console: check Billing and the spending limit of this workspace.");
}
