# If someone breaks in, or data leaks

One person decides: the operator, whoever `OPERATOR_EMAILS` names. If in doubt, treat it as real. Fill these in before launch and keep a copy off this computer:

Stand-in for the operator: ________ · Lawyer: ________ · Insurer and policy number: ________

## The first hour

1. **Write down the time and what you saw.** The legal clocks below start when you find out.
2. **Suspend the worker at the host.** That stops every text, post, email copy and AI call at once. Texts from owners are still saved and wait, and Telnyx still handles STOP by itself. Close sign-ups by setting `SIGNUP_INVITE_CODE` to something nobody has, and withdraw open invites in `/ops`: those still work.
3. **Take the web service down only if it is the way in** (Render: maintenance mode). While it is down texts from owners are lost: Telnyx gives up after a few quick tries. Stripe keeps trying for 3 days.
4. **Save the evidence before you change anything** (below).
5. **Change the keys that could have leaked,** in the order below.
6. **Call the lawyer, then the insurer.** If anyone else may have used our Google credentials or a customer's, tell Google now: its [Business Profile API policy](https://developers.google.com/my-business/content/policies) says "immediately".

## Evidence to keep

Copy it somewhere the attacker can't reach, with the date: both services' logs from the host (they expire), a database export from the host's Recovery page (download it: Render deletes it after 7 days), "Log" in `/ops` (every sign-in, page viewed and action; "Older" at the bottom goes back two years), the host's deploy history and audit log (Render: Settings, only on a Pro workspace), the API request logs at Stripe, Telnyx, Google Cloud, Postmark and the storage provider, and GitHub's security log. Don't delete a service or database to "clean" it. Suspend it.

## Change the keys

What leaked decides where to start:

- **Only the database** (or a host backup of it): Google tokens in it are encrypted and sign-in links need `SESSION_SECRET`, so no key has to change. Change `DATABASE_URL` if that is how they got in.
- **The host, or its settings:** all of them, from the top. Start with a new password and two-step sign-in at the host.
- **GitHub:** whoever can push to `main` can run code at the host, because every push is deployed. Turn off auto-deploy on both services, end the other sessions and keys in GitHub's settings, and read the last commits. If one isn't yours, go on as for the host.
- **The operator's Google account:** take the address off `OPERATOR_EMAILS` on both services and deploy. `/ops` ends for it the moment the new version runs.

On Render, a value typed on the web service reaches the worker only when the blueprint is synced: after each change, sync, deploy both, and check the worker's Environment page. Tests in `test/infra-rotation.test.ts` hold the first rows to the code.

| Secret | How | What happens |
| --- | --- | --- |
| Stored Google tokens, if the database **and** `TOKEN_ENCRYPTION_KEY` leaked | In the web service's shell, before changing the key: `node dist/scripts/disconnect-google.js`, then again with `--all` | Every token is withdrawn at Google and forgotten here. Each owner gets one text to connect again, once the worker runs. Until they do, nothing is drafted or posted |
| `TOKEN_ENCRYPTION_KEY` | After the row above, just replace it. If only the key leaked, use the three steps in the README ("Changing a secret", with `rotate-keys`) | Three steps: nobody notices. Changing the key alone does not protect tokens that were already copied |
| `SESSION_SECRET` | Replace it, leave `SESSION_SECRETS_OLD` empty | Every sign-in, `/ops` included, and every emailed link stops working. Owners sign in again |
| `DATABASE_URL` | Render: Info, Credential Rotation, new default credential. Sync, deploy both, then delete the old user | A minute of restarts |
| `GOOGLE_CLIENT_SECRET` | Google Cloud, OAuth client: add a second secret, deploy, disable the old one | Nothing for owners. A stolen token can't be renewed without it, so do this whenever tokens may have leaked. Don't delete the client: that ends every connection and nobody is told |
| `STRIPE_SECRET_KEY` | Stripe, API keys, Rotate. Expire the old one **now** if it leaked (otherwise up to 7 days) | Payments pages fail until the deploy is done |
| `STRIPE_WEBHOOK_SECRET` | Stripe, Webhooks, Roll secret, keep the old one a day, deploy | Nothing |
| `TELNYX_API_KEY` | Telnyx: new key, deploy, revoke the old one | Texts wait in the queue meanwhile |
| `TELNYX_PUBLIC_KEY` | Not secret. Only if Telnyx asks: make the new key, put old and new here with a comma between, deploy, activate it, and take the old one out after two hours | Nothing. With one key only, texts from owners would be lost for up to an hour |
| `POSTMARK_SERVER_TOKEN` | Postmark, API Tokens: new one, deploy, delete the old | Emails wait and are retried |
| `POSTMARK_WEBHOOK_SECRET` | New value here and in the webhook's address in Postmark | Bounces in between may be missed |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | New key for the bucket, deploy, delete the old one after 20 minutes | Links to photos that Google is fetching die with the old key |
| `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY` | The same, on the worker | Nothing. The copies can't be read with it |
| `BACKUP_PUBLIC_KEY` | Not secret. If its private key leaked: `npm run backup -- new-key`, deploy, make a copy, then delete every older copy | Old copies open only with the old private key |
| `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY` | New key, deploy, delete the old | Drafts and call summaries are retried |
| `ALERT_WEBHOOK_URL`, `SENTRY_DSN` | Make a new one, deploy, delete the old | Someone with it can only send us noise |
| `SIGNUP_INVITE_CODE` | Any new word | Old invite links stop working |
| `TRIAL_HASH_SECRET` | **Leave it.** There is no safe way to change it: everyone's one free trial would be forgotten | On its own it opens nothing |

