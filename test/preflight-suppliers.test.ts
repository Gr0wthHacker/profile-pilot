import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STRIPE_API_VERSION, STRIPE_EVENTS } from "../src/preflight/stripe.js";
import { check, P, S, SITE, T, type World } from "./preflight-world.js";

/** Change a field deep in one of the good answers. */
function edit(w: World, key: string, change: (body: any) => void): void {
  const a = w.answers[key] as { body: unknown };
  change(a.body);
}
const only = (r: { fix: Array<{ name: string; text: string; act?: string }>; todo: unknown[] }) => {
  expect(r.fix.map((f) => f.name)).toHaveLength(1);
  return r.fix[0]!;
};

describe("a setup with nothing wrong", () => {
  it("finds nothing to fix and asks nobody to change anything", async () => {
    const r = await check();
    expect(r.fix).toEqual([]);
    expect(r.todo).toEqual([]);
    // The only things sent rather than read: a made-up token to Google, and unsigned knocks on our own doors.
    expect(r.w.asked.filter((x) => !x.startsWith("GET ")).sort()).toEqual([
      "POST https://oauth2.googleapis.com/token",
      `POST ${SITE}/webhooks/google-pubsub`,
      `POST ${SITE}/webhooks/postmark`,
      `POST ${SITE}/webhooks/stripe`,
      `POST ${SITE}/webhooks/telnyx`,
    ]);
    expect(r.w.asked.some((x) => x.includes("hooks.chat.test"))).toBe(false);
  });

  it("is still fine for opening day with live keys", async () => {
    const r = await check((w) => {
      w.env.STRIPE_SECRET_KEY = "rk_live_restrictedsecret";
      w.overrides.stage = "launch";
      w.overrides.askAi = true;
    });
    expect(r.fix).toEqual([]);
    expect(r.find("Account")!.status).toBe("ok");
    expect(r.find("A real answer")!.status).toBe("ok");
  });

  it("asks the AI only when told to", async () => {
    expect((await check()).w.asked).not.toContain("POST https://api.anthropic.com/v1/messages");
  });
});

