import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SETTING_NAMES } from "../src/config.js";
import { databaseAddress } from "../src/preflight/index.js";
import { NOT_CHECKED, strangers } from "../src/preflight/settings.js";
import { check, goodEnv, type World } from "./preflight-world.js";

/** What the founder sees who fills in the settings one evening at a time, and gets some of them wrong. */

describe("the setup check covers every setting", () => {
  it("names each one in src/config.ts somewhere, or says why not", () => {
    const source = readdirSync("src/preflight").map((f) => readFileSync(`src/preflight/${f}`, "utf8")).join("\n");
    const modes = SETTING_NAMES.filter((n) => n.endsWith("_MODE")); // all of them at once, as "Still pretending for"
    expect(SETTING_NAMES.filter((n) => !modes.includes(n) && !(n in NOT_CHECKED) && !new RegExp(`\\b${n}\\b`).test(source))).toEqual([]);
  });

  it("finds nothing to say about the usual numbers", async () => {
    const r = await check();
    expect(r.all.filter((f) => /Changed settings|_DAYS|_HOURS|Error tracking/.test(f.name))).toEqual([]);
  });

  const cases: Array<[string, Record<string, string>, string, RegExp]> = [
    ["Google's words kept too long", { API_CONTENT_RETENTION_DAYS: "90" }, "API_CONTENT_RETENTION_DAYS", /30 days at most/],
    ["callers' words kept too long", { CALL_RECORDING_RETENTION_DAYS: "60" }, "CALL_RECORDING_RETENTION_DAYS", /30 days at most/],
    ["a grace period that isn't in the registered STOP reply", { STOP_GRACE_DAYS: "5" }, "STOP_GRACE_DAYS", /up to 3 days/],
    ["summaries in the night", { SUMMARY_LOCAL_HOUR: "5" }, "SUMMARY_LOCAL_HOUR", /before 8/],
    ["photos refused", { TELNYX_MEDIA_HOSTS: "media.test" }, "TELNYX_MEDIA_HOSTS", /refused/],
    ["a limit below its own warning", { CALLS_MINUTES_MAX: "100" }, "CALLS_MINUTES_MAX", /before we hear/],
    ["too few database connections", { DATABASE_POOL_MAX: "4" }, "DATABASE_POOL_MAX", /wait for each other/],
    ["a trial Stripe refuses", { TRIAL_DAYS: "1000" }, "TRIAL_DAYS", /nobody could check out/],
    ["a Sentry address that isn't one", { SENTRY_DSN: "hello" }, "Error tracking", /isn't a Sentry address/],
    ["a database address that isn't one", { DATABASE_URL: "profile-pilot-db" }, "Connection", /isn't a database address/],
  ];
  it.each(cases)("%s", async (_, env, name, says) => {
    const r = await check((w: World) => Object.assign(w.env, env));
    expect(r.fix.map((f) => f.name)).toEqual([name]);
    expect(r.fix[0]!.text).toMatch(says);
    expect(r.fix[0]!.act).toBeTruthy();
  });

  it("mentions a number that was changed on purpose, without calling it wrong", async () => {
    const r = await check((w) => Object.assign(w.env, { TRIAL_DAYS: "21" }));
    expect(r.fix).toEqual([]);
    expect(r.find("Changed settings")).toMatchObject({ status: "look", text: "TRIAL_DAYS is 21 (usually 14)." });
  });
});

describe("a half-filled .env", () => {
  it("counts the made-up values of .env.example as blank", async () => {
    const example = Object.fromEntries([...readFileSync(".env.example", "utf8").matchAll(/^([A-Z][A-Z0-9_]+)=(.*)$/gm)].map((m) => [m[1]!, m[2]!.replace(/^"|"$/g, "")]));
    const r = await check((w) => ((w.env = example), (w.answers = {}), (w.dns = {})));
    expect(r.fix).toEqual([]);
    expect(r.find("Review notifications")).toMatchObject({ status: "todo" });
    expect(r.find("Review notifications")!.text).toContain("GOOGLE_PUBSUB_TOPIC, GOOGLE_PUBSUB_AUDIENCE, GOOGLE_PUBSUB_SERVICE_ACCOUNT");
    expect(r.find("Changed settings")).toBeUndefined();
  });

  it("names every setting a supplier needs at once, not one evening at a time", async () => {
    const r = await check((w) => ((w.env = {}), (w.answers = {}), (w.dns = {})));
    const said = r.todo.map((f) => f.text).join("\n");
    for (const n of ["TELNYX_MESSAGING_PROFILE_ID", "TELNYX_FROM_NUMBERS", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_PILOT_MONTHLY", "STRIPE_PRICE_PILOT_ANNUAL"]) expect(said, n).toContain(n);
  });

  it("checks the shape of a number and a price before there is a key", async () => {
    const r = await check((w) => ((w.env = { TELNYX_FROM_NUMBERS: "(512) 555-0100", STRIPE_PRICE_PILOT_MONTHLY: "prod_123" }), (w.answers = {})));
    expect(r.fix.map((f) => f.name)).toEqual(["Number (512) 555-0100", "Pilot monthly price"]);
  });

  it("doesn't look up gmail.com's own records", async () => {
    const r = await check((w) => Object.assign(w.env, { EMAIL_FROM: "Pilot <pilot@gmail.com>", SUPPORT_EMAIL: "pilot@gmail.com" }));
    expect(r.all.filter((f) => ["SPF", "Return-Path", "DMARC", "DKIM", "Support mailbox"].includes(f.name))).toEqual([]);
    expect(r.fix.map((f) => f.name)).toContain("From address");
  });
});

describe("wrong values", () => {
  it("says in plain words what a value has to be", async () => {
    const r = await check((w) => Object.assign(w.env, { NODE_ENV: "prodution", ADAPTER_MODE: "Live", DATABASE_SSL: "true", BACKUP_KEEP_DAYS: "60", CALLS_TIER_ENABLED: "yes", SUMMARY_LOCAL_HOUR: "8am", STOP_GRACE_DAYS: "9", PUBLIC_BASE_URL: "pilot-shop.net", ALERT_WEBHOOK_URL: "hooks.slack.com/x" }));
    const said = (n: string) => r.find(n)!.text;
    expect(said("NODE_ENV")).toContain("has to be production");
    expect(said("ADAPTER_MODE")).toContain("live or mock");
    expect(said("DATABASE_SSL")).toContain("On Render it is require");
    expect(said("BACKUP_KEEP_DAYS")).toContain("30 or less");
    expect(said("STOP_GRACE_DAYS")).toContain("7 or less");
    expect(said("CALLS_TIER_ENABLED")).toContain("true or false");
    expect(said("SUMMARY_LOCAL_HOUR")).toContain("a whole number");
    expect(said("PUBLIC_BASE_URL")).toContain("https://yourdomain.com");
    expect(r.all.map((f) => f.text).join("\n")).not.toMatch(/NaN|Invalid|expected|received/);
    // Said once: a value that can't be read isn't "blank" as well.
    expect(r.all.filter((f) => f.text.includes("ALERT_WEBHOOK_URL"))).toEqual([]);
    expect(r.all.filter((f) => f.name === "Public address")).toEqual([]);
  });

  it("knows a misspelled name, and leaves other programs' settings alone", () => {
    const set = (o: Record<string, string>) => strangers({ PATH: "/bin", HOME: "/root", ANTHROPIC_BASE_URL: "x", GOOGLE_CLOUD_PROJECT: "x", RENDER_GIT_COMMIT: "x", ...goodEnv(), ...o });
    expect(set({})).toEqual([]);
    expect(set({ STRIPE_SECRETKEY: "x", OPERATOR_EMAIL: "x", GOOGLE_CLIENTID: "x", STRIPE_PUBLISHABLE_KEY: "x" })).toEqual([
      { name: "STRIPE_SECRETKEY", meant: "STRIPE_SECRET_KEY" },
      { name: "OPERATOR_EMAIL", meant: "OPERATOR_EMAILS" },
      { name: "GOOGLE_CLIENTID", meant: "GOOGLE_CLIENT_ID" },
      { name: "STRIPE_PUBLISHABLE_KEY", meant: undefined },
    ]);
    expect(set({ BACKUP_PRIVATE_KEY: "x" })).toEqual([{ name: "BACKUP_PRIVATE_KEY" }]);
    expect(strangers({ BACKUP_PRIVATE_KEY: "x" })).toEqual([]); // on a laptop, to open a copy
  });

  it("the command says all of it, and survives an address nothing can read", () => {
    const env = { PATH: process.env.PATH, OPERATOR_EMAIL: "founder@pilot-shop.net", DATABASE_URL: "postgres://user:p#ss@host/name", NODE_ENV: "production", BACKUP_PRIVATE_KEY: "secret-half" };
    const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/doctor.ts"], { env, encoding: "utf8", timeout: 60_000 });
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("FIX    OPERATOR_EMAIL: The app doesn't know a setting called OPERATOR_EMAIL. It looks like OPERATOR_EMAILS, which is blank.");
    expect(r.stdout).toContain("FIX    Connection: DATABASE_URL isn't a database address");
    expect(r.stdout).toContain("FIX    BACKUP_PRIVATE_KEY");
    expect(r.stdout).not.toMatch(/p#ss|secret-half/);
    expect(r.status).toBe(1);
  }, 60_000);

  it("reads a database address the way the host writes it", () => {
    expect(databaseAddress("postgres://user:pass@dpg-abc-a/profile_pilot")).toBe(true);
    expect(databaseAddress("postgresql://user:pass@host.test:5432/name?sslmode=require")).toBe(true);
    for (const bad of ["dpg-abc-a", "https://host/name", "postgres://host", "postgres://u:p#x@h/n"]) expect(databaseAddress(bad), bad).toBe(false);
  });
});

describe("where alerts go", () => {
  it("says that email is the only way when there is no webhook, and that nobody hears without an operator", async () => {
    const mail = await check((w) => delete w.env.ALERT_WEBHOOK_URL);
    expect(mail.find("Alerts")).toMatchObject({ status: "look" });
    expect(mail.find("Alerts")!.text).toContain("founder@pilot-shop.net");
    const none = await check((w) => (delete w.env.ALERT_WEBHOOK_URL, delete w.env.OPERATOR_EMAILS));
    expect(none.find("Alerts")).toMatchObject({ status: "todo" });
  });
});

describe("the two documents", () => {
  const docs = ["RUNBOOK.md", "INCIDENT.md"].map((f) => [f, readFileSync(f, "utf8")] as const);
  it("name only settings, commands, scripts and console pages that exist", () => {
    const scripts = (JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> }).scripts;
    const pages = readdirSync("src/web").filter((f) => f.startsWith("operator")).map((f) => readFileSync(`src/web/${f}`, "utf8")).join("\n");
    const other = new Set(["BACKUP_PRIVATE_KEY", "RESTORE_DATABASE_URL", "RESTORE_DATABASE_SSL", "BACKUP_S3_", "STRIPE_PRICE_"]); // the restore command's own, and two families
    for (const [file, text] of docs) {
      for (const [, name] of text.matchAll(/`([A-Z][A-Z0-9]+(?:_[A-Z0-9]*)+)[…`]/g)) expect((SETTING_NAMES as string[]).includes(name!) || other.has(name!), `${file}: ${name}`).toBe(true);
      for (const [, name] of text.matchAll(/npm run ([\w:-]+)/g)) expect(scripts[name!], `${file}: npm run ${name}`).toBeTruthy();
      for (const [, name] of text.matchAll(/node dist\/scripts\/([\w-]+)\.js/g)) expect(readdirSync("scripts"), `${file}: ${name}`).toContain(`${name}.ts`);
      for (const [, path] of text.matchAll(/`(\/ops\/[a-z]+)/g)) expect(pages, `${file}: ${path}`).toContain(`"${path}"`);
    }
  });

  it("have every secret of render.yaml in the table of keys to change", () => {
    const incident = docs[1]![1];
    const secrets = [...readFileSync("render.yaml", "utf8").matchAll(/key: ([A-Z0-9_]*(?:KEY|SECRET|TOKEN|KEY_ID|DSN|WEBHOOK_URL|INVITE_CODE))\b/g)].map((m) => m[1]!);
    expect(secrets.length).toBeGreaterThan(15);
    expect([...new Set(secrets)].filter((n) => !incident.includes(`\`${n}\``))).toEqual([]);
  });
});