Then start the worker, watch `/ops` for an hour, and make a fresh copy of the database.

## What we hold

- **Owners:** name, business, mobile, email, time zone, plan, Stripe customer number, permissions given and the address on the internet they were given from, texts with us, job photos (30 days), Google tokens (encrypted).
- **Reviewers:** names and review text, 30 days. Reply drafts can carry a first name for longer.
- **Callers** (Pilot + Calls): number, and for 30 days their recording, name, address and what they said.
- **Not here:** passwords, card or bank numbers, Social Security or licence numbers. Cards are at Stripe. Callers sometimes say such numbers: they are masked in the text, but a recording has them.

## Who to contact

The host, texting and phone provider, payment provider, email provider, storage provider, AI providers and Google: open a security ticket with each one whose key leaked, ask for its access log, and ask what else that key touched. Police: file a report, and at [ic3.gov](https://www.ic3.gov) for the FBI. The FTC's [guide for business](https://www.ftc.gov/business-guidance/resources/data-breach-response-guide-business) is the best single page to follow.

## Deadlines

**For the lawyer to confirm, every line.** Read at these sources in December 2026. The state where the affected person lives decides, not ours. These laws are mostly about passwords, ID, card and health data, which we don't hold, so many leaks here may not trigger them. Plan on 30 days, and tell people even when no law makes you.

| State | People | The state |
| --- | --- | --- |
| [Texas](https://texas.public.law/statutes/tex._bus._&_com._code_section_521.053) | 60 days | Attorney general within 30 days if 250 or more Texans |
| [California](https://california.public.law/codes/civil_code_section_1798.82) | 30 days | Attorney general within 15 days of telling people, if more than 500 |
| [New York](https://nysenate.gov/legislation/laws/GBS/899-AA) | 30 days | Attorney general, department of state and state police, however few |
| [Florida](https://www.flsenate.gov/Laws/Statutes/2025/501.171) | 30 days | Department of Legal Affairs within 30 days if 500 or more |
| [Washington](https://atg.wa.gov/washington-s-data-breach-notification-laws) | 30 days | Attorney general within 30 days if more than 500 |

Every other state has its own law.

## Telling customers

By email from the support address, to the people affected, as soon as you know what was taken. The lawyer reads it first. Say only what you know, and never "no evidence of misuse" unless you looked. Don't text it: a text about a break-in with a link in it looks like the attack. California wants this title and these headings, and they suit everyone:

> **Notice of Data Breach**
>
> Hi [first name],
>
> **What happened.** On [date] we found that someone got into [what] without permission. They had access from [date] to [date]. We shut it off on [date].
>
> **What information was involved.** Your [name, mobile number, email and the texts between us]. We don't have your card number or any password of yours, so those were not involved.
>
> **What we are doing.** We changed every key, [disconnected Google profiles], told [the police and] the companies we work with, and are checking everything they could reach.
>
> **What you can do.** [Connect Google again at our website: type the address yourself.] Be careful with calls or texts that mention Profile Pilot and ask for a code, a password or money. We never do.
>
> **For more information.** Reply to this email or write to [support email]. A person will answer. We'll write again by [date] with what we've found.
>
> [Your name], Profile Pilot
