import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPreview, type Preview } from "../scripts/preview-site.js";

let p: Preview;
beforeAll(async () => {
  p = await buildPreview({ calls: false });
}, 120_000);

/** Just enough of a browser to run the preview's own script: elements by id, a hash, messages. */
function open(script: string) {
  type El = Record<string, any>;
  let byId = new Map<string, El>();
  const handlers: Record<string, (e: unknown) => void> = {};
  const el = (tag: string): El => {
    const attrs = new Map<string, string>();
    const kids = new Map<string, El>();
    const e: El = { tag, attrs, children: [], style: {}, hidden: false, classList: { toggle: () => undefined } };
    e.setAttribute = (k: string, v: string) => void attrs.set(k, v);
    e.addEventListener = () => undefined;
    e.scrollIntoView = () => undefined;
    e.append = (...x: El[]) => void e.children.push(...x);
    e.querySelector = (q: string) => kids.get(q) ?? (kids.set(q, el(q)), kids.get(q));
    if (tag === "iframe") e.contentWindow = {};
    return e;
  };
  const always = new Map([["site-css", el("style")]]);
  const body = el("body");
  Object.defineProperty(body, "innerHTML", {
    get: () => body.markup,
    set: (html: string) => {
      body.markup = html;
      body.children = [];
      byId = new Map([...html.matchAll(/ id="([^"]+)"/g)].map((m) => [m[1]!, el("x")]));
    },
  });
  const document: El = { body, documentElement: el("html"), title: "", createElement: el, getElementById: (id: string) => byId.get(id) ?? always.get(id) ?? null, addEventListener: () => undefined };
  const location = { hash: "" };
  runInNewContext(script, { document, location, addEventListener: (k: string, fn: (e: unknown) => void) => (handlers[k] = fn), scrollTo: () => undefined, decodeURIComponent });
  return {
    document,
    location,
    go: (hash: string) => {
      location.hash = `#${hash}`;
      handlers.hashchange!({});
    },
    frame: () => byId.get("pv-stage")?.children[0] as El | undefined,
    message: (source: unknown, data: unknown) => handlers.message!({ source, data }),
    said: () => body.children.find((c: El) => c.className === "pv-say") as El,
    siteCssOff: () => always.get("site-css")!.disabled as boolean,
  };
}

describe("the preview file", () => {
  it("shows setup, the owner's pages and the console beside the public site", () => {
    const ids = p.app.map((x) => x.id);
    for (const id of ["setup-1", "setup-2", "setup-3", "setup-4", "setup-5", "setup-6", "history", "card", "account", "cancel", "ops", "ops-customer", "ops-notices", "ops-jobs"]) expect(ids).toContain(`app-${id}`);
    expect(new Set(ids).size).toBe(ids.length);
    const body = (id: string) => p.app.find((x) => x.id === `app-${id}`)!.body;
    expect(body("setup-6")).toContain("Check your phone");
    expect(body("setup-6b")).toContain("Turn on texts");
    expect(body("history")).toContain("3 replies posted · 1 photo posted");
    expect(body("ops")).toContain("paying customers");
    expect(body("ops")).not.toContain("The worker looks down");
    expect(body("ops-jobs")).toContain("Lakeshore Gutters");
    expect(body("ops-notice-sent")).toContain("Reach these another way");
    expect(p.html).not.toContain("Pilot + Calls is");
  });

  it("puts something in every frame, locked down and on its own styles", () => {
    const b = open(p.script);
    for (const x of p.app) {
      b.go(x.id);
      const f = b.frame()!;
      expect(f.attrs.get("sandbox"), x.id).toBe("allow-scripts");
      const doc = f.attrs.get("srcdoc") as string;
      expect(doc, x.id).toContain(x.body);
      expect(doc, x.id).toContain(x.style);
      expect(doc.match(/<script/g), x.id).toHaveLength(1);
      expect(x.body.replace(/<[^>]+>/g, "").trim().length, x.id).toBeGreaterThan(150);
      expect(b.siteCssOff()).toBe(true);
    }
    b.go("page-pricing");
    expect(b.siteCssOff()).toBe(false);
    expect(b.document.body.innerHTML).toContain("$24");
  });

  it("has no link or button that leads nowhere", () => {
    const places = new Set([...Object.keys(p.pages), ...p.app.map((x) => x.id), "app"]);
    for (const [id, page] of Object.entries(p.pages)) {
      for (const [, h] of page.markup.matchAll(/href="([^"]*)"/g)) {
        if (/^(?:https:|mailto:)/.test(h!)) continue;
        const to = h!.slice(1);
        expect(h!.startsWith("#") && (places.has(to) || Object.values(p.pages).some((x) => x.ids.includes(to))), `${id}: ${h}`).toBe(true);
      }
    }
    for (const x of p.app) {
      for (const act of Object.values(x.acts)) if (act.go) expect(places, `${x.id} to ${act.go}`).toContain(act.go);
      // Counted here again from the markup, so a control the build missed would show.
      for (const [, h] of x.body.matchAll(/<a\b[^>]*? href="([^"]*)"/g)) if (!h!.startsWith("#")) expect(x.acts, x.id).toHaveProperty([`GET ${h!.replace(/&#39;/g, "'").replace(/&amp;/g, "&")}`]);
      expect(x.body.match(/<button/g)?.length ?? 0, x.id).toBeLessThanOrEqual((x.body.match(/<button[^>]*type="submit"/g)?.length ?? 0) + (x.acts["BUTTON print"] ? 1 : 0));
    }
  });

  it("says what a button would do, and listens only to the page it shows", () => {
    const b = open(p.script);
    b.go("app-cancel");
    b.message({}, { pvPressed: "POST /account/cancel" });
    expect(b.said().hidden).toBe(true);
    b.message(b.frame()!.contentWindow, { pvPressed: "POST /account/cancel" });
    expect(b.said().hidden).toBe(false);
    expect(b.said().querySelector("p").textContent).toBe("In the real app this closes the account and cancels the subscription straight away.");
    expect(b.said().querySelector("a").attrs.get("href")).toBe("#app-closed");
    b.message(b.frame()!.contentWindow, { pvPressed: "GET /history" });
    expect(b.location.hash).toBe("app-history");
    b.message(b.frame()!.contentWindow, { pvTall: 1234 });
    expect(b.frame()!.style.height).toBe("1234px");
  });

  it("loads nothing from anywhere and holds nothing real", () => {
    expect(p.html).not.toMatch(/<(?:script|img|iframe|link)\b[^>]*\b(?:src|href)=\\?["']?(?:https?:)?\/\//);
    expect(p.html).not.toMatch(/url\(\s*["']?https?:|@import/);
    const words = p.app.map((x) => x.body).join("\n");
    for (const [, digits] of words.matchAll(/\(\d{3}\) (\d{3}-\d{4})/g)) expect(digits).toMatch(/^555-01\d\d$/);
    for (const [mail] of words.matchAll(/[\w.+-]+@[\w.-]+\.\w+/g)) expect(mail).toMatch(/@(?:[\w-]+\.)*example(?:\.com)?$/);
    expect(words).not.toMatch(/name="(?:csrf|form_token|t)" value="[^"]+"/);
    expect(words).not.toContain("pilot.test");
  });
});
