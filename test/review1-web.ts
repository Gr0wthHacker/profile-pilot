import { buildServer } from "../src/web/server.js";
import { drain, type TestEnv } from "./helpers.js";

/** A browser with a cookie jar, for walking the pages the way an owner does. */
export const field = (body: string, name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(body)?.[1] ?? "";
export const plain = (s: string) => s.replace(/<[^>]+>/g, "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

export async function browser(t: TestEnv) {
  const app = await buildServer(t.ctx);
  const jar = new Map<string, string>();
  const go = async (method: "GET" | "POST", url: string, payload?: Record<string, string>) => {
    const res = await app.inject({
      method,
      url,
      headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(payload ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
      payload: payload ? new URLSearchParams(payload).toString() : undefined,
    });
    for (const c of ([] as string[]).concat((res.headers["set-cookie"] as string | string[] | undefined) ?? [])) jar.set(c.split("=")[0]!, c.split(";")[0]!.split("=").slice(1).join("="));
    return res;
  };
  const follow = async (url: string) => {
    let res = await go("GET", url);
    for (let i = 0; i < 10 && res.statusCode >= 300 && res.statusCode < 400; i++) {
      const u = new URL(String(res.headers.location), "https://pilot.test");
      res = await go("GET", u.pathname + u.search);
    }
    return res;
  };
  return { go, follow, close: () => app.close() };
}

/** The link in the last email, opened and used. */
export async function useLink(t: TestEnv, b: Awaited<ReturnType<typeof browser>>) {
  const link = /resume\?t=(\S+)/.exec(t.mocks.email.sent.at(-1)!.text)![1]!;
  await b.go("POST", "/resume", { t: decodeURIComponent(link) });
}

export async function signIn(t: TestEnv, who = "maria@example.com") {
  const b = await browser(t);
  const form = await b.go("GET", "/login");
  await b.go("POST", "/login", { form_token: field(form.body, "form_token"), who });
  await drain(t.ctx);
  await useLink(t, b);
  return b;
}

/** Sign up, add a card, connect Google and give permission: everything up to the YES by text. */
export async function toTexting(t: TestEnv, ticked: boolean, mobile = "(512) 555-0142") {
  const b = await browser(t);
  const home = await b.go("GET", "/start");
  await b.go("POST", "/signup", { form_token: field(home.body, "form_token"), owner_name: "Maria Rivera", mobile, email: "maria@example.com", ...(ticked ? { sms_consent: "yes" } : {}) });
  await drain(t.ctx);
  await useLink(t, b);
  await b.follow("/onboarding/billing");
  let page = await b.follow("/auth/google/start");
  await b.go("POST", "/onboarding/location", { csrf: field(page.body, "csrf"), location: field(page.body, "location") });
  page = await b.follow("/onboarding");
  await b.go("POST", "/onboarding/consent", { csrf: field(page.body, "csrf"), consent: "yes" });
  await drain(t.ctx);
  return b;
}
