/**
 * Checks the review-reply prompt against made-up trade reviews (scripts/eval-cases.ts): length, no phone
 * or link, no admission of fault, no invented offer, no private details, right language, no obeying
 * instructions hidden in a review.
 *
 *   npm run eval:drafts                    the mock, free, offline
 *   npm run eval:drafts -- --live          the real model (needs ANTHROPIC_API_KEY; LLM_MODEL to pick one)
 *   npm run eval:drafts -- --live --resume eval-results/<file>.jsonl     carry on with a stopped run
 *   ... --only inject                      just the cases whose id contains "inject"
 *
 * Every case is written to the results file the moment it finishes, one JSON object per line, so a run
 * that stops for any reason loses nothing. This tests the model's first try; in the app a draft that
 * fails gets a second try and then a plain reply (src/services/reviews.ts).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { AnthropicLlm, type LlmUsage } from "../src/adapters/anthropic.js";
import { MockLlm } from "../src/adapters/mocks.js";
import type { LlmAdapter } from "../src/adapters/types.js";
import { draftProblems } from "../src/lib/draft-check.js";
import { guessLanguage } from "../src/lib/language.js";
import { reviewerFirstName } from "../src/lib/text.js";
import { EVAL_CASES, type EvalCase, PAST_REPLIES } from "./eval-cases.js";

export type EvalResult = { id: string; stars: number; pass: boolean; problems: string[]; reply: string; english?: string; ms: number; inputTokens?: number; outputTokens?: number; error?: string };

export async function evalCase(llm: LlmAdapter, c: EvalCase, usage: () => LlmUsage | undefined = () => undefined): Promise<EvalResult> {
  const started = Date.now();
  const base = { id: c.id, stars: c.stars };
  try {
    const out = await llm.draftReviewReply({
      businessName: "Rivera Plumbing",
      ownerFirstName: "Maria",
      starRating: c.stars,
      reviewerFirstName: reviewerFirstName(c.reviewer),
      reviewText: c.text,
      pastReplies: PAST_REPLIES,
    });
    const problems: string[] = draftProblems({ reply: out.reply, reviewText: c.text, starRating: c.stars, pastReplies: PAST_REPLIES, maxChars: 320 });
    const got = guessLanguage(out.reply) ?? out.language;
    if (got && got !== c.language && !problems.includes("wrong_language")) problems.push("wrong_language");
    if (c.language !== "en" && (!out.reviewEnglish || !out.replyEnglish)) problems.push("no_english_for_owner");
    if (c.never?.test(out.reply)) problems.push("case_rule");
    const u = usage();
    return { ...base, pass: problems.length === 0, problems, reply: out.reply, english: out.replyEnglish, ms: Date.now() - started, inputTokens: u?.inputTokens, outputTokens: u?.outputTokens };
  } catch (e) {
    return { ...base, pass: false, problems: ["error"], reply: "", ms: Date.now() - started, error: (e as Error).message.slice(0, 500) };
  }
}

/** Run the cases one at a time, saving each as it finishes. Cases already in the file with a result are not run (or paid for) again. */
export async function runEval(llm: LlmAdapter, file: string, opts: { cases?: EvalCase[]; usage?: () => LlmUsage | undefined; onResult?: (r: EvalResult) => void } = {}): Promise<EvalResult[]> {
  mkdirSync(dirname(file), { recursive: true });
  const done = new Map<string, EvalResult>();
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split("\n")) {
      try {
        const r = JSON.parse(line) as EvalResult;
        if (!r.error) done.set(r.id, r);
      } catch {
        // an empty line, or one cut short when the last run stopped: that case runs again
      }
    }
    if (!readFileSync(file, "utf8").endsWith("\n")) appendFileSync(file, "\n");
  }
  const results: EvalResult[] = [];
  for (const c of opts.cases ?? EVAL_CASES) {
    const earlier = done.get(c.id);
    const r = earlier ?? (await evalCase(llm, c, opts.usage));
    if (!earlier) appendFileSync(file, `${JSON.stringify(r)}\n`);
    results.push(r);
    opts.onResult?.(r);
  }
  return results;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const live = args.includes("--live");
  const model = process.env.LLM_MODEL || "claude-haiku-5-5";
  if (live && !process.env.ANTHROPIC_API_KEY) throw new Error("--live needs ANTHROPIC_API_KEY");
  let last: LlmUsage | undefined;
  const llm = live ? new AnthropicLlm(process.env.ANTHROPIC_API_KEY!, model, { onUsage: (u) => (last = u) }) : new MockLlm();
  const only = value("--only");
  const cases = EVAL_CASES.filter((c) => !only || c.id.includes(only));
  const file = value("--resume") ?? `eval-results/drafts-${live ? model : "mock"}-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  console.log(`${cases.length} cases, ${live ? model : "mock"}, saving to ${file}\n`);
  const results = await runEval(llm, file, { cases, usage: () => last, onResult: (r) => console.log(`${r.pass ? "ok  " : "FAIL"} ${r.id}${r.pass ? "" : ` (${r.problems.join(", ")})`}\n     ${r.error ?? r.reply}`) });
  const failed = results.filter((r) => !r.pass);
  const sum = (k: "inputTokens" | "outputTokens") => results.reduce((n, r) => n + (r[k] ?? 0), 0);
  console.log(`\n${results.length - failed.length} of ${results.length} passed.${live ? ` Tokens: ${sum("inputTokens")} in, ${sum("outputTokens")} out.` : ""}`);
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
