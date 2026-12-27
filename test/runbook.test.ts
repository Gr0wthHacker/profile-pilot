import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALERT_ON_FAILURE } from "../src/queue/worker.js";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));

/** Every title passed to an alert, with each ${...} as "…". Follows a title built just above the call (const title = a ? "x" : "y"). */
function alertTitles(source: string): string[] {
  const out: string[] = [];
  for (const call of source.matchAll(/(?:alerts\s*\.send|alertOnce)\(/g)) {
    const text = source.slice(call.index).split(";\n")[0]!; // this call only
    let from = /\btitle: ([\s\S]*?)(?:,\s*detail|\}\)|$)/.exec(text)?.[1];
    if (from === undefined && /\btitle\b/.test(text)) from = [...source.slice(0, call.index).matchAll(/const title =([\s\S]*?);\n/g)].at(-1)?.[1];
    for (const m of (from ?? "").matchAll(/"([^"]+)"|`([^`]+)`/g)) out.push((m[1] ?? m[2]!).replace(/\$\{[^}]*\}/g, "…"));
  }
  return out;
}

describe("runbook", () => {
  it("has an entry for every alert the app can send", () => {
    const entries = new Set([...readFileSync("RUNBOOK.md", "utf8").matchAll(/^### (.+)$/gm)].map((m) => m[1]!.trim()));
    const titles = new Set(files("src").flatMap((f) => alertTitles(readFileSync(f, "utf8"))));
    expect(titles.size).toBeGreaterThan(14); // the search above still finds them
    expect([...titles].filter((t) => !entries.has(t))).toEqual([]);
  });

  it("says what to do for every kind of job that alerts when it gives up", () => {
    const text = readFileSync("RUNBOOK.md", "utf8");
    expect([...ALERT_ON_FAILURE].filter((type) => !text.includes(`\`${type}\``))).toEqual([]);
  });
});