describe("Stripe", () => {
  it("knows the same events and version as the code that reads them", () => {
    const source = readFileSync("src/adapters/stripe.ts", "utf8");
    const handled = [...source.slice(source.indexOf("private toEvent")).matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1]!);
    expect([...STRIPE_EVENTS].sort()).toEqual([...new Set(handled)].sort());
    expect(source).toContain(`apiVersion: "${STRIPE_API_VERSION}"`);
    const readme = readFileSync("README.md", "utf8");
    for (const e of STRIPE_EVENTS) expect(readme).toContain(`\`${e}\``);
    expect(STRIPE_EVENTS).toHaveLength(12); // the number the sentences say
  });

  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a price of the wrong amount", (w) => edit(w, `GET ${S}/prices/price_month`, (b) => (b.unit_amount = 2900)), "Pilot monthly price", /says \$24 every month, but Stripe would charge \$29 every month/],
    ["a yearly amount every month", (w) => edit(w, `GET ${S}/prices/price_year`, (b) => (b.recurring.interval = "month")), "Pilot yearly price", /would charge \$240 every month/],
    ["a price in another currency", (w) => edit(w, `GET ${S}/prices/price_month`, (b) => (b.currency = "cad")), "Pilot monthly price", /24 CAD/],
    ["a price paid once", (w) => edit(w, `GET ${S}/prices/price_month`, (b) => (b.recurring = null)), "Pilot monthly price", /once, not a subscription/],
    ["an archived price", (w) => edit(w, `GET ${S}/prices/price_month`, (b) => (b.active = false)), "Pilot monthly price", /archived/],
    ["an archived product", (w) => edit(w, `GET ${S}/prices/price_month`, (b) => (b.product.active = false)), "Pilot monthly price", /product .* archived/],
    ["a product id instead of a price id", (w) => (w.env.STRIPE_PRICE_PILOT_MONTHLY = "prod_123"), "Pilot monthly price", /isn't a price id/],
    ["a live price with a test key", (w) => (w.answers[`GET ${S}/prices/price_month`] = { status: 404, body: { error: { message: "No such price: 'price_month'; a similar object exists in live mode, but a test mode key was used to make this request." } } }), "Pilot monthly price", /is a live mode price, but the key is a test mode key/],
    ["a webhook on another address", (w) => edit(w, `GET ${S}/webhook_endpoints`, (b) => (b.data[0].url = "https://old.onrender.com/webhooks/stripe")), "Webhook", /no webhook to https:\/\/pilot-shop\.net\/webhooks\/stripe/],
    ["two webhooks on our address", (w) => edit(w, `GET ${S}/webhook_endpoints`, (b) => b.data.push({ ...b.data[0] })), "Webhook", /2 webhooks to the same address/],
    ["a webhook on an older version", (w) => edit(w, `GET ${S}/webhook_endpoints`, (b) => (b.data[0].api_version = "2024-06-20")), "Webhook version", /2024-06-20/],
    ["a webhook that leaves out an event", (w) => edit(w, `GET ${S}/webhook_endpoints`, (b) => (b.data[0].enabled_events = STRIPE_EVENTS.filter((e) => e !== "charge.dispute.created"))), "Webhook events", /charge\.dispute\.created/],
    ["a webhook that is off", (w) => edit(w, `GET ${S}/webhook_endpoints`, (b) => (b.data[0].status = "disabled")), "Webhook", /switched off/],
    ["a portal never set up", (w) => (w.answers[`GET ${S}/billing_portal/configurations`] = { body: { data: [] } }), "Customer portal", /never been set up/],
    ["a portal that cancels at once", (w) => edit(w, `GET ${S}/billing_portal/configurations`, (b) => (b.data[0].features.subscription_cancel.mode = "immediately")), "Customer portal", /needs a change/],
    ["a portal that changes the email", (w) => edit(w, `GET ${S}/billing_portal/configurations`, (b) => (b.data[0].features.customer_update.allowed_updates = ["email"])), "Customer portal", /needs a change/],
    ["the publishable key", (w) => (w.env.STRIPE_SECRET_KEY = "pk_test_123"), "Key", /publishable/],
    ["a restricted key that can't read charges", (w) => ((w.env.STRIPE_SECRET_KEY = "rk_test_restricted"), (w.answers[`GET ${S}/charges`] = { status: 403, body: {} })), "Permissions", /may not read Charges/],
    ["tax on without a registration", (w) => ((w.env.BILLING_AUTOMATIC_TAX = "true"), (w.answers[`GET ${S}/tax/registrations`] = { body: { data: [] } })), "Sales tax", /no tax registration/],
    ["tax on before Stripe Tax is ready", (w) => ((w.env.BILLING_AUTOMATIC_TAX = "true"), (w.answers[`GET ${S}/tax/settings`] = { body: { status: "pending", status_details: { pending: { missing_fields: ["head_office"] } } } })), "Sales tax", /head_office/],
    ["a live account that can't pay out", (w) => ((w.env.STRIPE_SECRET_KEY = "sk_live_1234567890"), edit(w, `GET ${S}/account`, (b) => (b.payouts_enabled = false))), "Account", /pay out to your bank/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const f = only(await check(breakIt));
    expect(f.name).toBe(name);
    expect(f.text).toMatch(says);
    expect(f.act).toBeTruthy();
  });

  it("stops at a refused key instead of calling everything wrong", async () => {
    const r = await check((w) => {
      for (const k of Object.keys(w.answers)) if (k.includes("api.stripe.com")) w.answers[k] = { status: 401, body: { error: { message: "Invalid API Key provided: sk_test_********t123" } } };
    });
    expect(only(r)).toMatchObject({ area: "Stripe (payments)", name: "Key" });
  });

  it("checks the Calls prices only while that plan is on", async () => {
    const wrong = (w: World) => edit(w, `GET ${S}/prices/price_calls`, (b) => (b.unit_amount = 3500));
    expect((await check((w) => ((w.env.STRIPE_PRICE_CALLS_MONTHLY = "price_calls"), wrong(w)))).fix).toEqual([]);
    const r = await check((w) => {
      Object.assign(w.env, { CALLS_TIER_ENABLED: "true", STRIPE_PRICE_CALLS_MONTHLY: "price_calls", STRIPE_PRICE_CALLS_ANNUAL: "price_calls_year", TELNYX_CONNECTION_ID: "app-1", CALLS_TEST_FROM_NUMBER: "+15125550111", DEEPGRAM_API_KEY: "deepgram-secret" });
      wrong(w);
    });
    expect(only(r).name).toBe("Pilot + Calls monthly price");
    expect(r.find("Call application")!.status).toBe("ok");
    expect(r.find("Test call number")!.status).toBe("ok");
  });

  it("counts a test key as wrong only when about to open", async () => {
    expect((await check()).find("Mode")!.status).toBe("ok");
    expect((await check((w) => (w.overrides.stage = "launch"))).find("Mode")!.status).toBe("fix");
  });
});

