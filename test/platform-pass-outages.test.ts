import { createServer } from "node:http";
import { connect, createServer as createTcp, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { GoogleApiError, LiveGoogle } from "../src/adapters/google-live.js";
import { S3Storage } from "../src/adapters/s3.js";
import { TelnyxSms } from "../src/adapters/telnyx.js";
import { loadConfig } from "../src/config.js";
import { createPgDb } from "../src/db/db.js";
import { isOutage } from "../src/lib/http.js";
import { claim, enqueue } from "../src/queue/queue.js";
import { drain, runOnce } from "../src/queue/worker.js";
import { createActiveAccount, createFreshDatabase, createTestEnv, fakeJpeg, ownerTexts, realPg, type TestEnv, textsTo } from "./helpers.js";

const PUBLIC_KEY = Buffer.alloc(32, 1).toString("base64");
const MIN = 60_000;

/** Let time pass in small steps, running whatever comes due, like the worker would. */
async function pass(t: TestEnv, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.clock.advance(MIN);
    await drain(t.ctx);
  }
}

describe("photos from Telnyx", () => {
  const adapter = (answers: Array<Response>) => {
    const asked: Array<{ url: string; auth: string | null }> = [];
    const f = (async (url: string, init?: RequestInit) => {
      asked.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
      return answers.shift()!;
    }) as unknown as typeof fetch;
    return { sms: new TelnyxSms("KEY_secret", PUBLIC_KEY, undefined, f), asked };
  };
  const to = (location: string) => new Response(null, { status: 302, headers: { location } });

  it("shows our key to Telnyx's own media host, which asks for it, and to no other", async () => {
    const a = adapter([new Response("jpg"), new Response("jpg")]);
    expect((await a.sms.downloadMedia("https://media.telnyx.com/abc/image.jpg")).data.toString()).toBe("jpg");
    await a.sms.downloadMedia("https://s3.amazonaws.com/telnyx/image.jpg?X-Amz-Signature=x");
    expect(a.asked.map((x) => x.auth)).toEqual(["Bearer KEY_secret", null]);
  });

  it("follows one redirect to storage, without the key, and none to anywhere else", async () => {
    const a = adapter([to("https://bucket.s3.amazonaws.com/x.jpg?sig=1"), new Response("jpg")]);
    expect((await a.sms.downloadMedia("https://media.telnyx.com/abc/image.jpg")).data.toString()).toBe("jpg");
    expect(a.asked[1]).toEqual({ url: "https://bucket.s3.amazonaws.com/x.jpg?sig=1", auth: null });
    const b = adapter([to("http://169.254.169.254/latest/meta-data/")]);
    await expect(b.sms.downloadMedia("https://media.telnyx.com/abc/image.jpg")).rejects.toThrow(/Refusing/);
    expect(b.asked).toHaveLength(1);
    const c = adapter([to("https://media.telnyx.com/2"), to("https://media.telnyx.com/3")]);
    await expect(c.sms.downloadMedia("https://media.telnyx.com/1")).rejects.toThrow(/second redirect/);
  });
});

