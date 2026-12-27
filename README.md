# Profile Pilot

Profile Pilot looks after a local business's Google Business Profile by text. This repo is the MVP of the **Pilot tier ($24 a month)**:

- **Review replies by text.** A new review triggers a Google Pub/Sub notification; an LLM drafts a reply and texts it to the owner. `YES` posts the draft, `SKIP` (or "skip it", "no thanks", "don't post it") drops it, and any other text is read back and posted as written on `YES`. No answer in 48 hours quietly drops it (reading back the owner's own wording starts a fresh 48 hours). After posting we watch Google's moderation for about a day; if Google rejects the reply, the owner is asked for new wording, and told straight away if another draft is waiting on them. One draft waits on the owner at a time; the rest queue. Drafts are texted between 8 a.m. and 9 p.m. the owner's time; one that arrives at night waits for the morning. Google's review list is paged, so a review is never missed behind recently edited ones, and a reviewer's edit keeps the owner's own wording if they sent one.
- **Setup ends with a tone check.** After the owner texts YES, they get a welcome and one sample draft written in the voice of their last 10 replies on the profile (every draft uses the same live read of those replies). If a review is still unanswered, the sample is a real draft they can post with YES; if every review has a reply, the sample is for the newest one and nothing is posted.
- **First two weeks.** Day 3: if reviews came in since setup, a text saying how many and how many replies went up; if not, a nudge to text a first job photo. Day 12 (two days before the trial ends, never at night): the trial-ending text with replies and photos posted so far and how to cancel.
- **Auto-replies (optional).** A box on the consent screen, or `AUTO ON` / `AUTO OFF` by text: 4 and 5 star reviews with no written comment get a short thank-you straight away, and the owner is texted what was posted. Everything else still waits for `YES`.
- **Job photos.** A photo texted to the line is checked against Google's limits, stored, added to the profile's gallery and posted as a local post with a short caption. The owner gets the caption and a link back. Words texted on their own just after a photo become its caption (the photo waits a minute for them). Neither the gallery photo nor the post is made twice, even if Google's response is lost: before trying again we look for the one the last attempt may have made.
- **Owner tools by text.** `LINK` sends the owner's Google review link and a text to forward, `closed Friday` changes special hours after a YES, and a daily check tells them when something on the profile changed or Google stopped showing it. See "Owner tools" below.
- **Monday summary** by text and email, from the Business Profile Performance API (call taps, website clicks, direction requests, new reviews).
- **One shared texting line** for all customers. Texts are matched to an account by the owner's mobile; texts from anyone else get no reply.
- **Email copies** of every text sent to the owner.
- **Sign-up by emailed link.** The sign-up form always answers "check your email", whether or not the mobile number already has an account, and does the same work either way (the email goes from a job). A new number gets a link to confirm the email typed; that link is the way into setup. A number whose sign-up was never confirmed is replaced by the new one. Any other existing account gets a one-time sign-in link at the email already on file, never the one typed. Rate limits: 5 sign-ups an hour per network, 3 a day per number, 3 emails a day per account. With mock email, `/dev/outbox` shows what was sent.
- **Stripe trial and billing** (14 days, then $24 a month or $240 a year; Checkout and the customer portal). One trial per mobile, email, Google account and profile. An abandoned checkout gets one reminder email.
- **Billing holds.** A card dispute (`charge.dispute.created`) stops all drafting and posting for the account, as if it were unpaid, and alerts us; the owner isn't texted (the cardholder may not be them), but the history page and any text they send explain the hold. When every dispute on the account closes as `won` or `warning_closed`, work resumes. A `lost` (or `prevented`) dispute keeps the hold until a person clears `accounts.disputed_at` or cancels the account. A subscription with Stripe's `pause_collection` set is held the same way: the owner gets one text when it pauses and one when it resumes, and reviews that came in meanwhile are picked up on resume.
- **A basic history page** of what was texted and posted.
- **Google's notices.** Every page's footer says that Google Business Profile is free from Google and that Profile Pilot isn't affiliated with Google; the consent screen repeats it beside the two checkboxes (posting and replying, and the separate auto-reply opt-in).

Out of scope for now (missed calls are on the `calls-tier` branch): multiple profiles, review-request texts, a dashboard.

## Running it locally

Needs Node 22.

```sh
npm install
npm test            # full suite on in-process Postgres, all services mocked
npm run simulate    # prints a walk-through of the texts an owner would get
npm run dev         # web app on http://localhost:3000 with mocks
```

With `ADAPTER_MODE=mock` (the default) nothing leaves your machine: Google, Telnyx, Postmark, S3, Anthropic and Stripe are all in-memory mocks, and with no `DATABASE_URL` the app uses PGlite. In dev, Stripe Checkout is replaced by `/dev/mock-checkout` and Google sign-in redirects straight back.

## How it's built

- One TypeScript service (Fastify) that serves the web pages and webhooks and runs the job worker. Set `RUN_WORKER=false` to run web-only instances, and start with `--worker-only` to run just the worker.
- A change and the text that announces it commit in one transaction (`inTx` in `src/context.ts`): a reply or photo marked posted, a STOP, an approval and the job that posts it, a lost Google connection, a billing pause. A crash leaves both or neither, and a retry can't send the text twice. Texts sent by jobs that have no such state change (the trial reminder, day-3 check-in, nudges, welcome) carry a once-only key instead.
- Postgres for everything, including the job queue (`jobs` table, `FOR UPDATE SKIP LOCKED`, lock tokens and heartbeats, retries with backoff up to an hour, dedupe keys). Migrations run on start under an advisory lock, in one transaction, or with `npm run migrate`.
- Each outside service sits behind an interface in `src/adapters/types.ts`, with a mock and a live version. Switch them one at a time with `GOOGLE_MODE`, `SMS_MODE`, `EMAIL_MODE`, `STORAGE_MODE`, `LLM_MODE` and `BILLING_MODE`. A live mode refuses to start without its keys.

```
src/adapters   mock and live clients for each service
src/services   reviews, photos, summary, onboarding, billing, inbound texts, offboarding
src/queue      job queue and worker (scheduler tick every 5 minutes)
src/web        pages, webhooks, sessions
test           vitest suites
scripts        simulate.ts
```

## Operations

- `/healthz` says the process is up. `/readyz` is the health check for the host: it fails when the database is unreachable or a due job has waited more than 15 minutes (worker down or far behind).
- Logs are one JSON object per line. Request logs leave out query strings, and texts are logged with masked phone numbers.
- Alerts go to `ALERT_WEBHOOK_URL` (any Slack-style incoming webhook) when a job that matters gives up (offboarding, posting a reply or photo, delivering a text, the daily purge), an account hits the daily text cap (40), or a duplicate Stripe subscription is cancelled. With no URL they are logged.
- The app refuses to start in production with any mock adapter, a non-https `PUBLIC_BASE_URL`, or a weak encryption key or session secret.
- `render.yaml` and the `Dockerfile` describe a web service and a worker sharing one Postgres. Nothing has been deployed.

## Data rules

- Google refresh and access tokens are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`).
- Content from Google's APIs (review text, reviewer names, metrics) is kept no longer than 30 days: the `api_content` table is purged daily, texts that quoted it are redacted, and stored photos are deleted. Performance numbers are fetched when the summary is sent and not stored.
- Texting `STOP` or `CANCEL` stops all texts at once and closes the account 3 days later (`STOP_GRACE_DAYS`); texting `START` before then undoes it. Cancelling on the web, or the Stripe subscription ending, closes it straight away. A daily check queues any due closing that gave up again, and alerts a person if one is still unfinished 4 business days after the request (Google's limit is 7). Closing turns off Google notifications, revokes the Google token, cancels Stripe, and deletes stored photos, review text and drafts.
- Sign-ups that never start a trial are deleted after 7 days. Nothing is texted and Google can't be connected until a card is on file. To allow one trial each, closing keeps keyed hashes (not the values) of the mobile, email, Google account and profile. Finished jobs are kept 30 days, failed ones 90.

## Launch checklist

In order. Details for each account are in the next section.

1. Confirm a Google Business Profile you manage that has been verified for 60+ days and lists a website, or have a trade business add you as a manager.
2. Create the Google Cloud project, the OAuth client and consent screen, and send the Basic API Access request.
3. Check that an outside Google account can finish sign-in with the `business.manage` scope.
4. Buy the domain for `PUBLIC_BASE_URL` and the sending email.
5. Get a lawyer's read of the terms and privacy pages and the sign-up text disclosure.
6. Create the Telnyx account, register the 10DLC brand (needs your EIN) and the Mixed campaign, buy the texting number and set up the messaging profile.
7. Create the Postmark server and verify the sending domain.
8. Create the storage bucket and its access key.
9. Create the Anthropic API key.
10. Create the Stripe product with the $24 monthly and $240 yearly prices, turn on the customer portal, add the webhook, and set failed payments to cancel after the last retry.
11. Set up the host and managed Postgres, generate `TOKEN_ENCRYPTION_KEY` and `SESSION_SECRET`, and deploy with each `*_MODE=live`.
12. Once Google approves API access: create the Pub/Sub topic and push subscription, and run a full sign-up with your own profile.
13. Add the alert webhook.
14. Line up 5 to 10 trade owners for a free first month.
15. For Pilot + Calls: create the Telnyx Call Control application, buy the test-call number, turn on Number Lookup, create the Deepgram key, add the $39 monthly and $390 yearly Stripe prices, and set `CALLS_TIER_ENABLED=true`.

## Accounts and keys you need to create

None of these exist yet. Each one unlocks one `*_MODE=live`.

1. **Google Cloud project** (one project for all customers)
   - OAuth consent screen and a Web OAuth client. Scopes: `openid email profile` and `https://www.googleapis.com/auth/business.manage`. Redirect URI: `{PUBLIC_BASE_URL}/auth/google/callback`. → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - Apply for **Business Profile API access** (Basic API Access form). Until it's approved, quota is 0 and every call fails.
   - Enable: My Business Account Management, Business Information, Verifications, Notifications, Business Profile Performance, and the v4 My Business API (reviews, media, local posts).
   - A Pub/Sub topic. Grant `mybusiness-api-pubsub@system.gserviceaccount.com` the Publisher role on it. → `GOOGLE_PUBSUB_TOPIC`
   - A push subscription to `{PUBLIC_BASE_URL}/webhooks/google-pubsub` with authentication on, using a service account you create. → `GOOGLE_PUBSUB_SERVICE_ACCOUNT`, and the audience you set → `GOOGLE_PUBSUB_AUDIENCE`
2. **Telnyx**: an account, 10DLC brand and a campaign (Mixed use case, with the opt-in flow from the onboarding page), a number on that campaign, a messaging profile with its webhook at `{PUBLIC_BASE_URL}/webhooks/telnyx`. → `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_FROM_NUMBERS`
3. **Postmark**: a server and a verified sending domain. → `POSTMARK_SERVER_TOKEN`, `EMAIL_FROM`
4. **Object storage**: an S3-compatible bucket (Cloudflare R2 works) and a key that can read and write it. Photos are shared with Google through short-lived signed links. → `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
5. **Anthropic**: an API key. → `ANTHROPIC_API_KEY`. The code defaults to `LLM_MODEL=claude-haiku-5-5`, which fits the spec's per-customer budget.
6. **Stripe**: a product with a $24 monthly price and a $240 yearly price, the customer portal turned on, and a webhook to `{PUBLIC_BASE_URL}/webhooks/stripe` sending `checkout.session.completed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `invoice.payment_failed`, `charge.dispute.created`, `charge.dispute.closed`. Under failed payments, set Stripe to cancel the subscription (or mark it unpaid) after its last retry: the app keeps a past-due account working until Stripe says otherwise. → `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PILOT_MONTHLY`, `STRIPE_PRICE_PILOT_ANNUAL` (optional; without it only monthly is offered), `STRIPE_WEBHOOK_SECRET`
7. **Alerts (optional)**: a Slack incoming webhook or similar. → `ALERT_WEBHOOK_URL`
8. **A lawyer's read of the terms and privacy pages** (`src/web/legal.ts`). The wording is a starting draft, and the 10DLC campaign reviewers will look at both pages and the sign-up disclosure.
9. **A host and Postgres** (any Node host plus managed Postgres). → `DATABASE_URL`, `PUBLIC_BASE_URL`, and generate `TOKEN_ENCRYPTION_KEY` and `SESSION_SECRET` with `openssl rand -base64 32`.

## Owner tools

**LINK** (also "review link", "my link", "QR code"). Two texts to the owner: their own Google review link, and a short message with it to forward from their own phone. We never text a customer. The wording asks for an honest review and tells the owner to ask everyone and offer nothing, because Google bars incentives and asking only happy customers (and the FTC warns about the second). The link is read live from `metadata.newReviewUri` and passed on only if it is https on a Google host. `/card` (signed in, linked from the history page) prints it as a QR code for a business card, an invoice and a van sticker. The encoder is `src/lib/qr.ts`, so there is no package. After a photo post, one line mentions LINK at most once every 30 days, not on the first photo and not to someone who used LINK in that time.

**Hours.** `closed Friday`, `closed Dec 24 to 26`, `open Dec 24 8-12`; `open Friday` on its own goes back to the usual hours. We read the profile, text back the change with real dates, and send it only on YES. The exact question goes into `consent_records` (kind `hours_edit`).

- The whole text has to be a command (`src/lib/hours-parse.ts`), so "Closed deals fast, thanks!" is never one. Anything ambiguous is asked about: today's own weekday, "next Friday", a weekday that doesn't match its date, a date that has just passed, 5 without AM or PM.
- Google replaces the whole list of special hours on an update, so the current list is read again at YES and every other day goes back unchanged. Changes to one profile are posted one at a time.
- Google's limits: special hours need regular hours first, up to 6 closed days in a row, less than 24 hours a day, no overlaps with hours that run past midnight. Each has its own answer.
- An hour after posting (and a day later if Google is still reviewing it) we check that customers see the change, and tell the owner if they don't.

**One YES, two questions.** An hours question and a review draft can both be waiting. YES, NO and SKIP answer the last question we texted. The older one is asked again before it can be answered, a YES that crosses with a newer question gets a "just checking", and each confirmation says what was done and what is still waiting. A text that isn't an answer or a command is the owner's own wording for the review, as before.

**Holidays.** From 10 days before New Year's Day, Memorial Day, July 4, Labor Day, Thanksgiving and Christmas, one text asks whether they're closed: only if that day has no special hours and is a day they normally open, and once per holiday. It waits while a review draft is pending, until 5 days before. `HOLIDAYS OFF` and `HOLIDAYS ON` switch them.

**Profile check.** Once a day per account, at its own minute between 8:30 a.m. and 8 p.m. the owner's time, and straight away on a `GOOGLE_UPDATE` or `VOICE_OF_MERCHANT_UPDATED` notification (in the morning if it comes at night). Name, phone, website, main category, regular hours and open status are compared with the last ones seen, and with what Google shows customers instead (`getGoogleUpdated`). A change has to look the same an hour later before we text about it, except being marked closed. Formatting alone doesn't count, and a value that flips back and forth is told once in 14 days. If Google suspends or disables the profile, wants it verified or calls it a duplicate, the owner is told at once with the next step, and again when it's cleared. We never put a value back: Google's policy bars reverting its changes automatically. The last values are in `api_content` (kind `profile`): rewritten daily, purged after 30 days, deleted on closing.

## Calls tier ($39), behind a flag

Off unless `CALLS_TIER_ENABLED=true`. With it off, the sign-up page offers only Pilot, the call pages and voice webhook return 404, and a Calls price arriving from Stripe is kept as Pilot so nothing is bought.

With it on, sign-up offers Pilot ($24) and Pilot + Calls ($39). Once a Calls owner finishes setup we buy a local voice number in their area code and text them the setup page (also linked from the history page), which shows the forwarding codes for their carrier and places a test call to check it. A forwarded missed call hears a greeting and three short prompts (name, job and address, how urgent); we transcribe the answers, summarise them and text plus email the owner. We never text or call the caller. The greeting says the call is recorded.

Setting up forwarding:

- **Carrier and codes:** the carrier comes from a Telnyx number lookup (its `normalized_carrier`, so AT&T numbers don't read "New Cingular Wireless"). AT&T, T-Mobile, Cricket, Mint, Metro and Google Fi get `**61*number**20#` (no answer, 20 seconds), `**67*number#` (busy) and `**62*number#` (off or no signal), off with `##004#`. Verizon, Visible, Xfinity and Spectrum Mobile get `*71number` (no answer and busy, 3 to 4 rings, ring time fixed), off with `*73`; Verizon can't forward an unreachable phone. An unknown carrier (including Tracfone brands, which ride any network) sees both sets. Boost and Xfinity get a "little conditional forwarding" warning; everyone gets the iPhone Live Voicemail and Pixel Call Screen tips. The owner can pick their carrier on the setup page if the lookup is wrong, and their choice sticks.
- **Test call:** we ring the owner from `CALLS_TEST_FROM_NUMBER`; if it forwards to their line within 3 minutes, forwarding is verified (a forwarded call showing the owner's own number counts too, since some carriers present it). If their phone or voicemail picks up, or nothing arrives in 90 seconds, we text the fix for their carrier. Six tests a day per account.
- **Weekly check that calls arrive:** once a week per line, in the owner's waking hours. A line never verified gets a "finish setup" text from 2 days after it was ready, at most twice (unless calls are already arriving). A verified line with no call and no passing test for `CALLS_QUIET_DAYS` (14) gets one "test it again" text, at most monthly. The check never places a call itself; the text links to the setup page.
- **Within a minute:** after-call jobs and the alert text and email run ahead of everything else in the job queue (`jobs.priority`), and the email is sent alongside the text, not after it. The alert usually lands 10 to 40 seconds after the caller hangs up (we wait up to 30 seconds for a late recording).
- **Monday summary and trial text:** the Monday text shows missed calls caught in the last 7 days and how many left a message (or that forwarding isn't set up yet); the email lists each call. The day-12 trial text counts calls caught.

How calls are handled:

- **Repeat callers and robodialers:** a hang-up from a number we alerted about in the last 15 minutes folds into that alert, a later one says how many times that number called today, and hang-up alerts stop at 15 an hour (they still count in the Monday summary). A caller who leaves a message always gets through. Missed-call alerts have their own daily budget (60), separate from the 40-a-day cap on other texts.
- **Lost webhooks:** if the hangup webhook never arrives, a watchdog ends the call 10 minutes after we answered and the owner is still alerted. A failed recording (`call.recording.error`) moves the caller on to the next question.
- **Numbers are never lost or reused:** every number is written to `voice_numbers` the moment it's bought, so a crash before it's saved reuses it instead of buying another. After a move to Pilot the number is held for 30 days, after a close for 60, because the owner's phone may still forward to it: callers hear a short notice, the owner gets the turn-off code for their carrier (and a reminder, at most weekly, if a call still arrives), and a switch back to Calls reattaches the same number. The daily purge gives numbers back once the hold ends. A number we once had is never given to another customer, even if the carrier offers it again.
- **Retention:** after 30 days we delete recordings (ours and Telnyx's copy, which goes as soon as ours is saved), transcripts, the caller's name, job and summary, and the alert text and email that quoted them. What stays is that a call came in, from which number, and when. Deepgram is asked not to keep audio for model training (`mip_opt_out`).
- **Switching the flag off** stops the tier, but a Calls subscriber is never moved to Pilot by it, so no number is given away.

Accounts it needs on top of the Pilot list: a Telnyx Call Control application (`TELNYX_CONNECTION_ID`, webhook at `{PUBLIC_BASE_URL}/webhooks/telnyx-voice`) and a Telnyx number for test calls (`CALLS_TEST_FROM_NUMBER`), Number Lookup enabled on the Telnyx account (for the carrier), a Deepgram key (`DEEPGRAM_API_KEY`), a $39 monthly Stripe price (`STRIPE_PRICE_CALLS_MONTHLY`), and optionally a $390 yearly price (`STRIPE_PRICE_CALLS_ANNUAL`; without it Pilot + Calls is offered monthly only). Yearly is ten times monthly for both plans. Turn on the portal's plan switching between the two prices if owners should be able to change plans themselves.

## Environment variables

See `.env.example` for the full list with comments. Defaults: `APPROVAL_WINDOW_HOURS=48`, `API_CONTENT_RETENTION_DAYS=30`, `SUMMARY_LOCAL_HOUR=8`, `TRIAL_DAYS=14`.

## To check once live access is granted

Calls tier. Checked against the Telnyx and Deepgram API references in Dec 2026: the `call.recording.error` event, `recording_id` and `recording_urls` on `call.recording.saved` (Telnyx-hosted links last 10 minutes), `DELETE /v2/recordings/{id}`, `record_start` options (`timeout_secs` only counts silence after the caller has spoken and is billed as speech detection), number order statuses (`pending`, `success`, `failure`), `command_id` making a repeated command a no-op, the number lookup's `normalized_carrier`, and Deepgram's `mip_opt_out=true` (it gives up Deepgram's Model Improvement discount: check the per-minute bill). Still marked VERIFY in `src/calls/telnyx-voice.ts`: the speak voice id (`AWS.Polly.Joanna-Neural`, override with `TELNYX_TTS_VOICE`; the old `"female"` only works on the basic service level), a single `filter[features]=voice` on the number search, and the `filter[phone_number]` lookup used to release a number. On a live call, check that a forwarded call keeps the original caller id on the owner's carriers. Subscribe the Call Control application to `call.recording.error` as well as the other call events.


- Fields marked `VERIFY` in `src/adapters/google-live.ts`, notably the 2026 review-reply moderation state, should be checked against a real response.
- The Pub/Sub handler reads `type` and `review` (or `reviewName`) from the notification payload. Confirm the key names against a real notification.
- Performance numbers lag a few days, so the Monday summary covers the 7 days ending 5 days earlier. A metric with a missing day reads "Google is still counting" instead of a wrong comparison.
- Owner tools: that `updateMask=specialHours` with an empty list clears them (undoing the only closure on a profile), that Google accepts past special hours sent back unchanged, and which key names the location in `GOOGLE_UPDATE` and `VOICE_OF_MERCHANT_UPDATED` notifications (we read `location` or `locationName`; without them the daily check still catches the change).
- `TELNYX_MEDIA_HOSTS`: confirm the hosts Telnyx serves texted photos from.
- Turning off notifications when an account closes (`disableNotifications`) is marked `VERIFY`.
- `listMedia` (`src/adapters/google-live.ts`, marked `VERIFY`): a retried photo looks for its gallery copy by the `sourceUrl` Google reports back. If Google doesn't echo it, a retry after a lost response adds the photo a second time (never fewer).
- Stripe dispute events (`src/adapters/stripe.ts`, marked `VERIFY`): a Dispute names its charge but not the customer, so the customer is looked up from the charge.
