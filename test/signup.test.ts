import { describe, expect, it } from "vitest";
import { buildServer } from "../src/web/server.js";
import { requireAccount } from "../src/services/accounts.js";
import { createActiveAccount, createTestEnv, drain } from "./helpers.js";

type App = Awaited<ReturnType<typeof buildServer>>;

async function postSignup(app: App, fields: Record<string, string>, ip = "10.0.0.1") {
  const home = await app.inject({ method: "GET", url: "/", remoteAddress: ip });
  const formToken = /name="form_token" value="([^"]+)"/.exec(home.body)?.[1] ?? "";
  const cookie = String(home.headers["set-cookie"] ?? "").split(";")[0];
  return app.inject({
    method: "POST",
    url: "/signup",
    remoteAddress: ip,
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ form_token: formToken, owner_name: "Maria Rivera", ...fields }).toString(),
  });
}

function linkIn(text: string): string {
  return decodeURIComponent(/https:\/\/pilot\.test\/resume\?t=(\S+)/.exec(text)![1]!);
}

async function useLink(app: App, t: string) {
  return app.inject({ method: "POST", url: "/resume", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ t }).toString() });
}

describe("sign-up never says whether a number has an account", () => {
  it("answers a new number and a taken one with the same page, cookies and work, and emails only from a job", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t); // OWNER_MOBILE is taken
    const app = await buildServer(t.ctx);

    const fresh = await postSignup(app, { mobile: "(512) 555-0177", email: "new@example.com" }, "10.0.0.1");
    const taken = await postSignup(app, { mobile: "(512) 555-0142", email: "someone@else.com" }, "10.0.0.2");
    expect(taken.statusCode).toBe(fresh.statusCode);
    // Each page repeats the address its own visitor typed, and differs in nothing else.
    expect(taken.body.replace("someone@else.com", "new@example.com")).toBe(fresh.body);
    expect(taken.body).toContain("Check your email");
    expect(taken.body).not.toContain("already has an account.");
    // Neither signs the browser in, and neither calls an outside service while the visitor waits.
    expect(String(fresh.headers["set-cookie"] ?? "")).not.toContain("pp_session=");
    expect(String(taken.headers["set-cookie"] ?? "")).not.toContain("pp_session=");
    expect(t.mocks.email.sent).toHaveLength(0);
    const jobs = await t.ctx.db.query<{ type: string }>(`SELECT type FROM jobs ORDER BY seq`);
    expect(jobs.rows.map((j) => j.type)).toEqual(["account.signup_email", "account.signup_email"]);

    await drain(t.ctx);
    // The new number's link goes to the address typed; the taken one's goes to the address on the account, never the one typed.
    expect(t.mocks.email.sent.map((m) => m.to).sort()).toEqual(["maria@example.com", "new@example.com"]);
    expect(t.mocks.email.sent.find((m) => m.to === "someone@else.com")).toBeUndefined();
    await app.close();
  });

  it("emails the owner of a finished account a one-time link back in", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    await postSignup(app, { mobile: "(512) 555-0142", email: "attacker@example.com" });
    await drain(t.ctx);
    const mail = t.mocks.email.sent.at(-1)!;
    expect(mail.to).toBe("maria@example.com");
    expect(mail.subject).toBe("Profile Pilot: sign in to your account");
    expect(mail.text).toContain("(***) ***-0142");
    const res = await useLink(app, linkIn(mail.text));
    expect(res.statusCode).toBe(302);
    expect(String(res.headers["set-cookie"])).toContain("pp_session=");
    // Nothing about the account changed: same email, still active.
    expect(await requireAccount(t.ctx, a.id)).toMatchObject({ email: "maria@example.com", status: "active" });
    await app.close();
  });

  it("an unconfirmed sign-up is replaced by the next one, so a mistyped email doesn't lock the owner out", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    await postSignup(app, { mobile: "(512) 555-0142", email: "maria@exmaple.com" }, "10.0.0.1");
    await drain(t.ctx);
    const firstLink = linkIn(t.mocks.email.sent.at(-1)!.text);

    await postSignup(app, { mobile: "(512) 555-0142", email: "maria@example.com" }, "10.0.0.2");
    await drain(t.ctx);
    const mail = t.mocks.email.sent.at(-1)!;
    expect(mail.to).toBe("maria@example.com");
    expect(mail.subject).toBe("Profile Pilot: confirm your email");
    expect((await useLink(app, firstLink)).statusCode).toBe(400); // the old link no longer works
    expect((await useLink(app, linkIn(mail.text))).statusCode).toBe(302);

    const rows = await t.ctx.db.query<{ email: string; email_confirmed_at: Date | null }>(`SELECT email, email_confirmed_at FROM accounts`);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.email).toBe("maria@example.com");
    expect(rows.rows[0]!.email_confirmed_at).not.toBeNull();

    // Once confirmed, a later sign-up can't change the email: the link goes to the confirmed address.
    await postSignup(app, { mobile: "(512) 555-0142", email: "other@example.com" }, "10.0.0.3");
    await drain(t.ctx);
    expect(t.mocks.email.sent.at(-1)!.to).toBe("maria@example.com");
    expect((await t.ctx.db.query<{ email: string }>(`SELECT email FROM accounts`)).rows[0]!.email).toBe("maria@example.com");
    await app.close();
  });

  it("an account being closed gets a note, not a link", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    await t.ctx.db.query(`UPDATE accounts SET status = 'cancelled' WHERE id = $1`, [a.id]);
    const app = await buildServer(t.ctx);
    const res = await postSignup(app, { mobile: "(512) 555-0142", email: "maria@example.com" });
    expect(res.body).toContain("Check your email");
    await drain(t.ctx);
    const mail = t.mocks.email.sent.at(-1)!;
    expect(mail.subject).toBe("Profile Pilot: your account is closing");
    expect(mail.text).not.toContain("/resume");
    await app.close();
  });

  it("keeps the per-number limit, and the same answer for a taken number past it", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const app = await buildServer(t.ctx);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await postSignup(app, { mobile: "(512) 555-0142", email: "x@example.com" }, `10.0.1.${i}`)).statusCode);
    const fresh: number[] = [];
    for (let i = 0; i < 4; i++) fresh.push((await postSignup(app, { mobile: "(512) 555-0188", email: "x@example.com" }, `10.0.2.${i}`)).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
    expect(fresh).toEqual(codes);
    await drain(t.ctx);
    // At most three emails a day to the owner, whatever is tried.
    expect(t.mocks.email.sent.filter((m) => m.to === "maria@example.com").length).toBeLessThanOrEqual(3);
    await app.close();
  });

  it("a form error says only what is wrong with the form", async () => {
    const t = await createTestEnv();
    const app = await buildServer(t.ctx);
    const res = await postSignup(app, { mobile: "123", email: "maria@example.com" });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain("Please enter a US mobile number.");
    await app.close();
  });
});

