import { describe, expect, it } from "vitest";
import { drain } from "../src/queue/worker.js";
import { buildServer } from "../src/web/server.js";
import { createTestEnv } from "./helpers.js";

/** Sign-up can be limited to people with a code: for the first few owners, or to pause new sign-ups. */
async function submit(env: Awaited<ReturnType<typeof createTestEnv>>, extra: Record<string, string>, from = "/start") {
  const app = await buildServer(env.ctx);
  const page = await app.inject({ method: "GET", url: from });
  const cookie = String(page.headers["set-cookie"]).split(";")[0]!;
  const form_token = /name="form_token" value="([^"]+)"/.exec(page.body)![1]!;
  const res = await app.inject({
    method: "POST",
    url: "/signup",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ form_token, owner_name: "Maria Rivera", mobile: "(512) 555-0142", email: "maria@example.com", ...extra }).toString(),
  });
  await app.close();
  await drain(env.ctx);
  return { page, res };
}

describe("sign-up by invitation", () => {
  it("is open to everyone, with no code box, unless a code is set", async () => {
    const t = await createTestEnv();
    const { page, res } = await submit(t, {});
    expect(page.body).not.toContain("Invite code");
    expect(res.statusCode).toBe(200);
  });

  it("asks for the code, refuses a wrong one, and takes one from the invite link", async () => {
    const t = await createTestEnv();
    t.ctx.config.SIGNUP_INVITE_CODE = "PLUMB-7";
    const wrong = await submit(t, { invite: "nope" });
    expect(wrong.res.statusCode).toBe(400);
    expect(wrong.res.body).toMatch(/id="invite"[^>]*aria-invalid="true"/);
    expect((await submit(t, {})).res.statusCode).toBe(400);
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts`)).rowCount).toBe(0);
    expect(t.mocks.email.sent).toHaveLength(0);

    const right = await submit(t, { invite: " plumb-7 " }, "/start?invite=PLUMB-7");
    expect(right.page.body).toMatch(/id="invite"[^>]*value="PLUMB-7"/);
    expect(right.res.statusCode).toBe(200);
    expect((await t.ctx.db.query(`SELECT 1 FROM accounts`)).rowCount).toBe(1);
  });
});
