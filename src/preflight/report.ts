import { type Finding, type Status, summary } from "./index.js";

const LABEL: Record<Status, string> = { ok: "fine", fix: "FIX", todo: "to do", look: "look" };

/** The findings for a terminal: one line each, with what to do under it. */
export function report(f: Finding[]): string {
  const out: string[] = [];
  let area = "";
  for (const x of f) {
    if (x.area !== area) out.push("", (area = x.area));
    out.push(`  ${LABEL[x.status].padEnd(6)} ${x.name}: ${x.text}`);
    if (x.act) out.push(`         -> ${x.act}`);
  }
  const fix = f.filter((x) => x.status === "fix");
  return [...out, "", summary(f), ...(fix.length ? ["Start with:", ...fix.map((x) => `  ${x.area}: ${x.name}`)] : [])].join("\n").trimStart();
}