describe("Telnyx", () => {
  const profile = `GET ${T}/messaging_profiles/4001-profile`;
  const rules = `${profile}/autoresp_configs`;
  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a refused key", (w) => (w.answers[`GET ${T}/balance`] = { status: 401, body: {} }), "Key", /refuses the key/],
    ["almost no money", (w) => edit(w, `GET ${T}/balance`, (b) => (b.data.available_credit = "3.10")), "Balance", /Only \$3\.10 left/],
    ["an API key pasted as the public key", (w) => (w.env.TELNYX_PUBLIC_KEY = "KEY0123456789ABCDEF_x"), "Public key", /isn't a Telnyx public key/],
    ["a profile id that isn't there", (w) => (w.env.TELNYX_MESSAGING_PROFILE_ID = "nope"), "Messaging profile", /no messaging profile/],
    ["a webhook on version 1 with no failover", (w) => edit(w, profile, (b) => ((b.data.webhook_api_version = "1"), (b.data.webhook_failover_url = null))), "Profile webhook", /failover URL is empty, the webhook API version isn't 2/],
    ["AI opt-out detection", (w) => edit(w, profile, (b) => (b.data.features.ai_opt_out_detection_enabled = true)), "AI opt-out detection", /unsubscribe an owner/],
    ["redaction that blanks what we get", (w) => edit(w, profile, (b) => Object.assign(b.data, { redaction_enabled: true, redaction_level: 2 })), "Message redaction", /level 2/],
    ["a profile that may only text Canada", (w) => edit(w, profile, (b) => (b.data.whitelisted_destinations = ["CA"])), "Where it may text", /US numbers/],
    ["no STOP rule", (w) => edit(w, rules, (b) => b.data.shift()), "STOP", /no rule for STOP/],
    ["a STOP rule that leaves out a word", (w) => edit(w, rules, (b) => (b.data[0].keywords = b.data[0].keywords.filter((k: string) => k !== "REVOKE"))), "STOP", /leaves out REVOKE/],
    ["a STOP reply in other words", (w) => edit(w, rules, (b) => (b.data[0].resp_text = "You are unsubscribed.")), "STOP", /word for word/],
    ["a US rule that wins over the right one", (w) => edit(w, rules, (b) => b.data.push({ op: "start", country_code: "US", keywords: ["START", "UNSTOP"], resp_text: "Hi" })), "START", /word for word/],
    ["SKIP in the STOP rule", (w) => edit(w, rules, (b) => (b.data[0].keywords = [...b.data[0].keywords, "skip"])), "Extra STOP words", /SKIP would unsubscribe/],
    ["YES in the START rule", (w) => edit(w, rules, (b) => b.data[1].keywords.push("YES")), "YES", /approve replies/],
    ["a HELP rule", (w) => edit(w, rules, (b) => b.data.push({ op: "info", country_code: "*", keywords: ["HELP"], resp_text: "x" })), "HELP", /two answers/],
    ["a number written with dashes", (w) => (w.env.TELNYX_FROM_NUMBERS = "512-555-0100"), "Number 512-555-0100", /written as \+1/],
    ["a number that isn't ours", (w) => (w.answers[`GET ${T}/phone_numbers`] = { body: { data: [] } }), "Number +15125550100", /isn't in the Telnyx account/],
    ["a number without texting", (w) => edit(w, `GET ${T}/phone_numbers/99/messaging`, (b) => (b.data.features.sms = null)), "Number +15125550100", /can't send texts/],
    ["a number on another profile", (w) => edit(w, `GET ${T}/phone_numbers/99/messaging`, (b) => (b.data.messaging_profile_id = null)), "Number +15125550100", /on no messaging profile/],
    ["a campaign that was turned down", (w) => edit(w, `GET ${T}/10dlc/campaign/camp-1`, (b) => Object.assign(b, { campaignStatus: "MNO_REJECTED", failureReasons: "Website doesn't open" })), "Number +15125550100, campaign", /MNO_REJECTED\): Website doesn't open/],
    ["a campaign that says there are no links", (w) => edit(w, `GET ${T}/10dlc/campaign/camp-1`, (b) => (b.embeddedLink = false)), "Number +15125550100, campaign, content", /no links/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const f = only(await check(breakIt));
    expect(f.name).toBe(name);
    expect(f.text).toMatch(says);
  });

  it("a campaign still under review is something to wait for, not a mistake", async () => {
    const r = await check((w) => edit(w, `GET ${T}/10dlc/campaign/camp-1`, (b) => (b.campaignStatus = "MNO_PENDING")));
    expect(r.fix).toEqual([]);
    expect(r.todo.map((f) => f.name)).toEqual(["Number +15125550100, campaign"]);
    const none = await check((w) => delete w.answers[`GET ${T}/10dlc/phone_number_campaigns/%2B15125550100`]);
    expect(none.todo[0]!.text).toMatch(/isn't on an approved campaign yet/);
  });

  it("a campaign state it doesn't know is left to a person", async () => {
    const r = await check((w) => edit(w, `GET ${T}/10dlc/campaign/camp-1`, (b) => (b.campaignStatus = "SOMETHING_NEW")));
    expect([...r.fix, ...r.todo]).toEqual([]);
    expect(r.find("Number +15125550100, campaign")).toMatchObject({ status: "look", text: expect.stringContaining("SOMETHING_NEW") });
  });
});

describe("Postmark", () => {
  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a refused token", (w) => (w.answers[`GET ${P}/server`] = { status: 401, body: { ErrorCode: 10 } }), "Token", /refuses the token/],
    ["a sandbox server", (w) => edit(w, `GET ${P}/server`, (b) => (b.DeliveryType = "Sandbox")), "Token", /delivers none/],
    ["no broadcast stream with that ID", (w) => (w.env.POSTMARK_NOTICES_STREAM = "news"), "Notices stream", /"news"/],
    ["another password in the webhook", (w) => edit(w, `GET ${P}/webhooks`, (b) => (b.Webhooks[0].Url = `https://postmark:oldpassword@pilot-shop.net/webhooks/postmark`)), "Bounce webhook, everyday mail", /isn't POSTMARK_WEBHOOK_SECRET/],
    ["a webhook without complaints", (w) => edit(w, `GET ${P}/webhooks`, (b) => (b.Webhooks[0].Triggers.SpamComplaint.Enabled = false)), "Bounce webhook, everyday mail", /Spam complaint/],
    ["mail from a free address", (w) => (w.env.EMAIL_FROM = "Pilot <pilot@gmail.com>"), "From address", /can't send from gmail\.com/],
    ["a password that breaks the address", (w) => (w.env.POSTMARK_WEBHOOK_SECRET = "p@ss/word"), "Bounce password", /short/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const r = await check(breakIt);
    expect(r.find(name)!.status).toBe("fix");
    expect(r.find(name)!.text).toMatch(says);
  });

  it("reads the password from Postmark's own login fields too", async () => {
    const login = (Password: string) => (w: World) => edit(w, `GET ${P}/webhooks`, (b) => b.Webhooks.forEach((h: any) => Object.assign(h, { Url: `${SITE}/webhooks/postmark`, HttpAuth: { Username: "postmark", Password } })));
    expect((await check(login("bouncepassword0123456789"))).fix).toEqual([]);
    expect((await check(login("other"))).fix).toHaveLength(2);
  });

  it("says a missing webhook is still to do, and how to add it without showing the password", async () => {
    const r = await check((w) => (w.answers[`GET ${P}/webhooks`] = { body: { Webhooks: [] } }));
    expect(r.todo).toHaveLength(2);
    expect(r.todo[0]!.act).toContain("https://postmark:PASSWORD@pilot-shop.net/webhooks/postmark");
  });
});

describe("Google and Anthropic", () => {
  const token = "POST https://oauth2.googleapis.com/token";
  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a wrong client secret", (w) => (w.answers[token] = { status: 401, body: { error: "invalid_client", error_description: "Unauthorized" } }), "Sign-in client", /Google refuses/],
    ["something else as the client id", (w) => (w.env.GOOGLE_CLIENT_ID = "my-project"), "Sign-in client", /isn't a client id/],
    ["a topic without its project", (w) => (w.env.GOOGLE_PUBSUB_TOPIC = "reviews"), "Review notifications", /full topic name/],
    ["an audience that isn't our address", (w) => (w.env.GOOGLE_PUBSUB_AUDIENCE = `${SITE}/webhooks/google-pubsub/`), "Review notifications", /AUDIENCE isn't/],
    ["Google's own sender as our service account", (w) => (w.env.GOOGLE_PUBSUB_SERVICE_ACCOUNT = "mybusiness-api-pubsub@system.gserviceaccount.com"), "Review notifications", /Google's own sender/],
    ["a refused Anthropic key", (w) => (w.answers["GET https://api.anthropic.com/v1/models/claude-haiku-5-5"] = { status: 401 }), "Key", /Anthropic refuses/],
    ["a model that doesn't exist", (w) => (w.env.LLM_MODEL = "claude-tiny-9"), "Model", /claude-tiny-9/],
    ["an Anthropic account with no credit", (w) => ((w.overrides.askAi = true), (w.answers["POST https://api.anthropic.com/v1/messages"] = { status: 400, body: { error: { message: "Your credit balance is too low to access the Anthropic API." } } })), "A real answer", /no credit left/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const f = only(await check(breakIt));
    expect(f.name).toBe(name);
    expect(f.text).toMatch(says);
  });
});

describe("storage", () => {
  const cases: Array<[string, (w: World) => void, string, RegExp]> = [
    ["a bucket name that doesn't exist", (w) => (w.env.S3_BUCKET = "fotos"), "Photo bucket", /no bucket with the name in S3_BUCKET/],
    ["a refused key", (w) => (w.buckets.copies!.fail.put = "SignatureDoesNotMatch"), "Copies bucket", /BACKUP_S3_ACCESS_KEY_ID/],
    ["a read only key", (w) => (w.buckets.photos!.fail.put = "AccessDenied"), "Photo bucket", /may not write/],
    ["a key that can't delete", (w) => (w.buckets.photos!.fail.delete = "AccessDenied"), "Photo bucket", /can't be deleted.*setup-check\//],
    ["a key that can't read", (w) => (w.buckets.photos!.fail.get = "AccessDenied"), "Photo bucket", /not read it back/],
    ["the address with the bucket's name on it", (w) => ((w.env.BACKUP_S3_ENDPOINT = "https://acct.storage.test"), (w.env.S3_ENDPOINT = "https://acct.storage.test/photos")), "Photo bucket", /something after the host name/],
    ["Cloudflare's region without its address", (w) => ((w.env.S3_ENDPOINT = ""), (w.env.BACKUP_S3_ENDPOINT = "https://other.test")), "Photo bucket", /only Cloudflare R2/],
    ["a rule that deletes too soon", (w) => (w.buckets.photos!.rules = [{ prefix: "", days: 7 }]), "Photo bucket, deletion rule", /after 7 days/],
    ["a rule that keeps too long", (w) => (w.buckets.copies!.rules = [{ prefix: "backups/", days: 365 }]), "Copies bucket, deletion rule", /after 365 days/],
    ["a key for copies that isn't one", (w) => (w.env.BACKUP_PUBLIC_KEY = "abc"), "Database copies", /isn't a key/],
  ];
  it.each(cases)("%s", async (_, breakIt, name, says) => {
    const f = only(await check(breakIt));
    expect(f.name).toBe(name);
    expect(f.text).toMatch(says);
  });

  it("notices a bucket anyone can read", async () => {
    const r = await check((w) => {
      const get = new Proxy(w.answers, { get: (t, k: string) => (k.startsWith("GET https://acct.storage.test/photos/setup-check/") ? { body: "file" } : t[k]) });
      w.answers = get;
    });
    expect(only(r).text).toMatch(/Anyone on the internet/);
  });

  it("cleans up after itself and stays out of the folder that may be locked", async () => {
    const { w } = await check();
    for (const b of Object.values(w.buckets)) {
      expect(b.files.size).toBe(0);
      expect(b.written).toHaveLength(1);
      expect(b.written[0]).toMatch(/^setup-check\//);
    }
  });

  it("asks a person about a rule the key may not see, and wants one when there is none", async () => {
    const r = await check((w) => ((w.buckets.photos!.rules = "hidden"), (w.buckets.copies!.rules = [{ prefix: "tmp/", days: 1 }])));
    expect(r.find("Photo bucket, deletion rule")).toMatchObject({ status: "look", act: expect.stringContaining("35 days") });
    expect(r.find("Copies bucket, deletion rule")!.status).toBe("todo");
  });
});

describe("a supplier that is down", () => {
  const hosts: Array<[string, string]> = [["https://api.stripe.com", "Stripe"], ["https://api.telnyx.com", "Telnyx"], ["https://api.postmarkapp.com", "Postmark"], ["https://oauth2.googleapis.com", "Google"], ["https://api.anthropic.com", "Anthropic"]];
  it.each(hosts)("%s: couldn't reach, never wrong", async (host, who) => {
    for (const how of ["down", { status: 503, body: "busy" }, { status: 429, body: {} }] as const) {
      const r = await check((w) => {
        for (const k of Object.keys(w.answers)) if (k.includes(host)) w.answers[k] = how;
      });
      expect(r.fix).toEqual([]);
      expect(r.look.filter((f) => f.text.startsWith(`Couldn't reach ${who}`))).toHaveLength(1);
    }
  });

  it("says the same when it goes away half way", async () => {
    for (const k of [`GET ${S}/webhook_endpoints`, `GET ${S}/billing_portal/configurations`, `GET ${T}/messaging_profiles/4001-profile/autoresp_configs`, `GET ${T}/phone_numbers`, `GET ${T}/10dlc/campaign/camp-1`, `GET ${P}/webhooks`]) {
      const r = await check((w) => (w.answers[k] = "down"));
      expect(r.fix, k).toEqual([]);
      expect(r.look.some((f) => f.text.startsWith("Couldn't reach")), k).toBe(true);
    }
  });

  it("storage and name lookups too", async () => {
    const r = await check((w) => {
      for (const b of Object.values(w.buckets)) b.fail.put = "TimeoutError";
      for (const k of Object.keys(w.dns)) w.dns[k] = "down";
    });
    expect(r.fix).toEqual([]);
    expect(r.find("Photo bucket")!.text).toMatch(/Couldn't reach the storage provider/);
    for (const n of ["The site's name", "Support mailbox", "SPF", "Return-Path", "DMARC"]) expect(r.find(n), n).toMatchObject({ status: "look", text: expect.stringContaining("Can't be checked from here") });
  });

  it("doesn't believe a network where no name exists at all", async () => {
    const r = await check((w) => (w.dns = {}));
    expect(r.fix).toEqual([]);
    expect(r.find("Support mailbox")!.text).toContain("Can't be checked from here");
  });

  it("an answer in a shape nobody expected doesn't stop the rest", async () => {
    const r = await check((w) => {
      for (const k of Object.keys(w.answers)) if (!k.includes("pilot-shop")) w.answers[k] = { body: [null, 7, "x"] };
    });
    expect(r.all.filter((f) => f.area === "The app" && f.status === "ok").length).toBeGreaterThan(5);
    expect(r.all.some((f) => f.name === "The rest")).toBe(false);
  });
});
