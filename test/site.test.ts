import { isLinkText } from "../src/services/review-link.js";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isNo, isSkip, isStopPhrase, isTapback, isYes } from "../src/lib/replies.js";
import { siteAssets } from "../src/web/site/assets.js";
import { T, TRADES } from "../src/web/site/content.js";
import { buildServer } from "../src/web/server.js";
import { createTestEnv } from "./helpers.js";

const CALLS = { CALLS_TIER_ENABLED: "true", CALLS_TEST_FROM_NUMBER: "+15555550999" };
const PAGES = ["/", "/how-it-works", "/pricing", "/questions", "/reply-to-google-reviews", "/start", "/terms", "/privacy"];

const get = (app: FastifyInstance, url: string, headers: Record<string, string> = {}) => app.inject({ method: "GET", url, headers: { accept: "text/html", ...headers } });
/** What a visitor reads: no tags, scripts or styles. */
const words = (page: string) =>
  page
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

describe("public site", () => {
  let on: FastifyInstance;
  let off: FastifyInstance;
  // A new pair for each test: on a real Postgres server, test/setup.ts drops the databases after every test.
  beforeEach(async () => {
    on = await buildServer((await createTestEnv(CALLS)).ctx);
    off = await buildServer((await createTestEnv()).ctx);
  });
  afterEach(async () => {
    await on.close();
    await off.close();
  });

  it("serves every page with its own title, a description that fits search results, and share tags", async () => {
    const titles = new Set<string>();
    for (const url of [...PAGES, "/missed-calls"]) {
      const res = await get(on, url);
      expect(res.statusCode, url).toBe(200);
      const title = /<title>([^<]+)</.exec(res.body)![1]!;
      expect(titles.has(title), title).toBe(false);
      titles.add(title);
      const description = /<meta name="description" content="([^"]+)"/.exec(res.body)![1]!.replace(/&#39;/g, "'");
      expect(description.length, `${url}: ${description}`).toBeLessThanOrEqual(165);
      expect(res.body).toContain(`<link rel="canonical" href="https://pilot.test${url}">`);
      expect(res.body).toMatch(/og:image" content="https:\/\/pilot\.test\/site\/og\.png\?v=\w+"/);
      expect(res.body.match(/<h1[ >]/g), url).toHaveLength(1);
      for (const [, ld] of res.body.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) expect(JSON.parse(ld!)["@context"]).toBe("https://schema.org");
    }
  });

  it("has no dead links, dead anchors or repeated ids", async () => {
    for (const [app, urls] of [
      [on, [...PAGES, "/missed-calls"]],
      [off, PAGES],
    ] as const) {
      const pages = new Map<string, string>();
      for (const u of urls) pages.set(u, (await get(app, u)).body);
      for (const [url, body] of pages) {
        const ids = [...body.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]!);
        expect(new Set(ids).size, `repeated id on ${url}`).toBe(ids.length);
        for (const [, href] of body.matchAll(/href="([/#][^"]*)"/g)) {
          const [path, hash] = href!.split("#") as [string, string | undefined];
          const target = path === "" ? body : (pages.get(path.split("?")[0]!) ?? null);
          if (target === null) expect((await get(app, path)).statusCode, `${href} on ${url}`).toBeLessThan(400);
          else if (hash) expect(target, `${href} on ${url}`).toContain(` id="${hash}"`);
        }
      }
    }
  });

  it("doesn't mention missed calls or the $39 plan while that plan is switched off", async () => {
    expect((await get(off, "/missed-calls")).statusCode).toBe(404);
    for (const url of PAGES) {
      const page = (await get(off, url)).body;
      expect(words(page), url).not.toMatch(/missed call|Pilot \+ Calls|\$39|\$390|forwarding|voicemail/i);
      expect(page, url).not.toContain("missed-calls");
    }
    expect((await get(off, "/sitemap.xml")).body).not.toContain("missed-calls");
    expect((await get(on, "/sitemap.xml")).body).toContain("https://pilot.test/missed-calls");
  });

  it("offers yearly billing only when Stripe has a yearly price", async () => {
    const t = await createTestEnv(CALLS);
    t.ctx.config.modes.billing = "live"; // no yearly price ids set
    const app = await buildServer(t.ctx);
    const page = words((await get(app, "/pricing")).body);
    expect(page).toContain("$24");
    expect(page).not.toMatch(/\$240|\$390|yearly/i);
    await app.close();
    expect(words((await get(on, "/pricing")).body)).toContain("$240");
  });

  it("keeps the copy free of dashes and marks what's made up", async () => {
    for (const url of [...PAGES, "/missed-calls"]) {
      const res = await get(on, url);
      expect(words(res.body), url).not.toMatch(/[–—]/);
      expect(res.body, url).toContain("Google Business Profile is a free service from Google.");
    }
    const home = words((await get(on, "/")).body);
    expect(home).toContain("The business, customers and reviews are made up");
  });

  it("says what's wrong next to the box it's about, and keeps what was typed", async () => {
    const start = await get(on, "/start");
    const cookie = String(start.headers["set-cookie"]).split(";")[0]!;
    const token = /name="form_token" value="([^"]+)"/.exec(start.body)![1]!;
    const res = await on.inject({
      method: "POST",
      url: "/signup",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ form_token: token, owner_name: 'Maria "M" O&N', mobile: "123", email: "maria@example.com" }).toString(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("<title>Error: Start your free trial");
    expect(res.body).toMatch(/id="mobile"[^>]*aria-invalid="true" aria-describedby="form-error mobile-h" autofocus/);
    expect(res.body.match(/aria-invalid/g)).toHaveLength(1);
    expect(res.body).toContain('value="Maria &quot;M&quot; O&amp;N"');
    expect((await get(on, "/signup")).headers.location).toBe("/start");
  });

  it("never lets a shared cache keep a page with a form token, and compresses pages and files", async () => {
    expect((await get(on, "/")).headers["cache-control"]).toBe("private, no-cache");
    expect((await get(on, "/start")).headers["cache-control"]).toBe("private, no-cache");
    const gz = await get(on, "/pricing", { "accept-encoding": "gzip" });
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gunzipSync(gz.rawPayload).toString()).toContain("How the free trial goes");
    expect((await get(on, "/pricing/")).statusCode).toBe(200);

    const css = /href="(\/site\/site\.css\?v=\w+)"/.exec((await get(on, "/")).body)![1]!;
    const file = await get(on, css);
    expect(file.statusCode).toBe(200);
    expect(file.headers["cache-control"]).toContain("immutable");
    expect((await get(on, "/site/site.css?v=old")).headers["cache-control"]).toBe("public, max-age=300");
    expect((await get(on, "/site/..%2f..%2fpackage.json")).statusCode).toBe(404);
    expect(siteAssets().get("site.css")!.br!.length).toBeLessThan(12_000);
  });
});

