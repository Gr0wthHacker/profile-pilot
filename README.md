# Profile Pilot

Profile Pilot looks after a local business's Google Business Profile by text. This repo is the MVP of the **Pilot tier ($24 a month)**:

- **Review replies by text.** A new review triggers a Google Pub/Sub notification; an LLM drafts a reply and texts it to the owner. `YES` posts the draft, `SKIP` (or "skip it", "no thanks", "don't post it") drops it, and any other text is read back and posted as written on `YES`. No answer in 48 hours quietly drops it. One draft waits on the owner at a time; the rest queue. Drafts are texted between 8 a.m. and 9 p.m. the owner's time; one that arrives at night waits for the morning. Google's review list is paged, so a review is never missed behind recently edited ones, and a reviewer's edit keeps the owner's own wording if they sent one.
- **Auto-replies (optional).** A box on the consent screen, or `AUTO ON` / `AUTO OFF` by text: 4 and 5 star reviews with no written comment get a short thank-you straight away, and the owner is texted what was posted. Everything else still waits for `YES`.
- **Job photos.** A photo texted to the line is checked against Google's limits, stored, added to the profile's gallery and posted as a local post with a short caption. The owner gets the caption and a link back. Words texted on their own just after a photo become its caption (the photo waits a minute for them). A post is never made twice, even if Google's response is lost.
- **Monday summary** by text and email, from the Business Profile Performance API (call taps, website clicks, direction requests, new reviews).
- **One shared texting line** for all customers. Texts are matched to an account by the owner's mobile; texts from anyone else get no reply.
- **Email copies** of every text sent to the owner.
- **Stripe trial and billing** (14 days, then $24 a month or $240 a year; Checkout and the customer portal). One trial per mobile, email, Google account and profile. An abandoned checkout gets one reminder email.
- **A basic history page** of what was texted and posted.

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
- Texting `STOP` or `CANCEL` stops all texts at once and closes the account 3 days later (`STOP_GRACE_DAYS`); texting `START` before then undoes it. Cancelling on the web, or the Stripe subscription ending, closes it straight away. Closing turns off Google notifications, revokes the Google token, cancels Stripe, and deletes stored photos, review text and drafts.
- Sign-ups that never start a trial are deleted after 7 days. Nothing is texted and Google can't be connected until a card is on file. To allow one trial each, closing keeps keyed hashes (not the values) of the mobile, email, Google account and profile. Finished jobs are kept 30 days, failed ones 90.

## Accounts and keys you need to create

None of these exist yet. Each one unlocks one `*_MODE=live`.

1. **Google Cloud project** (one project for all customers)
   - OAuth consent screen and a Web OAuth client. Scopes: `openid email profile` and `https://www.googleapis.com/auth/business.manage`. Redirect URI: `{PUBLIC_BASE_URL}/auth/google/callback`. → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - Apply for **Business Profile API access** (Basic API Access form). Until it's approved, quota is 0 and every call fails.
   - Enable: My Business Account Management, Business Information, Notifications, Business Profile Performance, and the v4 My Business API (reviews, media, local posts).
   - A Pub/Sub topic. Grant `mybusiness-api-pubsub@system.gserviceaccount.com` the Publisher role on it. → `GOOGLE_PUBSUB_TOPIC`
   - A push subscription to `{PUBLIC_BASE_URL}/webhooks/google-pubsub` with authentication on, using a service account you create. → `GOOGLE_PUBSUB_SERVICE_ACCOUNT`, and the audience you set → `GOOGLE_PUBSUB_AUDIENCE`
2. **Telnyx**: an account, 10DLC brand and a campaign (Mixed use case, with the opt-in flow from the onboarding page), a number on that campaign, a messaging profile with its webhook at `{PUBLIC_BASE_URL}/webhooks/telnyx`. → `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_FROM_NUMBERS`
3. **Postmark**: a server and a verified sending domain. → `POSTMARK_SERVER_TOKEN`, `EMAIL_FROM`
4. **Object storage**: an S3-compatible bucket (Cloudflare R2 works) and a key that can read and write it. Photos are shared with Google through short-lived signed links. → `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
5. **Anthropic**: an API key. → `ANTHROPIC_API_KEY`. The code defaults to `LLM_MODEL=claude-haiku-5-5`, which fits the spec's per-customer budget.
6. **Stripe**: a product with a $24 monthly price and a $240 yearly price, the customer portal turned on, and a webhook to `{PUBLIC_BASE_URL}/webhooks/stripe` sending `checkout.session.completed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `invoice.payment_failed`. Under failed payments, set Stripe to cancel the subscription (or mark it unpaid) after its last retry: the app keeps a past-due account working until Stripe says otherwise. → `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PILOT_MONTHLY`, `STRIPE_PRICE_PILOT_ANNUAL` (optional; without it only monthly is offered), `STRIPE_WEBHOOK_SECRET`
7. **Alerts (optional)**: a Slack incoming webhook or similar. → `ALERT_WEBHOOK_URL`
8. **A lawyer's read of the terms and privacy pages** (`src/web/legal.ts`). The wording is a starting draft, and the 10DLC campaign reviewers will look at both pages and the sign-up disclosure.
9. **A host and Postgres** (any Node host plus managed Postgres). → `DATABASE_URL`, `PUBLIC_BASE_URL`, and generate `TOKEN_ENCRYPTION_KEY` and `SESSION_SECRET` with `openssl rand -base64 32`.