describe("a service that is away for an hour", () => {
  const down = () => new GoogleApiError(500, "backend error", "GET");

  it("an approved reply goes up once Google is back, and the owner hears once that it is waiting", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const r = t.mocks.google.addReview({ reviewerName: "Sam Carter", starRating: 5, comment: "Great work" });
    await enqueue(t.ctx, "review.notification", { accountId: a.id, reviewName: r.name, notificationType: "NEW_REVIEW" });
    await drain(t.ctx);
    const real = t.mocks.google.getReview.bind(t.mocks.google);
    t.mocks.google.getReview = async () => {
      throw down();
    };
    await ownerTexts(t, "yes");
    await pass(t, 70);
    expect(t.mocks.google.replies).toHaveLength(0);
    const waiting = () => textsTo(t).filter((x) => /isn't working right now/.test(x));
    expect(waiting()).toHaveLength(1);
    expect(t.mocks.alerts.sent.filter((x) => /waiting for a service/.test(x.title))).toHaveLength(1);
    t.mocks.google.getReview = real;
    await pass(t, 15);
    expect(t.mocks.google.replies).toHaveLength(1);
    expect(waiting()).toHaveLength(1);
    expect(textsTo(t).at(-1)).toMatch(/Posted your reply to Sam/);
  });

  it("a photo sent during an outage is posted once, not refused after ten minutes", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/a.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    const real = t.mocks.storage.put.bind(t.mocks.storage);
    t.mocks.storage.put = async () => {
      throw Object.assign(new Error("InternalError"), { $metadata: { httpStatusCode: 503 } });
    };
    await ownerTexts(t, "new furnace", { media: [{ url, contentType: "image/jpeg" }] });
    await pass(t, 60);
    expect(textsTo(t).some((x) => /couldn't post that photo/.test(x))).toBe(false);
    t.mocks.storage.put = real;
    await pass(t, 15);
    expect(t.mocks.google.posts).toHaveLength(1);
  });

  it("still gives up, and says so, when the service never comes back", async () => {
    const t = await createTestEnv();
    await createActiveAccount(t);
    const url = "https://media.telnyx.example/b.jpg";
    t.mocks.sms.media.set(url, { data: fakeJpeg(1200, 900), contentType: "image/jpeg" });
    t.mocks.google.createMedia = async () => {
      throw down();
    };
    await ownerTexts(t, "new furnace", { media: [{ url, contentType: "image/jpeg" }] });
    await pass(t, 240);
    expect(textsTo(t).at(-1)).toMatch(/couldn't post that photo/);
    expect(await claim(t.ctx)).toBeNull();
  });

  it("a sign-up link goes out after an hour without Postmark, but isn't sent over and over when it only answers late", async () => {
    for (const [error, waits] of [[new Error("Postmark send failed with 500: "), true], [Object.assign(new Error("timeout"), { name: "TimeoutError" }), false]] as const) {
      const t = await createTestEnv();
      const a = await createActiveAccount(t);
      let tries = 0;
      const real = t.mocks.email.send.bind(t.mocks.email);
      t.mocks.email.send = async () => {
        tries++;
        throw error;
      };
      await enqueue(t.ctx, "account.signup_email", { accountId: a.id, kind: "sign_in" });
      await pass(t, 65);
      if (!waits) expect(tries).toBe(5);
      t.mocks.email.send = real;
      const before = t.mocks.email.sent.length;
      await pass(t, 15);
      expect(t.mocks.email.sent.length - before).toBe(waits ? 1 : 0);
      expect(textsTo(t).some((x) => /isn't working right now/.test(x))).toBe(false);
    }
  });

  it("tells an outage from a refusal", () => {
    const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
    const refusedConnection = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    for (const e of [down(), timeout, refusedConnection, new Error("Media download failed with 502"), Object.assign(new Error("x"), { $metadata: { httpStatusCode: 500 } })]) expect(isOutage(e)).toBe(true);
    for (const e of [new GoogleApiError(400, "bad", "POST"), new GoogleApiError(403, "", "GET"), new TypeError("x is undefined"), new Error("Media download failed with 404"), "text"]) expect(isOutage(e)).toBe(false);
  });

  it("counts a web page sent instead of an answer as Google being away", async () => {
    const google = new LiveGoogle("id", "secret", "topic", (async () => new Response("<html>Sorry</html>", { status: 200 })) as unknown as typeof fetch);
    for (const work of [google.refresh("r"), google.getReview("t", "accounts/1/locations/2/reviews/3")]) {
      const e = await work.then(() => null, (x: unknown) => x);
      expect(isOutage(e)).toBe(true);
      expect((e as Error).message).not.toContain("Sorry");
    }
  });
});

describe("work that never ends", () => {
  it("a job that hangs is let go of and tried again", async () => {
    const t = await createTestEnv();
    const a = await createActiveAccount(t);
    const real = t.mocks.google.listReviews.bind(t.mocks.google);
    t.mocks.google.listReviews = () => new Promise(() => {});
    await enqueue(t.ctx, "review.reconcile", { accountId: a.id });
    expect(await runOnce(t.ctx, { maxRunMs: 50 })).toBe(true);
    const job = () => t.ctx.db.query<{ status: string; last_error: string | null }>(`SELECT status, last_error FROM jobs WHERE type = 'review.reconcile'`);
    expect((await job()).rows[0]).toMatchObject({ status: "queued", last_error: expect.stringContaining("still running") });
    t.mocks.google.listReviews = real;
    await pass(t, 1);
    expect((await job()).rows[0]!.status).toBe("done");
  });

  it("a photo that stops arriving half way ends in an error", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-length": "1000" });
      res.write("half"); // and then nothing, with the connection open
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const s3 = new S3Storage("b", { region: "auto", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, accessKeyId: "a", secretAccessKey: "b" }, 300);
      await expect(s3.get("photos/x.jpg")).rejects.toThrow();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 15_000);

  it.runIf(realPg)("a database that vanishes without a word doesn't hold a query, or its connection, for ever", async () => {
    const real = new URL(await createFreshDatabase());
    let silent = false;
    const sockets: Socket[] = [];
    // Passes everything on, until it doesn't: what a failover looks like from here.
    const between = createTcp((from) => {
      const onward = connect(Number(real.port), real.hostname);
      sockets.push(from, onward);
      for (const [a, b] of [[from, onward], [onward, from]] as const) {
        a.on("data", (d) => void (silent || b.write(d)));
        a.on("error", () => undefined);
        a.on("close", () => b.destroy());
      }
    });
    await new Promise<void>((r) => between.listen(0, "127.0.0.1", r));
    const url = new URL(real);
    url.hostname = "127.0.0.1";
    url.port = String((between.address() as AddressInfo).port);
    const db = createPgDb(url.toString(), { max: 1, answerWithinMs: 300 });
    try {
      await db.query("SELECT 1");
      silent = true;
      await expect(db.query("SELECT 1")).rejects.toThrow(/timeout/i);
      silent = false;
      expect((await db.query("SELECT 1")).rows).toHaveLength(1); // on a new connection
      const started = Date.now();
      const tx = db.tx(async (d) => {
        await d.query("SELECT 1");
        silent = true;
        await d.query("SELECT 1");
      });
      await expect(tx).rejects.toThrow(/timeout/i);
      expect(Date.now() - started).toBeLessThan(550); // the rollback didn't wait a second time
      silent = false;
      expect((await db.query("SELECT 1")).rows).toHaveLength(1);
    } finally {
      await db.close();
      for (const s of sockets) s.destroy();
      between.close();
    }
  });
});

describe("the public address", () => {
  it("works with a slash at the end", () => {
    expect(loadConfig({ PUBLIC_BASE_URL: "https://example.org/" }).PUBLIC_BASE_URL).toBe("https://example.org");
  });
});
