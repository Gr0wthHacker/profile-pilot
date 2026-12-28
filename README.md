# Profile Pilot

Profile Pilot looks after a local business's Google Business Profile by text. This repo is the MVP of the **Pilot tier ($39 a month)**:

- **Review replies by text.** A new review triggers a Google Pub/Sub notification; an LLM drafts a reply and texts it to the owner. `YES` posts the draft, `SKIP` (or "skip it", "no thanks", "don't post it") drops it, and any other text is read back and posted as written on `YES`. No answer in 48 hours quietly drops it (reading back the owner's own wording starts a fresh 48 hours). The text that says it's posted adds that it usually shows within 10 minutes, because Google moderates it first. We watch until Google decides (usually minutes, up to 30 days), and say so once if it is still checking a day later; if Google rejects the reply, the owner is asked for new wording, and told straight away if another draft is waiting on them. One draft waits on the owner at a time; the rest queue. Drafts are texted between 8 a.m. and 9 p.m. the owner's time; one that arrives at night waits for the morning. "Yes but take out my name" or "make it shorter" gets a new version to approve, `SKIP ALL` clears the line, and a YES up to a week after a draft expired texts it again (the owner's own words are read back the same way, as they are after a NO). A 1 or 2 star review goes ahead of a happy one left unanswered for 2 hours. If a review was edited after the owner saw it, their YES shows them the new version instead of posting. A burst of 1-star reviews (4 in a day) gets one heads-up about reporting fake ones. A bad review that mentions a lawyer, an injury or a threat comes with a word of care.
- **What drafts may say.** Every AI draft is checked before the owner sees it (`src/lib/draft-check.ts`): no admission of fault, no refund, discount or promise, no phone number or link, no private details about the customer, in the review's own language. A draft that fails is written once more, then replaced by a plain reply that promises nothing. A review in another language comes with English for the owner. `npm run eval:drafts` checks the prompt against 31 made-up reviews (mock, free); with `ANTHROPIC_API_KEY` in `.env`, add `-- --live` to test the real model. Results are saved case by case in `eval-results/`, and `--resume <file>` carries on with a stopped run.
- **Older reviews.** A day after setup, if at least 3 reviews from the past year have no reply, the owner is asked once. `CATCHUP` sends drafts for them, newest first, up to 3 a day; `CATCHUP OFF`, or two left unanswered, stops it.
- **If Google's notifications fail**, each profile is also read every 3 hours, so a review reaches the owner the same day. If Google refuses a profile for a whole day (no longer a manager, suspended), we are alerted at once and the owner is told once.
- **Paging and edits.** Google's review list is paged, so a review is never missed behind recently edited ones, and a reviewer's edit keeps the owner's own wording if they sent one.
- **Setup ends with a tone check.** After the owner texts YES, they get a welcome and one sample draft written in the voice of their last 10 replies on the profile (every draft uses the same live read of those replies). If a review is still unanswered, the sample is a real draft they can post with YES; if every review has a reply, the sample is for the newest one and nothing is posted.
- **First two weeks.** Day 3: if new reviews came in since setup (CATCHUP drafts don't count), a text saying how many and how many replies went up; if not, a nudge to text a first job photo. Day 12 (two days before the trial ends, never at night): the trial-ending text with replies and photos posted so far and how to cancel. Someone who added a card but never finished setting up is told by email instead (see "Setup never finished").
- **Auto-replies (optional).** A box on the consent screen, or `AUTO ON` / `AUTO OFF` by text: 4 and 5 star reviews with no written comment get a short thank-you straight away, and the owner is texted what was posted. Everything else still waits for `YES`.
- **Job photos.** A photo texted to the line has its location and other hidden data removed, is checked against Google's limits, stored, added to the profile's gallery and posted as a local post with a short caption. The owner gets the caption and a link back. Words texted on their own just after a photo become its caption (the photo waits a minute for them). Neither the gallery photo nor the post is made twice, even if Google's response is lost: before trying again we look for the one the last attempt may have made. With several photos in one text (up to 10), the first gets the post and the rest go to the gallery. The model holds back a photo that shows a document, an ID or a person's details until the owner sends it again with POST ANYWAY, and addresses, phone numbers, swear words and "Mrs. Jones" never go in a caption. "Wrong photo" or "don't post that" within the minute stops it, a photo whose words say not to post it isn't posted, and one that is already up gets the way to delete it. If Google turns the post down later, the owner is told.
- **Owner tools by text.** `LINK` sends the owner's Google review link and a text to forward, `closed Friday` changes special hours after a YES, and a daily check tells them when something on the profile changed or Google stopped showing it. See "Owner tools" below.
- **Monday summary** by text and email, from the Business Profile Performance API (call taps, website clicks, direction requests), plus reviews, replies and photos from the last 7 days and, in a week with no photo posted, one small thing to try.
- **One shared texting line** for all customers. Texts are matched to an account by the owner's mobile; texts from anyone else get no reply.
- **Email copies** of every text sent to the owner.
- **Signing in.** By a link emailed to the address on the account (typed as an email or a mobile number, so it works without the phone), or with the connected Google account. The page answers the same way whether or not there is an account.
- **Account settings** (`/account`). A new mobile number takes over only after a YES from it (stored as that number's own opt-in), and the old number is told; it is also the way back for an owner whose old number was lost or reassigned, even if its new holder texted STOP. A new email takes over through a link sent there, and the old address is told. Name and time zone, a different Google profile (which asks for permission to post again), and "Download my data" (JSON).
- **Sign-up by emailed link.** The sign-up form always answers "check your email", whether or not the mobile number already has an account, and does the same work either way (the email goes from a job). A new number gets a link to confirm the email typed; that link is the way into setup. A number whose sign-up was never confirmed is replaced by the new one. Any other existing account gets a one-time sign-in link at the email already on file, never the one typed. Rate limits: 5 sign-ups an hour per network, 3 a day per number, 3 emails a day per account. With mock email, `/dev/outbox` shows what was sent.
- **Stripe trial and billing** (14 days, then $39 a month or $390 a year; Checkout and the customer portal). One trial per mobile, email, Google account and profile; someone who has had theirs is told the card is charged today, or asked before anything is charged when only the Google profile gives it away. An abandoned checkout gets one reminder email.
- **A subscription that lapses** (Stripe gave up on the card, or the trial ended with none) puts work on hold and keeps the account for `BILLING_GRACE_DAYS` (14): one notice at once, one 3 days before the end, and a Restart button on the history page (charged that day, no second trial). Then the account closes. Cancelling on purpose, in Stripe's portal or on our site, still closes it straight away. Either way a closing is confirmed by email.
- **Setup never finished.** Nobody is charged for it: the trial is cancelled before the charge, and they can come back for it later. See "Setup never finished" below.
- **Refunds.** The first payment, monthly or yearly, is refunded in full if the owner asks within 30 days (`REFUND_POLICY_TEXT`). A text like "refund" or "I want my money back" gets one answer, alerts us, and is never read as a review reply. A person gives the refund, in Stripe (RUNBOOK.md).
- **Quiet hours.** Between 9 p.m. and 8 a.m. the owner's time only missed calls, keyword answers and replies to an owner who texted in the last hour go out. Everything else waits for the morning (`AT_NIGHT` in `src/services/messaging.ts` lists every kind).
- **Billing holds.** A card dispute (`charge.dispute.created`) stops all drafting and posting for the account, as if it were unpaid, and alerts us; the owner isn't texted (the cardholder may not be them), but the history page and any text they send explain the hold. When every dispute on the account closes as `won` or `warning_closed`, work resumes. A `lost` (or `prevented`) dispute keeps the hold until a person clears it or closes the account in the operator console (see "Running it day to day"). A subscription with Stripe's `pause_collection` set is held the same way: the owner gets one text when it pauses and one when it resumes, and reviews that came in meanwhile are picked up on resume.
- **A public site**: home (with a phone demo you can answer), how it works, missed calls, pricing, questions, a guide to replying to Google reviews, and sign-up. See "Public site" below.
- **A basic history page** of what was texted and posted. It stays open once setup is done, whatever happens to Google or the card, and its banners say what is wrong and how to fix it.
- **Google's notices.** Every page's footer says that Google Business Profile is free from Google and that Profile Pilot isn't affiliated with Google; the consent screen repeats it beside the two checkboxes (posting and replying, and the separate auto-reply opt-in).

Out of scope for now: multiple profiles, texts to customers asking for a review, a dashboard. Missed calls are built but switched off (see "Calls tier" below).

## Running it locally

Needs Node 24.

```sh
npm install
npm test            # full suite on in-process Postgres, all services mocked
npm run simulate    # prints a walk-through of the texts an owner would get
npm run dev         # web app on http://localhost:3000 with mocks
npm run preview:site # the site, the owner's pages and the console with made-up customers in one file, preview/index.html (add "-- pilot" for the Pilot-only version)
```

With `ADAPTER_MODE=mock` (the default) nothing leaves your machine: Google, Telnyx, Postmark, S3, Anthropic and Stripe are all in-memory mocks, and with no `DATABASE_URL` the app uses PGlite. In dev, Stripe Checkout is replaced by `/dev/mock-checkout` and Google sign-in redirects straight back.

## How it's built

- One TypeScript service (Fastify) that serves the web pages and webhooks and runs the job worker. Set `RUN_WORKER=false` to run web-only instances, and start with `--worker-only` to run just the worker.
- A change and the text that announces it commit in one transaction (`inTx` in `src/context.ts`): a reply or photo marked posted, a STOP, an approval and the job that posts it, a lost Google connection, a billing pause. A crash leaves both or neither, and a retry can't send the text twice. Texts sent by jobs that have no such state change (the trial reminder, day-3 check-in, nudges, welcome) carry a once-only key instead.
- Postgres for everything, including the job queue (`jobs` table, `FOR UPDATE SKIP LOCKED`, lock tokens and heartbeats, retries with backoff up to an hour, dedupe keys). Migrations run on start under an advisory lock, in one transaction, or with `npm run migrate`.
- Each outside service sits behind an interface in `src/adapters/types.ts`, with a mock and a live version. Switch them one at a time with `GOOGLE_MODE`, `SMS_MODE`, `EMAIL_MODE`, `STORAGE_MODE`, `LLM_MODE` and `BILLING_MODE`. A live mode refuses to start without its keys.

```
src/adapters   mock and live clients for each service
src/services   reviews, photos, summary, onboarding, billing, inbound texts, offboarding, invites, feedback
src/queue      job queue and worker (scheduler tick every 5 minutes)
src/web        setup and account pages, webhooks, sessions
src/web/site   the public site: copy and sample data (content.ts), pages, drawn job photos
public/site    its stylesheet, demo script, font, icons and share picture
test           vitest suites
src/preflight  the setup check, one file per supplier
scripts        simulate.ts, preview-site.ts and preview-app.ts (the preview file), ops.ts (command line for the operator), doctor.ts (the setup check), backup.ts, rotate-keys.ts, disconnect-google.ts, loadtest.ts
```

## Public site

Server-rendered from `src/web/site`, with no build step and nothing loaded from other hosts (the Archivo font is self-hosted, SIL Open Font License).

- **It only says what the running app does.** Prices, trial length, time limits and plans come from the config and the billing code. With `CALLS_TIER_ENABLED` off, the missed-calls page is a 404 and no page mentions calls or the $59 plan. Yearly prices show only when Stripe has them.
- **The phone demo uses the app's own wording.** `test/site.test.ts` compares its texts with the services that send them, and its reading of YES, SKIP, NO and CANCEL with `src/lib/replies.ts`. Change a text in a service and the test tells you to change it in `content.ts`.
- **Examples are marked as examples.** Businesses, customers and reviews are made up, and phone numbers are 555 numbers. Don't add testimonials, ratings or customer counts that aren't real.
- `robots.txt` and `sitemap.xml` are served too. Terms and privacy are in `src/web/legal.ts`, still a draft for a lawyer.

## Operations

- `/healthz` says the process is up. `/readyz` is the health check for the host: it fails only when the database is unreachable, because the host stops sending us traffic (and webhooks) when it fails. `/workerz` fails when no worker has checked in for 3 minutes, a due job has waited 15 minutes, or a missed-call job has waited 2: point an outside uptime monitor at it. The web process looks at the same numbers every minute and alerts, since a dead worker can't.
- The worker runs `WORKER_CONCURRENCY` jobs at once (8), never two for the same customer, and keeps one slot for missed calls. Monday summaries are queued one a second and daily checks four a second, to stay inside Google's 300 calls a minute and AT&T's 75 texts a minute for a low-volume campaign. A provider's "slow down" doesn't count as a failed attempt.
- On SIGTERM the app stops taking work, gives running jobs and requests `SHUTDOWN_GRACE_SECONDS`, and hands anything unfinished back to the queue.
- `npm run loadtest`, with `LOADTEST_DATABASE_URL` set to a Postgres on your own computer, fills it with 2,000 mock customers and measures jobs a minute and webhook times.
- Logs are one JSON object per line, with a time and the request id (Render's own, also sent back as `x-request-id`) or job id. Requests are logged by route, never by address, and phone numbers, emails and keys are masked in logs, alerts and stored errors.
- **Deploys and rollbacks.** Migrations run before the new version takes over, so the old one runs on the new schema for about a minute. A rollback works unless a migration it doesn't know was marked `breaking: true` (see `src/db/migrations.ts`).
- **Delivery receipts.** Telnyx tells us what the carrier did with each text. A failed one shows as not delivered; an owner whose phone keeps failing gets one email a week saying why; we are alerted when at least 5 texts to 3 owners and a fifth of the last hour's fail, or at once when our number, campaign or balance is refused.
- **Bounced emails.** With `POSTMARK_WEBHOOK_SECRET` set, a hard bounce or a complaint stops our emails to that address, and a bounce tells the owner by text.
- Alerts that repeat are sent once and then counted. They go to `ALERT_WEBHOOK_URL` (any Slack-style incoming webhook) when a job that matters gives up (offboarding, posting a reply or photo, delivering a text, the daily purge), an account hits the daily text cap (40), a duplicate Stripe subscription is cancelled, the worker goes quiet, or a page or webhook fails. With no URL, or when it doesn't take one, they go by email to `OPERATOR_EMAILS`; only without either are they just logged. Each one ends with the console page to open.
- **Error tracking (optional).** With `SENTRY_DSN` set, unexpected errors also go to Sentry (`src/lib/error-report.ts`, no SDK): a page or webhook that breaks, a bug in a job at its first failure, any other job once it gives up, a crash. A report holds the kind of error, our own file and line, the route or job, the release and a message with everything quoted, every number, address and key taken out. No account, request body or visitor. The same error goes at most once a minute, 30 reports a minute in all, and Sentry being slow or down never holds anything up.
- **Copies of the database outside the host.** See "Copies of the database" below. What to do after a break-in or a leak is in [INCIDENT.md](INCIDENT.md).
- A Google access token refused before its time (the owner changed their password, say) is replaced at once and the call made again, once (`src/services/google-retry.ts`). If the owner took our access away, they are told then, not an hour later.
- The app refuses to start in production with any mock adapter, a non-https `PUBLIC_BASE_URL`, or a weak encryption key or session secret.
- `render.yaml` and the `Dockerfile` describe a web service and a worker sharing one Postgres. Nothing has been deployed.

### Copies of the database

The host's own recovery (Render: any moment in the last 3 days, 7 on a Pro workspace) is the first choice after a mistake. This is for the day the host, or our account there, is gone. Once a week the worker writes an encrypted copy to other storage (`src/services/backup.ts`), downloads it again, checks it opens and counts its rows. A failed one is alerted and tried again the next day. After 8 days without a good copy there is a daily alert and a line in the morning email. `/ops` and the Monday email show the last one.

To switch it on:

1. `npm run backup -- new-key` prints two keys. The public one is `BACKUP_PUBLIC_KEY` on both services. The private one goes in your password manager and nowhere else. The app can't open its own copies, so someone who gets into the host or the bucket can't either. Lose the private key and no copy can ever be opened: keep it in two places.
2. Make a second bucket with its own key, and put them on the worker as `BACKUP_S3_...`. Give the bucket a rule that deletes files after 35 days. On Cloudflare R2, add a bucket lock of 21 days on `backups/` too: then a stolen key can't delete the copies. (With these blank, copies go to `backups/` in the photo bucket.)
3. In the worker's shell run `node dist/scripts/backup.js run`, then on your own computer `BACKUP_PRIVATE_KEY=... npm run backup -- check latest`, with the `BACKUP_S3_...` values in `.env`. Do the check again every three months.

What a copy holds, and what it doesn't:

- **Nothing from Google's APIs.** Google allows 30 days, and a copy made on day 29 would outlast that. Review text, ratings, profile details and names, metrics, reply drafts and every text that quoted them are left out when the copy is made. Google's ids for the account, profile and posted reviews are in it, because without them nothing could be connected again or a review could be answered twice.
- **Nothing callers said**, for the same reason: names, jobs, summaries and transcripts are promised to be deleted after 30 days.
- No photos, sign-in links, internet addresses or work under way. Google tokens are in it, still encrypted with `TOKEN_ENCRYPTION_KEY`, which isn't.
- Copies are deleted after `BACKUP_KEEP_DAYS` (28), by age alone, even if no newer one worked. So someone who leaves is gone from every copy within 29 days. The privacy page says so when copies are on.
- A new table has to be put on one of the three lists in `backup.ts`; a test fails until it is.

Bringing one back is in [RUNBOOK.md](RUNBOOK.md#bring-the-database-back-from-a-copy). It isn't done with `pg_dump`: that has to be as new as the server (17), and the image has none. Memory stays flat: a worker copying 1.3 million rows peaked at 315 MB.

### Changing a secret

Every secret, what breaks and in what order to change it: [INCIDENT.md](INCIDENT.md#change-the-keys). The two that need care:

`TOKEN_ENCRYPTION_KEY` (nobody has to reconnect Google):

1. Add the new key to `TOKEN_ENCRYPTION_KEYS_OLD` on both services and deploy, so every process can read it.
2. Swap them: the new key in `TOKEN_ENCRYPTION_KEY`, the old one in `TOKEN_ENCRYPTION_KEYS_OLD`. Deploy.
3. Run `node dist/scripts/rotate-keys.js` in the web service's shell. When it reports 0 unreadable, clear `TOKEN_ENCRYPTION_KEYS_OLD` and deploy.

`SESSION_SECRET` works the same way with `SESSION_SECRETS_OLD`. Clear the old one after 30 days, when every sign-in made with it has run out. If a secret leaked, skip the waiting: replace it and everyone signs in again. Never change `TRIAL_HASH_SECRET`.

### Telnyx messaging profile

Telnyx handles STOP itself and that can't be turned off: it blocks the owner's number on the whole messaging profile, sends its own reply, and refuses our confirmation (error 40300, which we expect and don't retry). Only START or UNSTOP lifts the block. So set the profile up like this:

- Inbound webhook `{PUBLIC_BASE_URL}/webhooks/telnyx`, API version 2. Put the same address in the failover field: Telnyx tries each address up to three times.
- Opt-out rule for `*`: keywords STOP, STOPALL, STOP ALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPT OUT, OPTOUT, OPT-OUT. Reply: `Profile Pilot: you're unsubscribed and won't get more texts. Your account will be closed in up to 3 days. Changed your mind? Reply START before then.`
- Opt-in rule for `*`: keywords START, UNSTOP. Reply: `Profile Pilot: texts are on. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.` (For someone who left the texting box unticked, this is the first text they get from us.) Don't add YES: owners use it to approve replies.
- No rule for HELP: the app answers it.
- AI opt-out detection off. "Stop by anytime!" in a review reply isn't an opt-out.
- Telnyx keeps its own copy of every text and of each photo as it was sent, location included. Its API (checked Dec 2026) has no call that deletes a received photo: the links just expire, and the Media Storage API is for files we upload. It can hide the contents of messages from its records if you ask support to turn on message redaction. Ask for level 1 only: the default, level 2, also blanks the texts and photos sent to our webhook, and nothing would work.

## Running it day to day

One person can run this in about ten minutes a day. Set `OPERATOR_EMAILS` to your Google address (comma separated for more than one) on both the web service and the worker. Use a Gmail or Google Workspace address with two-step sign-in on: it opens every customer's page.

1. **Read the morning email.** It comes at 8 AM Eastern, only when something needs a person, and every Monday with the week's numbers. No email means nothing to do. Each line links to the page that deals with it.
2. **Open `/ops`.** "Needs you" at the top is the same list, live. It includes what owners texted that the app had no answer for. Below it: money, customers by where they stand (including who is stuck at which setup step), trials ending this week, texts and jobs, how fast drafts and replies go out, and what each customer costs.
3. **Deal with what's there.** Find a customer by name, business, mobile or email. Their page says what is blocking them in plain words, shows everything that happened, and offers only the actions that make sense right now:

| Action | When |
| --- | --- |
| Send the setup text again | They're stuck on the YES text. Same text and same three a day limit as their own "Text me again" button, 8 AM to 9 PM their time |
| Email them a sign-in link | They can't get back in, or stopped half way through setup |
| Clear the dispute hold | A dispute was lost or settled and you want to keep them |
| Let them keep the free trial | Setup is waiting because the business had a trial on an earlier account, and you know why that's fine |
| Extend the trial | They need more time. Changes it in Stripe, up to 30 days at a go |
| Put on hold, take off hold | Stop all drafting and posting while you sort something out. Stripe keeps charging |
| Write a note | You dealt with something they asked, or want to remember something. Takes what they asked off "Needs you" |
| Close the account | They asked, or you decided to. Can't be undone |
| Retry a failed job | From the failed jobs page, once the cause is fixed. It says when a retry would do nothing |

Every action asks for a reason and is written to `operator_audit` with who, when and how it ended. So is every customer page opened and every search. Nothing in the console can text someone who opted out, and there is no way to write a text to an owner. The one thing you can write is an email about a price or terms change (see "Telling customers about a change"). Refunds, dispute evidence and pausing a subscription are done in Stripe.

[RUNBOOK.md](RUNBOOK.md) has an entry for every alert the app sends.

**Sign-in.** `/ops` uses Google sign-in on the same callback address as customers, but its own cookie: 12 hours, never sent from another site. Taking an address off `OPERATOR_EMAILS` ends its access at once, and signing out ends every session for that address. With `OPERATOR_EMAILS` empty the pages don't exist.

**When the web app is down**, the same reads work from a terminal with only `DATABASE_URL` set (and `DATABASE_SSL=require` when it's the host's public address). Nothing here can text, post or charge: a retried job runs when the worker picks it up.

```sh
npm run ops -- status
npm run ops -- customer "rivera plumbing"
npm run ops -- failed-jobs
npm run ops -- retry <job id> "why"
npm run ops -- invites
npm run ops -- notices
```

In the production image, use `node dist/scripts/ops.js status`.

**What the numbers mean.** Monthly revenue is worked out from the price on each paying customer's own subscription (a yearly plan counts a twelfth), not from Stripe's reports. A trial counts as paid once the subscription is still active a day after the trial ended. Speed is measured from when we heard about a review. Costs are estimates from message counts and call minutes with the unit prices in `UNIT_COSTS` (`src/services/operator.ts`): check them against your first real bills.

## Personal invites and the first owners

**Invites** (`/ops/invites`, `src/services/invites.ts`). You type a first name and a business name, a mobile and email if you have them, the free days (30 unless you change it, 90 at most) and a private note. You get a link and a short message to send from your own phone or mail. The app never texts or emails an invited person: they haven't agreed to anything.

- The link opens the sign-up form filled in, with the longer trial on it. The texting box is never ticked for them. The same number of days is on the card page, in Stripe, and behind the dates in every email, because it is kept on the account (`accounts.trial_days`).
- It works while sign-up is closed with `SIGNUP_INVITE_CODE`. The shared `/start?invite=CODE` link still works too, with the usual trial.
- It works for one sign-up, for two weeks. It counts as used once the emailed link of that sign-up is opened. Until then the form can be sent again, to fix a typo, and the new sign-up replaces the old one. Opening the link uses nothing up, so previews, mail scanners and second thoughts do no harm. A sign-up deleted after a week without a card gives the invite back.
- It gives no second trial. The form says so, and the card page has the price before anyone pays.
- The list shows not opened, opened, which setup step, live. "Opened" is a guess: known preview robots are left out, but a mail scanner that runs a real browser isn't.
- The name, number, email and note are deleted when their trial starts, when you withdraw it, or within a day of it running out. Open invites are left out of the database copies.

**Stuck in setup.** The overview lists everyone at the same step for more than a day, with words you could send. Nothing goes by itself.

**How is it going?** One text, once, from a week after their first reply went up: "How is Profile Pilot working for you? Text us one line, good or bad. A person reads it." It goes between 10 AM and 5 PM their time, Tuesday to Saturday, when nothing is waiting for their answer and it has been quiet for two hours. Never to someone closing, on hold or behind on payment. Their answer alerts you and is on their page (`src/services/feedback.ts`).

- STOP, HELP, LINK, a refund request and an hours change still mean what they mean. Anything else is the answer, "yes" and a thumbs-up included, and is never read as an approval.
- If a review draft arrives before they answer, YES and SKIP are for the draft (a YES within 90 seconds of it is checked first). Other words are asked about once: "Text REVIEW or ANSWER". Nothing is posted without being read back.

**Why they left.** After someone cancels on the web, the page that says it's done has one optional question. Someone who left by text or in Stripe gets the same question as a link in the email that says the account is closed, and what they told Stripe's own form is kept. By text there is no question: STOP and CANCEL are opt-outs, and the one text allowed after an opt-out may only confirm it. The reasons are on the overview and in the Monday email. What they told us is deleted after a year, the reason they picked too.

**A business that had its trial before.** Mobile and email are checked before the card. The Google profile is only known later, so it is checked before they give permission to post (`src/services/repeat-trial.ts`). One page then says that this business had its trial and nothing has been charged, and offers: pay today (the amount is on the button), "I took over this business after that" (the trial goes on, once for each profile, and you are told), another profile, or cancel. Someone who does nothing hasn't finished setup, so they are cancelled before any charge. A declined card changes nothing. "Let them keep the free trial" on their page in `/ops` settles it by hand.

## Billing emails

One scheduler step (`src/services/billing-notices.ts`) emails what a charge has to be announced with, whether or not setup is finished or texts are on. Each goes once (`billing_notices` holds what was sent) and none goes to a closed or closing account, a paused one, a subscription set to end before the charge, or an address that bounced (someone who takes texts gets the notices that come before a charge as a text instead). While a payment is disputed only the notices that come before a charge go: Stripe keeps charging whatever the dispute.

| Email | When |
| --- | --- |
| Your free trial has started | right after checkout: plan, price, first charge date, how to cancel. Someone with no trial left gets "your subscription has started" with what was charged |
| Your free trial ends | 7 days before the first charge (not for trials under 8 days). The day-12 text still goes |
| Finish setting up, or we'll cancel | in place of the one above for anyone who hasn't finished, and again 2 days before |
| Your yearly plan renews | 35 and 10 days before each renewal |
| Your yearly reminder | plans paid monthly, once, within 35 days before each 12-month mark |
| Your plan has changed | a minute after a switch between plans or between monthly and yearly, in Stripe's portal or by hand: the new price, the next charge and its date |
| We still can't reach your Google profile | Google disconnected for a week, and again 3 days before each charge while it stays that way |
| Reminder: (your notice) | a price or terms notice you sent, repeated between 21 and 8 days before it starts |

The amounts are the owner's own. What their subscription costs is read from Stripe with every event (`accounts.price_cents`), so someone left on an older price is never told the new one. The next charge is asked from Stripe when the notice is sent (an invoice preview), so a discount, a credit or a switch part way through a period is in it. If Stripe doesn't answer, the notice goes with the plan's price. A restricted key needs Write on Invoices for the preview.

**Once a day the app reads every subscription from Stripe** and puts right what it missed (`reconcileWithStripe`): Stripe gives up on an event after three days and can switch off an endpoint that keeps failing. A running subscription with no account here is alerted.

The cancel link works signed out: it asks for the email or mobile number and the emailed link opens the cancel page.

## Setup never finished

`UNFINISHED_SETUP=cancel` (the default): someone who adds a card and never answers YES or texts START isn't charged. "Finished" is the account turning active, nothing less. The code is `src/services/unfinished.ts`.

- **What they are told.** When the trial starts, 7 days and 2 days before it ends: finish by a date, or we cancel and you aren't charged. The date is the last whole day before we cancel, in their time zone. Then one email that it is cancelled and how to start again.
- **When.** From 6 hours before the charge. Stripe is asked first how the subscription stands, so an extended trial is left alone, and while Stripe doesn't answer nothing is decided and they can still finish. A YES that arrives first wins.
- **Then** the account closes like any other: subscription, Google access and stored data go. Their free trial isn't used up, because they got nothing from it. It is used up if they (same mobile, email, Google account or profile) had one before.
- **If it doesn't work.** It is tried every few minutes. 3 hours before the charge we are alerted. Stripe takes the money about an hour after a trial ends, so a late cancel usually still stops it. If the money went, the subscription is cancelled all the same, the owner is told it is being refunded, and we are alerted to refund it.
- **Plans started without a trial** (a returning customer) were charged at checkout. If setup is never finished, they are cancelled before the next payment.

`UNFINISHED_SETUP=charge` charges them when the trial ends, after the same warnings with the amount in them. The terms, the pricing answers and the emails follow the setting.

## Telling customers about a change

The terms promise an email at least 30 days before a price or terms change. In the console it is **Notices**: write a subject and a message, choose who (everyone with a running plan, or one plan), and give the day it starts. Read it, send yourself a test, then type `SEND` and the number of customers.

- One email each, whether or not they take texts, and one reminder from 21 days before it starts, which goes by itself (California wants a new price announced between 30 and 7 days before). A crash or an outage half way carries on where it stopped and never sends anyone two: before trying again, the app asks Postmark whether the first one went.
- The page shows who got it, when and at which address, and lists the ones it didn't reach (bounced, or unsubscribed from notices). Call or write to those before the change starts. When an address works again, or someone new has joined, the same page offers to send it to just them.
- It goes through a broadcast stream (`POSTMARK_NOTICES_STREAM`), because Postmark wants one-to-many mail apart from receipts and sign-in links. Postmark adds an unsubscribe link to it. Using that link stops only these notices.
- From a terminal: `npm run ops -- notice` (see its usage). The worker does the sending.
- To change a price: send the notice, make the new price in Stripe, and move existing subscriptions to it on the day. Change the price in the code and `LEGAL_EFFECTIVE_DATE` the same day. To let existing customers keep their price, don't move them and send no notice: their emails, texts and account page go on saying what they pay, and the console counts each at their own price.

## Texting consent

The box on the sign-up form is optional and starts unticked. Its wording is `smsConsentText` in `src/services/onboarding.ts`, and the exact words are stored with each answer, yes or no.

- **Ticked:** the last setup step sends one text asking for YES, and their YES is the opt-in.
- **Not ticked:** we never text first. The last setup step shows the same wording and asks them to text START to their line; START (or YES) from their number is the opt-in.
- Changing the number at that step needs the box again. A resend is refused without it.

For the 10DLC campaign, put `PUBLIC_BASE_URL`, `SUPPORT_EMAIL` and `TELNYX_FROM_NUMBERS` in `.env` and run `npm run texting-registration`. It says which of them is still an example, and prints every field ready to paste, with the wording taken from the code that sends it, so the form, the site and the texts agree. Paste from it again whenever one of those texts changes. Add a public link to a screenshot of the form with the box unticked.

## Data rules

- Google refresh and access tokens are encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`).
- Content from Google's APIs (review text, reviewer names, metrics) is kept no longer than 30 days: the `api_content` table is purged daily, texts that quoted it are redacted, and stored photos are deleted. Performance numbers are fetched when the summary is sent and not stored.
- Texting `STOP` or `CANCEL` stops all texts at once and closes the account 3 days later (`STOP_GRACE_DAYS`), or two hours before the next charge (trial end or renewal) if that comes first; texting `START` before then undoes it. In the hour after a trial ends or a period begins the payment is still on its way, so a STOP then closes at once. Closings that fail are tried again at every scheduler tick when a charge is near, and START no longer works once a closing has begun. Cancelling on the web or in Stripe's portal closes it straight away. A daily check queues any due closing that gave up again, and alerts a person if one is still unfinished 4 business days after the request (Google's limit is 7). Closing turns off Google notifications, revokes the Google token, cancels Stripe, and deletes stored photos, review text and drafts.
- Sign-ups that never start a trial are deleted after 7 days. Nothing is texted and Google can't be connected until a card is on file. To allow one trial each, closing keeps keyed hashes (not the values) of the mobile, email, Google account and profile. A closed account's name, mobile, email and consent records are kept `CONSENT_RETENTION_YEARS` (5) as proof of consent, then cleared, the hashes with them. Each consent record holds the wording shown and the number it was for. Finished jobs are kept 30 days, failed ones 90.

## Before you go live

`npm run doctor` compares every setting and supplier account with what the app needs, and says for each one: fine, needs fixing (what, and where to fix it), still to do, or look yourself (how).

```sh
npm run doctor              # while setting up, from the first account on. Reads .env
npm run doctor -- --launch  # just before opening: anything missing or in test mode counts as wrong
npm run doctor -- --ai      # also asks the AI for one word, a fraction of a cent. The only way to see an empty Anthropic balance
```

- **On your own computer**, start with `cp .env.example .env`. Put each value in it as you get it (it is never committed), and run the check after every account. Leave `ADAPTER_MODE=mock` in it: the check looks at the real accounts all the same, and the app on your computer keeps to its stand-ins.
- **On the host**, open `/ops/setup` and press the button. That one is the most complete: it runs with the worker's settings, compares them with the web service's, and looks at how visitors' addresses arrive. With no console yet, `node dist/scripts/doctor.js` in the worker's shell does the rest.
- It only reads. No text, email, charge or change to a supplier. The exceptions: one small test file in each storage bucket, deleted again, and unsigned knocks on our own webhooks. It never shows a secret. It ends with code 1 when something needs fixing.
- A supplier that is down reads "couldn't reach", not wrong. Run it again.
- What no program can see, it lists with where to look: Google's sign-in screen and approval, Telnyx's account level, Postmark's approval and domain page, Stripe's failed payment and dispute settings, deletion rules when the key may only touch files.

The code is `src/preflight`, one file per supplier. A new setting that both services share goes in `agree.ts` (a test fails until it does).

## Launch checklist

In order. Details for each account are in the next section. After each of steps 6 to 12, run `npm run doctor`: it checks what the step asks for.

1. Make this GitHub repository private.
2. Search the trademark register for the name Profile Pilot before spending on the brand.
3. Form the company, get its EIN (the IRS tool is closed Dec 29, 2026, 2 PM to Jan 4, 2027, 6 AM ET) and open a business bank account.
4. Buy the domain for `PUBLIC_BASE_URL` and set up email on it, including the support mailbox.
5. Confirm a Google Business Profile you own or manage that has been verified for 60+ days and lists the same website you will name in the application.
6. Create the Google Cloud project, the consent screen (published, not testing) and the OAuth client. Check that an outside Google account can finish sign-in with the `business.manage` scope before going further.
7. In the same project, create the Pub/Sub topic and the push subscription. The app won't start with `GOOGLE_MODE=live` without them, even before Google approves API access.
8. Create the Telnyx account, get it to the Verified level, buy the texting number and set up the messaging profile.
9. Create the Postmark server, verify the sending domain (DKIM, Return-Path, DMARC), and add its webhook to the transactional and the broadcast stream (below). Send yourself a test notice from `/ops` once the site is up.
10. Create the storage bucket, a key for that bucket only, and a rule that deletes files after 35 days. Make a second bucket the same way for copies of the database ("Copies of the database" above).
11. Create the Anthropic API key, with automatic top-up and a monthly spending limit. Run `npm run eval:drafts -- --live` and read every draft.
12. In Stripe's test mode, create the $39 monthly and $390 yearly prices, turn on the customer portal, add the webhook, and set failed payments to cancel after the last retry.
13. Put the site online ("Deploying to Render" below), with Stripe still in test mode so nobody can be charged. Google and the carriers both look at it, so it needs `COMPANY_NAME`, `COMPANY_POSTAL_ADDRESS` and `SUPPORT_EMAIL` from the start. Open `/ops/setup`, run the check and fix what it finds. Make a first copy of the database and practice bringing it back (RUNBOOK.md).
14. Send the Google Basic API Access request, once.
15. Register the 10DLC brand (needs the EIN) and the Mixed campaign, with a screenshot of the sign-up form with the box unticked. Put the number on the campaign when it's approved.
16. Get a lawyer's read of the terms and privacy pages, the texting box and the billing emails (`src/services/billing-notices.ts`). Confirm the two money rules as they are set now, or change them: a refund of the first payment within 30 days (`REFUND_POLICY_TEXT`), and no charge for someone who never finishes setup (`UNFINISHED_SETUP=cancel`). Check that `SUPPORT_HOURS_TEXT` promises what you can keep, and set `LEGAL_EFFECTIVE_DATE` to the day the lawyer's version goes up.
17. Add the alert webhook and an outside monitor on `/readyz` and `/workerz`. Sign in at `/ops` and read `RUNBOOK.md` once.
18. Take out business insurance. Read `INCIDENT.md`, the plan for a leak or break-in, fill in its blanks and have the lawyer check its deadlines.
19. Once Google approves: enable the APIs, including the v4 My Business API, and go through "Live test" below on your own profile. Never post or ask for a test review: use real ones, or CATCHUP on older ones.
20. First set `SIGNUP_INVITE_CODE` to a word you give nobody, so sign-up is closed before a card can be charged. Close the test accounts, activate Stripe, create the two live prices, the live webhook and a restricted key, set the invoice footer and a short statement descriptor, choose Radar Lite, and swap in the live values. Then `/ops/setup`, "About to open": nothing may need fixing.
21. With sign-up still closed, in `/ops`, under Invites, make a personal invite for each of 5 to 10 trade owners you know (30 free days unless you change it) and send each message from your own phone. Look at the overview every day that week: it shows who is stuck and what you could write to them. Clear the code to open sign-up when the numbers under "When to open up" are right.
22. For Pilot + Calls, later: ask a telecom lawyer about recording and carrier rules, create the Telnyx Call Control application, buy the test-call number, turn on Number Lookup, create the Deepgram key, add the $59 monthly and $590 yearly Stripe prices, add missed-call texts to the campaign, dial the forwarding codes on real phones, and set `CALLS_TIER_ENABLED=true`.

### Deploying to Render

`render.yaml` describes everything: a web service, a worker and a Postgres database.

1. Have these ready, because the app won't start (and the deploy fails, naming what is missing) without them: `PUBLIC_BASE_URL` (your real https address, even before it points here), `SUPPORT_EMAIL`, `EMAIL_FROM`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_PUBSUB_TOPIC`, `GOOGLE_PUBSUB_AUDIENCE`, `GOOGLE_PUBSUB_SERVICE_ACCOUNT`, `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_FROM_NUMBERS`, `POSTMARK_SERVER_TOKEN`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `ANTHROPIC_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PILOT_MONTHLY`. On Cloudflare R2 also `S3_ENDPOINT`.
2. In Render choose New, then Blueprint, and pick this repository. Type each value it asks for. Leave the ones under "Calls tier" blank, and any other you don't have yet.
3. Set `OPERATOR_EMAILS`, `COMPANY_NAME`, `COMPANY_POSTAL_ADDRESS` and `POSTMARK_WEBHOOK_SECRET` as well. The app starts without them, but shouldn't run without them.
4. Copy the three keys Render made (`TOKEN_ENCRYPTION_KEY`, `SESSION_SECRET`, `TRIAL_HASH_SECRET`, in the group `profile-pilot-shared`) into your password manager.
5. Add your domain to `profile-pilot-web` under Custom Domains, and set the DNS records it shows at your registrar.
6. Open the site over https, then `/readyz` and `/workerz`: both should answer 200. Sign in at `/ops` and run `/ops/setup`.

A setting that isn't in `render.yaml` runs on the default in `.env.example`. To change one, add it to the group `profile-pilot-shared`, never to one service alone: the web service makes the promise and the worker keeps it.

### Live test

On your own profile, once Google and the carriers have approved you, with Stripe still in test mode. About an hour, then a Monday morning and the wait for real reviews.

| Do this | It passes when |
| --- | --- |
| Sign up on your phone with the texting box unticked | The setup email comes within a minute and isn't in spam |
| Pay with a Stripe test card | You land back in setup, and the "free trial has started" email has the right price and date |
| Connect Google with an account that isn't on the Cloud project | Google shows the product's name and lets you through |
| Finish setup, then text START | Nothing was texted before START, and the welcome text comes after it |
| Text HELP | The answer has the right support address |
| Wait for a real review, or text CATCHUP | A draft comes within minutes, or at 8 AM if it is night |
| Reply YES. On the next draft, answer in your own words | The reply shows on Google. Your own words are read back first |
| Text a job photo with a few words | Photo and post are on the profile, with no phone number or address in the caption |
| Text "closed" and a day next month, YES, then undo it as the text says | Google shows the closed day, then your usual hours |
| Text LINK, and scan the code at `/card` with two phones | Both open your review form |
| The day after setup, change your phone number on Google | About an hour later one text says what changed |
| Wait for Monday, 8 AM | One report, with numbers that match the profile's Performance page |
| Make a payment fail in Stripe | A text asks you to update the card |
| Take away the app's access in your Google account, then text a photo | You are asked to reconnect, and `/ops` says so |
| Text STOP, then START within a few minutes | One goodbye text, then texts work again |
| Text STOP and leave it for three days | The account is closed, the subscription cancelled, and the app gone from your Google account |

### When to open up

`/ops` shows most of these. They are starting points, not rules.

| Stage | Go on when | Stop and fix when |
| --- | --- | --- |
| Your own profile, a week | No failed jobs in 7 days, drafts typically within an hour, the Monday text and the morning email came | Anything posts that you didn't approve, or a text reaches the wrong phone |
| 5 to 10 owners you know, a free month each | 8 in 10 finish setup within a day, fewer than 2 in 100 texts fail, half stay when the trial ends | Two owners stick at the same step, or a carrier warns you |
| Open sign-up | 4 in 10 trials pay, more customers come than go over 30 days | Fewer than 1 in 4 pay after 20 trials, more than 5 in 100 texts fail in a day, or a second dispute in a month |

## Accounts and keys you need to create

None of these exist yet. Each one unlocks one `*_MODE=live`.

1. **Google Cloud project** (one project for all customers)
   - OAuth consent screen and a Web OAuth client. Scopes: `openid`, `email` and `https://www.googleapis.com/auth/business.manage`. Redirect URI: `{PUBLIC_BASE_URL}/auth/google/callback`. → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - Apply for **Business Profile API access** (Basic API Access form). Until it's approved, quota is 0 and every call fails.
   - Enable: My Business Account Management, Business Information, Verifications, Notifications, Business Profile Performance, and the v4 My Business API (reviews, media, local posts).
   - A Pub/Sub topic. Grant `mybusiness-api-pubsub@system.gserviceaccount.com` the Publisher role on it. → `GOOGLE_PUBSUB_TOPIC`
   - A push subscription to `{PUBLIC_BASE_URL}/webhooks/google-pubsub` with authentication on, using a service account you create. → `GOOGLE_PUBSUB_SERVICE_ACCOUNT`, and the audience you set → `GOOGLE_PUBSUB_AUDIENCE`
2. **Telnyx**: an account, 10DLC brand and a campaign (Mixed use case, with the opt-in flow from "Texting consent" above), a number on that campaign, a messaging profile set up as in "Telnyx messaging profile" above. → `TELNYX_API_KEY`, `TELNYX_PUBLIC_KEY`, `TELNYX_MESSAGING_PROFILE_ID`, `TELNYX_FROM_NUMBERS`
3. **Postmark**: a server and a verified sending domain. → `POSTMARK_SERVER_TOKEN`, `EMAIL_FROM`. Replies to any of our emails go to `SUPPORT_EMAIL`. On the server's outbound stream add a webhook to `https://postmark:PASSWORD@your-host/webhooks/postmark` for Bounce, Spam complaint and Subscription change, and the same webhook for Bounce on the broadcast stream (its ID goes in `POSTMARK_NOTICES_STREAM`; Postmark makes one called `broadcasts`). → `POSTMARK_WEBHOOK_SECRET` is the PASSWORD
4. **Object storage**: an S3-compatible bucket (Cloudflare R2 works) and a key that can read and write it. Photos are shared with Google through short-lived signed links. → `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
5. **Anthropic**: an API key. → `ANTHROPIC_API_KEY`. The code defaults to `LLM_MODEL=claude-haiku-5-5`, which fits the spec's per-customer budget.
6. **Stripe**: a product with a $39 monthly price and a $390 yearly price, the customer portal turned on, and a webhook to `{PUBLIC_BASE_URL}/webhooks/stripe` sending `checkout.session.completed`, `checkout.session.expired`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.trial_will_end`, `customer.subscription.paused`, `customer.subscription.resumed`, `invoice.payment_failed`, `invoice.payment_action_required`, `charge.dispute.created`, `charge.dispute.closed`. Create the webhook on API version `2026-12-16.endive`, the one the SDK is pinned to. In the portal, allow updating the card, cancelling at the end of the period and (optional) switching plans. If you allow switching, set it to prorate and to **keep the free trial running**: Stripe's default ends the trial and charges the card the moment someone switches. Leave changing the email off, because owners do that on our account page. Turn on Stripe's emails for receipts and failed payments. Leave its "upcoming renewal" and trial reminder emails off: the app sends its own (see "Billing emails" above). Under Settings > Billing > Invoice template, set the default footer to `Google Business Profile is free from Google. This invoice is for Profile Pilot's own service.` (Checkout shows the same sentence by the pay button, but invoices take theirs from this setting.) Checkout asks for a billing address. For sales tax, set up Stripe Tax and your registrations first, mark both prices as tax exclusive, then set `BILLING_AUTOMATIC_TAX=true`; the pages, emails and texts then say tax is added. At startup the app compares each price with what our pages say and alerts on a mismatch. Under failed payments, set Stripe to cancel the subscription after its last retry, not to mark it unpaid or leave it past due: the app keeps a past-due account working until Stripe ends it, and only an ended one gets the notice, the restart button and the closing. Checkout takes cards only (with Apple Pay and Google Pay), whatever else is switched on in Stripe. Under Settings > Billing > Subscriptions, Manage disputed payments, choose what a dispute does: at a dispute the app only stops the work, and with nothing chosen Stripe keeps charging until you close the account. The live key can be a restricted one: Write on Checkout Sessions, Customers, Subscriptions, Invoices and Customer portal, Read on Prices, Products, Charges and Webhook Endpoints (and Tax settings and registrations if you collect tax). → `STRIPE_SECRET_KEY`, `STRIPE_PRICE_PILOT_MONTHLY`, `STRIPE_PRICE_PILOT_ANNUAL` (optional; without it only monthly is offered), `STRIPE_WEBHOOK_SECRET`
7. **Alerts (optional)**: a Slack incoming webhook or similar. → `ALERT_WEBHOOK_URL`. And a Sentry project for errors → `SENTRY_DSN`
8. **A lawyer's read of the terms and privacy pages** (`src/web/legal.ts`). The wording is a starting draft that describes what the code does. It has no liability limit, warranty, dispute or governing-law wording: those are for the lawyer to add. The pages promise an email before any change to the terms or the price, which someone has to send, and the 10DLC campaign reviewers will look at both pages and the sign-up disclosure.
9. **A host and Postgres** (any Node host plus managed Postgres). → `DATABASE_URL`, `PUBLIC_BASE_URL`, and generate `TOKEN_ENCRYPTION_KEY`, `SESSION_SECRET` and `TRIAL_HASH_SECRET` with `openssl rand -base64 32` (`render.yaml` has Render make them). Keep a copy somewhere safe.

## Owner tools

**LINK** (also "review link", "my link", "QR code"). Two texts to the owner: their own Google review link, and a short message with it to forward from their own phone. We never text a customer. The wording asks for an honest review and tells the owner to ask everyone and offer nothing, because Google bars incentives and asking only happy customers (and the FTC warns about the second). The link is read live from `metadata.newReviewUri` and passed on only if it is https on a Google host. `/card` (signed in, linked from the history page) prints it as a QR code for a business card, an invoice and a van sticker. The encoder is `src/lib/qr.ts`, so there is no package. After a photo post, one line mentions LINK at most once every 30 days, not on the first photo and not to someone who used LINK in that time.

**Hours.** `closed Friday`, `closed Dec 24 to 26`, `open Dec 24 8-12`; `open Friday` on its own goes back to the usual hours. We read the profile, text back the change with real dates, and send it only on YES. The exact question goes into `consent_records` (kind `hours_edit`).

- The whole text has to be a command (`src/lib/hours-parse.ts`), so "Closed deals fast, thanks!" is never one. Anything ambiguous is asked about: today's own weekday, "next Friday", a weekday that doesn't match its date, a date that has just passed, 5 without AM or PM.
- Google replaces the whole list of special hours on an update, so the current list is read again at YES and every other day goes back unchanged. Changes to one profile are posted one at a time.
- Google's limits: special hours need regular hours first, up to 6 closed days in a row, less than 24 hours a day, no overlaps with hours that run past midnight. Each has its own answer.
- An hour after posting (and a day later if Google is still reviewing it) we check that customers see the change, and tell the owner if they don't.

**One YES, two questions.** An hours question and a review draft can both be waiting. YES, NO and SKIP answer the last question we texted. The older one is asked again before it can be answered, a YES that crosses with a newer question gets a "just checking", and each confirmation says what was done and what is still waiting. A text that isn't an answer or a command is the owner's own wording for the review, as before.

**Texts meant for us.** Owners also text "who is this", "not now", "thanks", "this is fake", "how do I cancel" or "on my way" (to a missed-call alert). `src/lib/owner-talk.ts` lists them and `src/services/asides.ts` answers them; none decides anything, and an "ok" to the answer never posts a draft. A phone's own driving-mode reply gets no answer. Whatever else doesn't sound like a reply to a customer is still read back, but needs a plain YES straight after. `POST: thanks` posts words we would otherwise take for small talk. Asking to cancel in a sentence ("cancel my trial please") is a STOP; "cancel it" is asked about. Two things in one text ("YES. closed Friday") are both done, the answer first.

**Holidays.** From 10 days before New Year's Day, Memorial Day, July 4, Labor Day, Thanksgiving and Christmas, one text asks whether they're closed: only if that day has no special hours and is a day they normally open, and once per holiday. It waits while a review draft is pending, until 5 days before. `HOLIDAYS OFF` and `HOLIDAYS ON` switch them.

**Profile check.** Once a day per account, at its own minute between 8:30 a.m. and 8 p.m. the owner's time, and straight away on a `GOOGLE_UPDATE` or `VOICE_OF_MERCHANT_UPDATED` notification (in the morning if it comes at night). Name, phone, website, main category, regular hours and open status are compared with the last ones seen, and with what Google shows customers instead (`getGoogleUpdated`). A change has to look the same an hour later before we text about it, except being marked closed. Formatting alone doesn't count, and a value that flips back and forth is told once in 14 days. If Google suspends or disables the profile, wants it verified or calls it a duplicate, the owner is told at once with the next step, and again when it's cleared. "That was me" or "not me" straight after such a text is an answer to it, never wording for a review. We never put a value back: Google's policy bars reverting its changes automatically. The last values are in `api_content` (kind `profile`): rewritten daily, purged after 30 days, deleted on closing.

## Calls tier ($59), behind a flag

Off unless `CALLS_TIER_ENABLED=true`. With it off, the sign-up page offers only Pilot, the call pages and voice webhook return 404, and a Calls price arriving from Stripe is kept as Pilot so nothing is bought.

With it on, sign-up offers Pilot ($39) and Pilot + Calls ($59). Once a Calls owner finishes setup we buy a local voice number in their area code and text them the setup page (also linked from the history page), which shows the forwarding codes for their carrier and places a test call to check it. A forwarded missed call hears a greeting and three short prompts (name, job and address, how urgent); we transcribe the answers, summarise them and text plus email the owner. We never text or call the caller. The greeting's first sentence says the call is being recorded, before anything is, then that an automated system writes the message down, and to call 911 if anyone is in danger.

Setting up forwarding:

- **Carrier and codes:** the carrier comes from a Telnyx number lookup (its `normalized_carrier`, so AT&T numbers don't read "New Cingular Wireless"). AT&T and Cricket get `**61*number**20#` (no answer, 20 seconds), `**67*number#` (busy) and `**62*number#` (off or no signal), off with `##004#`. T-Mobile, Mint, Metro and Ultra get the same codes with a 1 before the number, as their own help pages write them. Verizon, Visible, Xfinity and Spectrum Mobile get `*71number` (no answer and busy, 3 to 6 rings, ring time fixed), off with `*73`; Verizon can't forward an unreachable phone. An unknown carrier (including Tracfone brands, which ride any network) sees them all. Google Fi has no codes for missed calls only, so it gets none and is told to ask Google Fi support. Boost owners are told to ask Boost first; everyone gets the iPhone Live Voicemail and Screen Unknown Callers tips ("Ask Reason for Calling" answers new customers before forwarding can) and the Pixel Call Screen tip. The owner can pick their carrier on the setup page if the lookup is wrong, and their choice sticks. Moving to a carrier with different codes clears an earlier passed test.
- **A new mobile number:** `onOwnerMobileChanged(ctx, account)` in `src/calls/service.ts`, called once the new number is saved, clears the verification, looks the new carrier up, and texts the setup link and how to stop the old phone forwarding.
- **Test call:** we ring the owner from `CALLS_TEST_FROM_NUMBER`; if it forwards to their line within 3 minutes, forwarding is verified (a forwarded call showing the owner's own number counts too, since some carriers present it). If their phone or voicemail picks up, or nothing arrives in 90 seconds, we text the fix for their carrier. Six tests a day per account. A forwarded call that names the forwarding phone (Telnyx's `Diversion` header) verifies forwarding without the test.
- **Weekly check that calls arrive:** once a week per line, in the owner's waking hours. A line never verified gets a "finish setup" text from 2 days after it was ready, at most twice (unless calls are already arriving). A verified line with no call and no passing test for `CALLS_QUIET_DAYS` (14) gets one "test it again" text, at most monthly. The check never places a call itself; the text links to the setup page.
- **Within a minute:** after-call jobs and the alert text and email run ahead of everything else in the job queue (`jobs.priority`), and the email is sent alongside the text, not after it. The alert usually lands 10 to 40 seconds after the caller hangs up (we wait up to 30 seconds for a late recording).
- **Monday summary and trial text:** the Monday text shows missed calls caught in the last 7 days and how many left a message (or that forwarding isn't set up yet); the email lists each call. The day-12 trial text counts calls caught.

How calls are handled:

- **Repeat callers and robodialers:** a hang-up from a number we alerted about in the last 15 minutes folds into that alert, a later one says how many times that number called today, and hang-up alerts stop at 15 an hour (they still count in the Monday summary). A caller who leaves a message always gets through: past 60 missed-call texts in a day the rest go by email, and one text says so. One number ringing more than 12 times in an hour isn't answered again until it slows down. Missed-call alerts have their own daily budget (60), separate from the 40-a-day cap on other texts.
- **Lost webhooks and restarts:** if the hangup webhook never arrives, or we could never answer, a watchdog ends the call 5 minutes after it came in and the owner is still alerted. An event cut off by a restart is done again when Telnyx retries it. A failed recording (`call.recording.error`) moves the caller on to the next question.
- **Outages cost the words, not the alert:** with Telnyx, storage or Deepgram down the owner is told who called within the minute, and gets the message in a second text once it can be read (tried again after 2 and 10 minutes, half an hour, 2 and 6 hours). A recording saved late is sent the same way. With the AI down the text carries the caller's own words.
- **What the alert says:** urgent first. Gas, fire, carbon monoxide, burst pipes and flooding are marked URGENT by plain word rules the AI can't overrule. Spanish and other languages are transcribed (Deepgram `language=multi`) and summarised in English. If the caller says another phone number, it is on its own line. Card and social security numbers are masked before anything is stored. If a carrier shows the owner's own number for every caller, the alert says to look in the phone's recent calls.
- **Spam:** if Telnyx's Inbound Call Screening is set to flag calls on a number, a flagged caller who says nothing isn't texted (their phone already shows the missed call) and is marked in the Monday list. A flagged caller who leaves a message is texted as "Likely spam", unless the AI also reads it as a recorded sales call.
- **Cost limits per line:** an alert to us at `CALLS_MINUTES_ALERT` (300) answered minutes in a month. At `CALLS_MINUTES_MAX` (1500), or with more than 10 calls at once, callers hear a short notice and the owner is still told who called. No call can last more than about 5 minutes.
- **Numbers are never lost or reused:** every number is written to `voice_numbers` the moment it's bought, so a crash before it's saved reuses it instead of buying another. A number whose order Telnyx hasn't finished isn't given to the owner until it has, and an owner paying for Calls with no number gets another try every day. After a move to Pilot the number is held for 30 days, after a close for 60, because the owner's phone may still forward to it: callers hear a short notice, the owner gets the turn-off code for their carrier (and a reminder, at most weekly, if a call still arrives), and a switch back to Calls reattaches the same number. The daily purge gives numbers back once the hold ends. A number we once had is never given to another customer, even if the carrier offers it again.
- **Retention:** after 30 days we delete recordings (ours and Telnyx's copy, which goes as soon as ours is saved), transcripts, the caller's name, job and summary, and the alert text and email that quoted them. What stays is that a call came in, from which number, and when. Deepgram is asked not to keep audio for model training (`mip_opt_out`).
- **A caller asks to be forgotten:** `npx tsx scripts/forget-caller.ts "(512) 555-0199"` counts what we hold about that number on every owner's line, and `--delete` removes it (recordings, transcripts, names, alerts). It prints counts only. Run it in the web service's shell (`node dist/scripts/forget-caller.js`): deleting needs the live storage and Telnyx keys, and it refuses to run without them.
- **Switching the flag off** stops the tier, but a Calls subscriber is never moved to Pilot by it, so no number is given away. The voice webhook answers 404 while it is off, so forwarded callers just hear ringing: don't switch it off with owners on Calls unless you have to.

The Telnyx account has to reach the Verified level before launch: registering texts needs it, and below it outbound calls (our test calls) stop at 10 an hour, 100 a day and 5 at once across all owners.

Accounts it needs on top of the Pilot list: a Telnyx Call Control application (`TELNYX_CONNECTION_ID`, webhook at `{PUBLIC_BASE_URL}/webhooks/telnyx-voice`, **webhook API version 2** (a new application defaults to 1, which this code can't read), and the same address again as the failover URL, because Telnyx's reference says a failed delivery is retried there) and a Telnyx number for test calls (`CALLS_TEST_FROM_NUMBER`), Number Lookup enabled on the Telnyx account (for the carrier), a Deepgram key (`DEEPGRAM_API_KEY`), a $59 monthly Stripe price (`STRIPE_PRICE_CALLS_MONTHLY`), and optionally a $590 yearly price (`STRIPE_PRICE_CALLS_ANNUAL`; without it Pilot + Calls is offered monthly only). Yearly is ten times monthly for both plans. Turn on the portal's plan switching between the two prices if owners should be able to change plans themselves.

## Environment variables

`.env.example` has every one, with its default and what it does. A test keeps it, `src/config.ts` and `render.yaml` in step. Most are explained above where they matter. The rest:

- **Where it runs:** `NODE_ENV` (production refuses mocks), `PORT`, `DATABASE_POOL_MAX`, `WORKER_POLL_MS`. `CLIENT_IP_HEADER` and `TRUST_PROXY_HOPS` say how a visitor's address is found, for rate limits: `render.yaml` sets both for Render, and `/ops/setup` checks them.
- **Mock or live:** `ADAPTER_MODE` for all, or one at a time with the `_MODE` settings above, plus `VOICE_MODE` and `TRANSCRIBE_MODE` for Calls. `PUBSUB_MOCK_TOKEN` stands in for Google's signature in mock mode.
- **Copies of the database:** `BACKUP_S3_BUCKET`, `BACKUP_S3_REGION`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, on the worker only.
- **Promises on the site and in the terms.** The pages follow these, so changing one changes a promise: `TRIAL_DAYS=14`, `APPROVAL_WINDOW_HOURS=48`, `STOP_GRACE_DAYS=3`, `BILLING_GRACE_DAYS=14`, `CONSENT_RETENTION_YEARS=5`, `API_CONTENT_RETENTION_DAYS=30` (Google's limit: never more), `CALL_RECORDING_RETENTION_DAYS=30`, `SUMMARY_LOCAL_HOUR=8`, `UNFINISHED_SETUP=cancel`.
- **Photos:** `PHOTO_LINK_TTL_SECONDS`, how long the link Google fetches a photo from stays valid.

## To check once live access is granted

Calls tier. Checked against the Telnyx and Deepgram API references in Dec 2026: the `call.recording.error` event, `recording_id` and `recording_urls` on `call.recording.saved` (Telnyx-hosted links last 10 minutes), `DELETE /v2/recordings/{id}`, `record_start` options (`timeout_secs` only counts silence after the caller has spoken and is billed as speech detection), number order statuses (`pending`, `success`, `failure`), `command_id` making a repeated command a no-op (for 60 seconds), error 90018 for a call that has ended, the digits-only `filter[phone_number]` used to release a number (a `+` finds nothing), `filter[features][]` and `filter[best_effort]` on the number search, the number lookup's `normalized_carrier`, and Deepgram's `mip_opt_out=true` (it gives up Deepgram's Model Improvement discount: check the per-minute bill). Still marked VERIFY in `src/calls/telnyx-voice.ts`: that the speak voice accepts the `-Neural` form (the reference shows `AWS.Polly.Joanna`; set `TELNYX_TTS_VOICE` to that if not), and whether `call_screening_result` arrives as a word or an object (both are read). After the first release, check in the Telnyx portal that the number is really gone. On a live call, check that a forwarded call keeps the original caller id on the owner's carriers. Subscribe the Call Control application to `call.recording.error` as well as the other call events.


- `src/adapters/google-live.ts` was checked against Google's reference in Dec 2026. A reply's moderation state (`reviewReplyState`, `policyViolation`) comes only from `reviews.list`, not `reviews.get`. On the first live account, check that it shows up there after a reply.
- The Pub/Sub handler reads `type` and `review` (or `review_name`) from the notification. Google's docs don't show the payload; two developers who logged live ones in 2026 report `type`, `location` and `review`. Confirm against a real notification.
- Performance numbers lag a few days, so the Monday summary covers the 7 days ending 5 days earlier. A metric with a missing day reads "Google is still counting" instead of a wrong comparison.
- Owner tools: that `updateMask=specialHours` with an empty list clears them (undoing the only closure on a profile), that Google accepts past special hours sent back unchanged, and which key names the location in `GOOGLE_UPDATE` and `VOICE_OF_MERCHANT_UPDATED` notifications (we read `location` or `locationName`; without them the daily check still catches the change).
- `TELNYX_MEDIA_HOSTS`: confirm the hosts Telnyx serves texted photos from. Its guide (Dec 2026) shows `media.telnyx.com` and asks for the API key, so the key is sent to `*.telnyx.com` and to nobody else.
- Stripe dispute events (`src/adapters/stripe.ts`, marked `VERIFY`): a Dispute names its charge but not the customer, so the customer is looked up from the charge.