## Calls tier ($39), behind a flag

Off unless `CALLS_TIER_ENABLED=true`. With it off, the sign-up page offers only Pilot, the call pages and voice webhook return 404, and a Calls price arriving from Stripe is kept as Pilot so nothing is bought.

With it on, sign-up offers Pilot ($24) and Pilot + Calls ($39). Once a Calls owner finishes setup we buy a local voice number in their area code and text them the setup page, which shows the forwarding code for their carrier and places a test call to check it. A forwarded missed call hears a greeting and three short prompts (name, job and address, how urgent); we transcribe the answers, summarise them and text plus email the owner. We never text or call the caller. The greeting says the call is recorded.

How calls are handled:

- **Repeat callers and robodialers:** a hang-up from a number we alerted about in the last 15 minutes folds into that alert, a later one says how many times that number called today, and hang-up alerts stop at 15 an hour (they still count in the Monday summary). A caller who leaves a message always gets through. Missed-call alerts have their own daily budget (60), separate from the 40-a-day cap on other texts.
- **Lost webhooks:** if the hangup webhook never arrives, a watchdog ends the call 10 minutes after we answered and the owner is still alerted. A failed recording (`call.recording.error`) moves the caller on to the next question.
- **Numbers are never lost or reused:** every number is written to `voice_numbers` the moment it's bought, so a crash before it's saved reuses it instead of buying another. After a move to Pilot the number is held for 30 days, after a close for 60, because the owner's phone may still forward to it: callers hear a short notice, the owner gets the turn-off code for their carrier (and a reminder, at most weekly, if a call still arrives), and a switch back to Calls reattaches the same number. The daily purge gives numbers back once the hold ends. A number we once had is never given to another customer, even if the carrier offers it again.
- **Retention:** after 30 days we delete recordings (ours and Telnyx's copy, which goes as soon as ours is saved), transcripts, the caller's name, job and summary, and the alert text and email that quoted them. What stays is that a call came in, from which number, and when. Deepgram is asked not to keep audio for model training (`mip_opt_out`).
- **Switching the flag off** stops the tier, but a Calls subscriber is never moved to Pilot by it, so no number is given away.

Accounts it needs on top of the Pilot list: a Telnyx Call Control application (`TELNYX_CONNECTION_ID`, webhook at `{PUBLIC_BASE_URL}/webhooks/telnyx-voice`) and a Telnyx number for test calls (`CALLS_TEST_FROM_NUMBER`), a Deepgram key (`DEEPGRAM_API_KEY`), a $39 monthly Stripe price (`STRIPE_PRICE_CALLS_MONTHLY`), and optionally a $390 yearly price (`STRIPE_PRICE_CALLS_ANNUAL`; without it Pilot + Calls is offered monthly only). Yearly is ten times monthly for both plans. Turn on the portal's plan switching between the two prices if owners should be able to change plans themselves.

## Environment variables

See `.env.example` for the full list with comments. Defaults: `APPROVAL_WINDOW_HOURS=48`, `API_CONTENT_RETENTION_DAYS=30`, `SUMMARY_LOCAL_HOUR=8`, `TRIAL_DAYS=14`.

## To check once live access is granted

Calls tier (marked VERIFY in `src/calls/telnyx-voice.ts`): the `call.recording.error` event name, `recording_id` on `call.recording.saved`, `DELETE /v2/recordings/{id}`, number order statuses (`pending`, `success`, `failure`), that `command_id` makes a repeated command a no-op, and Deepgram's `mip_opt_out` flag. Subscribe the Call Control application to `call.recording.error` as well as the other call events.


- Fields marked `VERIFY` in `src/adapters/google-live.ts`, notably the 2026 review-reply moderation state, should be checked against a real response.
- The Pub/Sub handler reads `type` and `review` (or `reviewName`) from the notification payload. Confirm the key names against a real notification.
- Performance numbers lag a few days, so the Monday summary covers the 7 days ending 5 days earlier. A metric with a missing day reads "Google is still counting" instead of a wrong comparison.
- `TELNYX_MEDIA_HOSTS`: confirm the hosts Telnyx serves texted photos from.
- Turning off notifications when an account closes (`disableNotifications`) is marked `VERIFY`.