describe("the phone demo matches the app", () => {
  const source = ["services/reviews", "services/photos", "services/inbound", "services/summary", "services/hours", "services/review-link", "calls/service"].map((f) => readFileSync(`src/${f}.ts`, "utf8")).join("\n");
  // Words around what gets filled in must appear in the service that really sends them.
  const X = "\u0001";
  const call = { name: X, phone: X, summary: X, urgent: true, job: X, urgency: X };
  const n: [number, string] = [7, "up 7"];
  const texts: Record<string, string> = {
    review: T.review(5, X, X, X),
    posted: T.posted(X),
    skipped: T.skipped,
    readBack: T.readBack(X, X),
    notThat: T.notThat(X),
    photo: T.photo(X),
    idle: T.idle,
    short: T.short,
    reaction: T.reaction,
    help: T.help({ baseUrl: X, supportEmail: X }),
    link: T.link({ baseUrl: X }).replace("https://g.page/r/example/review", X),
    linkForward: T.linkForward(X, X).replace("https://g.page/r/example/review", X),
    hoursAsk: T.hoursAsk.replace("Closed {day}", X) + X + T.hoursDraft,
    hoursDone: T.hoursDone.replace("closed {day}", X).replace("open {short}", X).replace("minutes. ", `minutes.${X}`),
    hoursKept: T.hoursKept,
    hoursNext: T.hoursNext(X),
    autoOn: T.autoOn,
    autoOff: T.autoOff,
    autoReply: T.autoReply(X, X, 5),
    stopped: T.stopped.replace("{d}", X),
    started: T.started,
    missed: T.missed(call),
    week: T.week({ calls: n, clicks: n, directions: n, reviews: 2, rating: "4.8", total: 64, replies: 2, photos: 1, missed: 3, left: 2 }, true),
  };
  for (const [name, text] of Object.entries(texts)) {
    it(name, () => {
      const parts = text
        .split(/ on \u0001|\u0001|\n|\d+(?:\.\d+)?|Dec|up |URGENT\. | from /)
        .map((p) => p.trim().replace(/^[^\w]+|[^\w]+$/g, ""))
        .filter((p) => p.length > 5 && !["replies and", "reviews", "photo", "new reviews", "reply and", "photo posted", "photos posted", "Last"].includes(p));
      expect(parts.length).toBeGreaterThan(0);
      for (const p of parts) expect(source, p).toContain(p);
    });
  }

  it("reads YES, SKIP, NO and the keywords the way the app does", () => {
    const js = readFileSync("public/site/site.js", "utf8");
    const block = /\/\/ answers:start([\s\S]*)\/\/ answers:end/.exec(js)![1]!;
    const readAnswer = new Function(`${block}; return readAnswer;`)() as (t: string) => string;
    const phrases = [
      ..."YES|Yes!|yes, post it|yes please|Yes 👍|👍🏽|✅|k|approve|Sounds good|Looks good, thanks|SKIP|skip please|don’t post it|don't reply|no thank you|pass|No|nope|no way|Thanks for the kind words!|Yes we can fix that Tuesday|Sí|si|¡Sí!|Si, gracias|sí por favor|Si, publícalo|Si necesita algo, llame|Sí señor, fue un placer|si no|No problem, Sam!".split("|"),
    ];
    for (const p of phrases) expect(readAnswer(p), p).toBe(isYes(p) ? "yes" : isSkip(p) ? "skip" : isNo(p) ? "no" : "own");
    for (const w of ["LINK", "review link please", "Send me my link", "QR code"]) expect([readAnswer(w), isLinkText(w)], w).toEqual(["link", true]);
    for (const w of ["CANCEL", "Stop.", "quit", "UNSUBSCRIBE", "end", "stop please", "Stop texting me", "please stop texting me, thanks", "unsubscribe me"]) expect(readAnswer(w), w).toBe("stop");
    for (const w of ["stop please", "Stop texting me", "please stop texting me, thanks", "unsubscribe me"]) expect(isStopPhrase(w), w).toBe(true);
    expect(isTapback("Liked “Reply YES”")).toBe(true);
    expect(["help", "Auto on", "AUTO OFF", "hi", "Liked “Reply YES”", "Stop by any time!", "We asked them to stop sending two trucks"].map(readAnswer)).toEqual(["help", "autoon", "autooff", "short", "tapback", "own", "own"]);
  });

  it("uses drafts and captions the app's own limits allow", () => {
    for (const t of TRADES) {
      for (const r of [t.first, t.second]) expect(r.draft.length, r.draft).toBeLessThanOrEqual(300);
      expect(t.caption.length).toBeLessThanOrEqual(400);
      expect(t.call.summary.length).toBeLessThanOrEqual(160);
      for (const p of [t.call.phone]) expect(p).toMatch(/^\(\d{3}\) 555-01\d\d$/);
    }
  });
});
