import type { Config } from "../config.js";
import type { Db } from "../db/db.js";
import type { Buckets } from "./storage.js";
import type { Lookups } from "./dns.js";

/**
 * The setup check: is every setting and every supplier account the way the app needs it? One file per supplier.
 *
 * Rules for every check in this folder:
 * - Ask, never change. The one exception is a tiny test file of our own in each storage bucket, deleted again.
 * - A supplier that doesn't answer is "couldn't reach", never "wrong".
 * - No secret in any sentence. runChecks takes them out of everything as a last line of defence, but don't rely on it.
 * - Say what is wrong in plain words, and exactly what to do and where. The reader isn't an engineer.
 */

export type Status =
  | "ok"
  | "fix" // wrong: it would lose a text, charge someone wrongly or break a page
  | "todo" // not set up yet
  | "look"; // can't be told from here, or the supplier didn't answer: how to check by hand

export type Finding = { area: string; name: string; status: Status; text: string; act?: string };

/** setup: accounts are still being made. launch: customers are about to pay, so what is missing or in test mode is wrong. */
export type Stage = "setup" | "launch";

/** What only the web service knows, sent along when the check is started from /ops/setup. */
export type FromWeb = {
  salt: string;
  /** Settings both services share, as fingerprints made by the web service (agree.ts). */
  prints: Record<string, string>;
  /** How the visitor's address arrived with this very request. Counts and names only. */
  address: { header: string | null; headerPresent: boolean; forwarded: number; hops: number };
};

export type CheckInput = {
  config: Config;
  /** Settings whose value can't be read at all, with why. */
  unreadable: Array<{ name: string; why: string }>;
  /** Names that look like a setting of ours and aren't (settings.ts). */
  strangers?: Array<{ name: string; meant?: string }>;
  stage: Stage;
  /** Ask the AI model for one word. The only check that costs anything (a fraction of a cent). */
  askAi: boolean;
  now: Date;
  /** Where this runs: the worker has settings of its own (the ones for database copies). */
  where: "web" | "worker" | "elsewhere";
  db: Db | null;
  fetch: typeof fetch;
  dns: Lookups;
  buckets: Buckets;
  fromWeb?: FromWeb;
};

/** Collects the findings of one supplier. */
export class Area {
  readonly findings: Finding[] = [];
  constructor(
    readonly name: string,
    private stage: Stage,
  ) {}

  ok(name: string, text: string): void {
    this.add(name, "ok", text);
  }
  fix(name: string, text: string, act: string): void {
    this.add(name, "fix", text, act);
  }
  /** Not there yet. On opening day that is as bad as wrong. */
  todo(name: string, text: string, act: string): void {
    this.add(name, this.stage === "launch" ? "fix" : "todo", text, act);
  }
  look(name: string, text: string, act: string): void {
    this.add(name, "look", text, act);
  }
  down(name: string, who: string, why: string): void {
    this.look(name, `Couldn't reach ${who} (${why}), so this isn't checked. That doesn't mean it is wrong.`, `Run this again in a few minutes. If it stays like this, look at ${who}'s status page.`);
  }
  private add(name: string, status: Status, text: string, act?: string): void {
    this.findings.push({ area: this.name, name, status, text, ...(act ? { act } : {}) });
  }
}

export type Check = (i: CheckInput, a: Area) => Promise<void>;
