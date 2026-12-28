# Runbook

One entry for each alert the app can send, by its title. Alerts go to `ALERT_WEBHOOK_URL`. When that isn't set or doesn't take one, they go by email to `OPERATOR_EMAILS`. Only when neither works do they end in the log, as `"alert": true`. In a title, `…` stands for the part that changes.

The last line of an alert, `Open:`, is the console page for it. When the web app is down, use `npm run ops -- customer <accountId>` and `npm run ops -- failed-jobs`.

A break-in or a leak has its own page: [INCIDENT.md](INCIDENT.md). Losing the database is at the end of this one.

**Changed a key, a setting or something at a supplier, or don't know which supplier is the problem?** Run the setup check: `/ops/setup`, or `node dist/scripts/doctor.js` in the worker's shell. It says what is wrong and where to fix it, and changes nothing.

A test (`test/runbook.test.ts`) fails when an alert in the code has no entry here.

## Everyday jobs

- **Answer an owner.** Under "Needs you", "texted ..." is something the app had no real answer for: they got a stock reply at most. Their page has their number and email as links. Write from your own phone or mail: there is no way to send a text of your own through the app. Then **Write a note** on their page, which takes it off the list. If it was only a remark, a note is enough.
- **A text didn't arrive.** Their page says why under the text, in words. The same words went by email, unless they had opted out or reached the day's limit. A blocked number has to text START to our line. A number that can't get texts has to be changed on their account page.
- **Someone can't sign in.** **Email them a sign-in link** on their page. If that address doesn't work any more, they press the Google button at `/login`, with the Google account that manages their profile, and change it at `/account`. Someone who never opened the first email signs up again with the right address.
- **Stop one customer.** **Put on hold** on their page. Stripe keeps charging.
- **Stop everything.** Suspend the worker at the host. No text, post or email goes out until you resume it. What owners text is kept. What was waiting goes out then, so for more than a few hours tell your customers.
- **Close sign-ups.** Set `SIGNUP_INVITE_CODE` to a word nobody has, on the web service, and deploy. Invites you made still work until you withdraw them.

## Act today

### account closing unfinished after … business days: Google requires removal within …

- **Means:** someone asked to leave and we still hold access to their Google profile or their data. Google allows 7 business days.
- **Check:** `/ops/jobs` for "Closing an account" and its error. It is nearly always Google or Stripe refusing one call.
- **Do:** fix the cause, then retry the job. If Google keeps refusing, ask the owner to remove Profile Pilot at myaccount.google.com/connections, then retry. If Stripe refuses, cancel the subscription in Stripe by hand, then retry.

### job … gave up

A job was tried several times and stopped. The type is in the title. Open `/ops/jobs`: it shows the customer, the error and whether a retry would help.

- `account.offboard`: closing an account. See the entry above. A daily check starts it again by itself, but don't wait for day 7.
- `message.deliver`: a text didn't go out, so the email copy went instead. One is a bad number or a blocked line: check the number with the customer. Many at once is Telnyx or the 10DLC campaign: check the Telnyx status page and the portal. Retry within a day, or let it go.
- `review.post_reply` and `photo.process`: the worker died in the middle, or the account lost its Google access. An ordinary refusal by Google doesn't alert: the owner is told, and it shows under "Needs you". Retry if the console offers it.
- `call.process` and `call.sweep`: an owner may not have been told about a missed call. Retry today, it is a job they could lose.
- `calls.provision`: a new Pilot + Calls customer has no call line. Check the Telnyx balance and that numbers exist in their area code, then retry.
- `calls.release`: a call line wasn't given back after a move to Pilot. It costs about $1 a month. Retry.
- `billing.ended_notice`: someone whose subscription ended may not know their account is about to close and be deleted. Retry today. If it fails again, write to them yourself.
- `billing.notice`: an email that has to announce a charge (trial started, trial ending, yearly renewal) didn't go. Fix the cause, usually Postmark, and retry before the charge. If you can't, write to them yourself.
- `announcement.send`: a customer didn't get your notice about a price or terms change. Fix the cause, usually Postmark or the stream ID in `POSTMARK_NOTICES_STREAM`, then retry it, or send again from the notice's page. Nobody gets it twice. If it can't be fixed, call or write to them before the change starts.
- `account.signup_email`: someone who asked for a sign-up or sign-in link didn't get it. Many at once is Postmark: a wrong token, or sending paused. Once it works, use "Email them a sign-in link" on the customer's page.
- `message.email_copy`: a text's email copy didn't go. The text itself is not affected. Many at once is Postmark, as above.
- `ops.digest`: your own morning email couldn't be sent, so "no email" doesn't mean "all clear". Open `/ops`. Then look at Postmark: your own address may be blocked there, because it bounced once or an email was marked as spam (Postmark, the server, the `outbound` stream, Suppressions).
- `hours.post`: a change to someone's hours may not have reached Google. The owner is told when it fails. Look at the customer's page before you retry.
- `backup.run`: this week's copy of the database outside the host failed three times. It is tried again tomorrow, and the last good copy is still there. "Access denied" is the storage key or the bucket, "doesn't open" means the file arrived damaged. Fix it within the week.
- `backup.tidy`: old copies couldn't be deleted. They hold details of people who left, so fix the storage key (it needs permission to list and delete) or delete copies older than 28 days in the bucket by hand. With a bucket lock, check it is shorter than `BACKUP_KEEP_DAYS`.
- `retention.purge`: old Google content wasn't deleted. It runs again tomorrow. Two days in a row breaks the 30 day limit: read the error (storage or database), fix it and retry.

### no good copy of the database for more than a week

- **Means:** no copy outside the host has worked for 8 days. Nothing is lost, but if the host went away now you would lose more than a week. It comes once a day until a copy works.
- **Check:** `/ops/jobs` for "Copying the database to other storage" and its error, then the storage provider's status page and whether the key or the bucket was changed.
- **Do:** fix it, then in the worker's shell run `node dist/scripts/backup.js run`. It makes a copy at once and says what it holds.

### a setup that was never finished isn't cancelled yet: the card may be charged

- **Means:** someone added a card, never finished setting up, and was told they won't be charged. Their charge is less than three hours away (or just past) and our cancel hasn't gone through. Nearly always Stripe is down or refusing us.
- **Check:** `chargeAt` in the alert, and `subscriptionId` in Stripe. Stripe takes the money about an hour after a trial ends.
- **Do:** if Stripe's dashboard works, cancel the subscription there now, immediately and not at the end of the period. The account then closes by itself. If the money was taken, refund it (see "Giving a refund").

### someone who never finished setup was charged: refund them

- **Means:** we were too late, and Stripe took the first payment from someone we had promised not to charge. The subscription is cancelled and the owner has an email saying the money is on its way back.
- **Do:** refund it today, all of it (see "Giving a refund"). Then find out why the cancel was late: the worker or Stripe was down for hours.

### someone paid again while their account was closing: refund them

- **Means:** a lapsed account was being closed, and in those seconds its owner finished an old checkout. The new subscription is cancelled with the account.
- **Do:** refund the new payment today, all of it (see "Giving a refund"), and write to them: they wanted to stay, so ask them to sign up again.

### an owner asked for a refund by text

- **Means:** they texted something like "I want my money back". They got one text saying that we'll email them, where the rule is, and that CANCEL ends the plan. Nothing was refunded.
- **Check:** `firstCharge` in the alert against the 30 days, and the payment in Stripe.
- **Do:** email them within a business day. If it is within 30 days of the first payment, refund it (see "Giving a refund"). If not, say so and why. If they haven't been charged, tell them that.

### could not cancel a subscription on a closed account

- **Means:** someone paid through an old checkout tab after their account closed, and Stripe refused our cancel. They would be charged for nothing.
- **Check:** find `subscriptionId` in Stripe.
- **Do:** cancel it there and refund anything it charged.

### card dispute: work paused for the account

- **Means:** a cardholder disputed a payment with their bank. We stopped drafting and posting for the account. The owner wasn't texted, because the person who disputed may be someone else.
- **Check:** the dispute in Stripe: the reason, the amount and the deadline to answer.
- **Do:** answer it in Stripe before the deadline, or accept it. The consent records, texts and posted replies on the customer's page are your evidence. If it's a mix-up, call the owner. If it was refunded or settled, use "Clear the dispute hold".

### card dispute for an unknown customer

- **Means:** a dispute arrived for a Stripe customer we have no account for, so nothing was paused.
- **Check:** the dispute in Stripe, then search `/ops/customers` for the cardholder's email.
- **Do:** answer it in Stripe. If you find the account, put it on hold or close it.

### card dispute lost: work stays paused until someone clears the hold or closes the account

- **Means:** the bank gave the money back. The account is still on hold and waits for your decision.
- **Do:** if it was a misunderstanding and they want to stay, use "Clear the dispute hold". Otherwise use "Close the account", which also cancels the subscription so there isn't a second dispute.

### card dispute over: the account isn't on hold for it

- **Means:** a dispute ended after you had already cleared its hold (or before it ever caused one). Work goes on as it was. The status in the alert says who the bank sided with.
- **Do:** nothing, unless it was lost and you'd rather not keep them as a customer.

### card dispute closed, but the account is still on hold

- **Means:** this dispute ended, but another one on the same account is open or was lost, or this one ended in a way we don't treat as a win.
- **Check:** the disputes on the customer's page.
- **Do:** as above: clear the hold or close the account.

### scheduler step … failed

- **Means:** one part of the five minute round failed. The other parts still ran and it tries again in five minutes. `summaries` matters most on a Monday morning. `closings` and `purge` carry Google's deadlines.
- **Check:** whether it repeats. Once is a passing database error.
- **Do:** if it repeats, read the error. It is almost always the database (full, restarting, out of connections). Check it at the host.

### unhandled rejection

- **Means:** a bug: something failed where no code was waiting for it. The app keeps running.
- **Check:** the log around that time, and `/readyz`.
- **Do:** if it repeats or `/readyz` fails, restart the service. Then have the bug fixed, with the error from the alert.

### the worker has stopped: no texts, replies or posts are going out

- **Means:** the worker hasn't checked in for three minutes. Texts from owners are still received and saved, and wait.
- **Check:** the worker service at the host.
- **Do:** restart it. Waiting jobs run by themselves, the most urgent first. If it stops again, read its last log lines.

### queue far behind

- **Means:** the worker is running, but some job has waited more than 15 minutes. On a Monday morning this can be the summaries.
- **Check:** "Jobs waiting" on `/ops`, twice, a few minutes apart. Falling is fine.
- **Do:** if it isn't falling, look for one outside service timing out on the failed jobs page, then restart the worker.

### … is waiting for a service that isn't answering

- **Means:** Google, the photo storage, Anthropic or Postmark has been failing for about 15 minutes. Approved replies, photos, hours changes and emails wait and are tried again for about an hour and a half. Owners with something on its way to Google were told once, by text, that it isn't up yet and that they needn't send it again.
- **Check:** the error in the alert says which service. Then its status page: status.cloud.google.com, cloudflarestatus.com, status.anthropic.com or status.postmarkapp.com.
- **Do:** nothing if the service is having an outage. If it isn't, look at the failed jobs page: a job that gave up can be started again there once the service is back.

### missed-call alerts late

- **Means:** an owner has waited more than two minutes to hear about a missed call.
- **Do:** the same as the two entries above, sooner.

### database unreachable from the web service

- **Means:** nothing works until it is back: no sign-in, no texts in or out.
- **Check:** the database at the host.
- **Do:** wait out a restart, or free space or connections. Stripe and Google send what they couldn't deliver again for days. Telnyx gives up within seconds: once it is back, look in its portal for texts received meanwhile, STOP and CANCEL first.

### texts are being refused because of our number, campaign or account at Telnyx

- **Means:** no owner is getting texts. It is our side: the balance, the number or the 10DLC campaign.
- **Check:** the balance and the campaign status in the Telnyx portal, with the code from the alert.
- **Do:** top up or answer what the campaign review asks. Texts from the last day can be retried from the failed jobs page.

### many texts aren't being delivered: a carrier may be filtering us

- **Means:** in the last hour several owners' texts were accepted by Telnyx but dropped by a carrier.
- **Check:** the codes in the alert and which carrier they share, in the Telnyx portal.
- **Do:** open a ticket with Telnyx with a few message ids. The email copies still go.

### the … process crashed and is restarting

- **Means:** the web service or the worker stopped on an error and the host is starting a new one. Jobs in hand are picked up again within ten minutes.
- **Check:** that it came back: `/readyz`, and "Worker last checked in" on `/ops`.
- **Do:** if it crashes again and again, go back to the last release at the host, then have it fixed.

### a page or webhook failed

- **Means:** one of our addresses answered with an error. `route` says which. At most one alert an hour per address.
- **Check:** the log for the `reqId`. A webhook address (`/webhooks/…`) matters most: Stripe and Google try again for days, Telnyx only for a few seconds.
- **Do:** if it's a webhook, fix it within a day, then resend the failed events from Stripe. For `/webhooks/telnyx`, act the same hour, and look in the Telnyx portal for the texts that didn't get through, STOP and CANCEL first.

### a text from an owner could not be handled: find it in the Telnyx portal by this id

- **Means:** an owner texted us and we failed every time we tried to deal with it. It could be a STOP.
- **Check:** the message id in the Telnyx portal: who sent it and what it says.
- **Do:** if it says STOP or CANCEL, close the account in the console the same day. If it's an answer to a draft, let the owner know by phone or email that it didn't arrive.

### … failed: customers may be unable to pay

- **Means:** Stripe refused to open checkout or the billing page. If a price id is wrong or the customer portal is off, this stops everyone.
- **Check:** the error, then the Stripe status page.
- **Do:** fix the price id or turn the portal on in Stripe. Then email the customer in the alert a sign-in link so they can try again.

### ending a trial early at an owner's request failed

- **Means:** someone whose business had a free trial before chose to start paying today, and Stripe didn't answer properly. They were asked to try again in a minute.
- **Check:** their subscription in Stripe. If it is active, the payment went through and their setup page moves on when they try again. It can't charge them twice.
- **Do:** nothing if it was once and they got through. Several in a row is Stripe, or a key without permission to update subscriptions.

### Stripe is charging someone who has no account here

- **Means:** the daily comparison with Stripe found a running subscription that belongs to nobody here, or to an account that is closed. They pay and get nothing.
- **Check:** `customerId` in Stripe: who it is, and whether the subscription was made by hand or in a test.
- **Do:** if they left, cancel the subscription now and refund what it took since (see "Giving a refund"). If you made it by hand, end it and have them sign up on the website.

### Stripe prices don't match what our pages say

- **Means:** a price id in the settings charges something other than what our pages promise. Checked when the app starts.
- **Do:** correct the `STRIPE_PRICE_…` setting and restart before anyone else signs up. Refund the difference to anyone charged the wrong amount.

### Google refuses to show a profile

- **Means:** sign-in still works but Google won't show us this profile. The owner stopped being a manager, or Google suspended or unverified it. We tell the owner if it lasts a day.
- **Check:** search for the business on Google Maps.
- **Do:** if it's gone, tell the owner it looks suspended and that they can appeal with Google. If many arrive at once, check our own API access in Google Cloud.

### call line over its monthly limit: no longer taking messages

- **Means:** this line used more minutes this month than we allow. Callers now hear a short notice.
- **Check:** the calls on the customer's page: one number over and over is a robocaller.
- **Do:** if they are real calls, talk to the owner, or raise `CALLS_MINUTES_MAX` (it counts for every line) on both services. If not, leave it until next month.

## Look when you have a minute

### an owner told us how it's going

- **Means:** they answered the one question we text about a week after their first reply went up. They got a thank you that says a person reads it, so read it.
- **Do:** open the link in the alert. The words are on their page, not in the alert. If something is wrong, call or write to them yourself the same day. The app won't ask again.

### a business that had a free trial before is having another: the new owner says they took it over

- **Means:** the Google profile had its trial on an earlier account, and this owner, with another Google login, says the business is theirs now. We take their word once for each profile, and they keep their trial.
- **Check:** their page, and if you care to, the business name on the earlier account (search for it). A different person is what you'd expect to see.
- **Do:** usually nothing. If it is plainly the same person, talk to them. Don't charge them without telling them first.

### daily text cap reached

- **Means:** an account reached the most texts we send in a day, so this one was dropped, email copy included. That many texts is nearly always a loop or a flood.
- **Check:** the texts on the customer's page. `kind` says what was dropped.
- **Do:** if they repeat, put the account on hold and have the bug fixed. If they're real, tell the owner what they missed.

### missed-call text cap reached: alerts going by email

- **Means:** a Pilot + Calls customer had so many missed-call texts in a day that the next ones go to their email only. They got one text saying so.
- **Check:** the calls on the customer's page. One number again and again is a robocaller. Many different ones is a busy day, or forwarding that sends every call.
- **Do:** for a robocaller, tell the owner how to block the number on their phone. If every call is being forwarded, help them set up forwarding again.

### duplicate subscription cancelled

- **Means:** someone finished checkout twice. We kept the first subscription and cancelled the second.
- **Check:** the cancelled subscription in Stripe. One that began with a trial charged nothing.
- **Do:** refund it in Stripe if it was charged.

### subscription on a closed account cancelled

- **Means:** someone finished an old checkout tab after closing their account, and we cancelled it.
- **Do:** refund it in Stripe if it was charged. If they meant to come back, they can sign up again.

### card dispute closed for an unknown customer

- **Means:** the end of a dispute we couldn't match to an account.
- **Do:** nothing here. The result is in Stripe.

### review draft failed; sent without a draft

- **Means:** the AI couldn't write a reply, so the owner got the review and was asked to write their own. Nothing was lost.
- **Check:** whether it repeats. It comes once an hour at most, and the next one says how many more there were. Several in an hour is an Anthropic outage, an empty balance or a wrong key.
- **Do:** for one, nothing. For many, check the Anthropic console.

### voice number release failed

- **Means:** Telnyx didn't take back a number whose hold had ended. It is tried again every day.
- **Do:** nothing the first time. If the same error comes three days in a row, release the number in the Telnyx portal. It costs about $1 a month.

### voice number order still pending after a day

- **Means:** we ordered a call line and Telnyx hasn't finished the order, so a paying customer has no line yet.
- **Check:** the order id in the Telnyx portal.
- **Do:** cancel a stuck order there or ask Telnyx support. Tell the customer it's on its way.

### call line using far more minutes than usual

- **Means:** a warning before the monthly limit.
- **Check:** the calls on the customer's page for one number over and over.
- **Do:** usually nothing. If it's a robocaller, tell the owner how to block the number on their phone.

## Giving a refund

The rule: the first payment, in full, if they ask within 30 days of it. A yearly plan's first payment counts the same. The exact words are in `REFUND_POLICY_TEXT`.

1. Open the customer in `/ops`. "First payment" says about when it was and whether the 30 days are over. Then **Open in Stripe** and find the payment. If they ask by email, make sure the address is the one on the account.
2. In Stripe: the payment's menu (⋯), **Refund payment**, the full amount, reason "Requested by customer". Stripe keeps its card fee.
3. If the bank already has a dispute open on that payment, don't refund it: accept the dispute instead, or they get the money twice.
4. **A refund doesn't end the plan.** Unless they want to stay, use **Close the account** in `/ops` the same day. Otherwise their card is charged again at the next renewal. Closing ends the subscription, removes our access to Google and deletes their data, and they get an email that says so. If they want to stay, leave the account alone: nothing in it changes.
5. Write to them: the amount, and that their bank can take 5 to 10 business days to show it.
6. **Write a note** on their page, so it leaves the "Needs you" list.
7. Someone who got the service doesn't get a second free trial if they come back.

## Inviting someone

1. `/ops`, Invites: first name, business name, and their mobile or email if you have it. 30 free days unless you change it.
2. Read the notes at the top of the invite. It says when that person already has an account, or had a trial before.
3. Send the message from your own phone or mail. The app never does.
4. Come back to the list to see who hasn't opened it, who has, which setup step they are on and who is live. Someone stuck for more than a day is on the overview with words you could send.

A link that was used, withdrawn or two weeks old doesn't work any more: make a new one. Someone who never finished setup and was cancelled needs a new one too, and still gets their free days.

When the web app is down: `npm run ops -- invites` and `npm run ops -- invite new "Maria" "Rivera Plumbing"`, with `PUBLIC_BASE_URL` set as well as `DATABASE_URL`.

## Announcing a price or terms change

1. `/ops`, **Notices**, **Write one**. Give the old and the new price, or what changes in the terms, in plain words.
2. Pick a day at least 30 days away. The form refuses anything sooner, and so does the send button if you wait too long.
3. Send yourself the test and read it in your inbox. Any edit after that needs a new test. No test after a few minutes: look at `/ops/jobs`. A wrong `POSTMARK_NOTICES_STREAM` shows up here.
4. Type `SEND` and the number, and send. A thousand emails take about five minutes.
5. Come back the next day. Reach everyone under "Not reached" by phone or another address, and note on paper that you did.
6. New customers who sign up before the change don't have it. The page offers to send it to them: do that a few days before the change at the latest.
7. On the day: the new price in Stripe and in the code, or the new terms and `LEGAL_EFFECTIVE_DATE`.

## Before you go live

Four things tell you when something breaks, because each one can be what is down: the app's alerts (Slack or email), the morning email, the host's own notifications and a monitor outside the host.

- At Render: workspace home, **Integrations**, **Notifications**: email, "Only failure notifications". It writes when a deploy fails or a service is unhealthy.
- Any uptime monitor: `/readyz` and `/workerz` of your site, every 5 minutes, telling your phone.

1. After each new account: `npm run doctor` on your own computer (README, "Before you go live").
2. After the first deploy: `/ops/setup`, "Still setting up". Fix everything under "Needs fixing", then work through "Look at these yourself" once.
3. When the campaign is approved, when Google approves, and after you switch Stripe to live: run it again. The last time as "About to open", with the AI question on. Open sign-up when nothing needs fixing.
4. Go through one sign-up yourself, card included, before anyone else does. No check replaces that.

## Good news, nothing to do

### card dispute closed in our favour: work resumed

- **Means:** the dispute was won and drafts and posts have started again by themselves.
- **Do:** nothing.

## Not an alert, but you will see it

- **"The worker looks down" on `/ops`, or `/workerz` failing:** the worker hasn't checked in for three minutes. Nothing is texted or posted until it does. Restart it at the host and watch "Worker last checked in". Waiting jobs run by themselves once it is back.
- **"The worker is running but behind" on `/ops`:** jobs are waiting longer than they should. Look at "Jobs waiting" again in ten minutes. If it keeps growing, read the worker's log for one job failing over and over, then add a second worker at the host.
- **A name under "Needs you" with a subscription that ended:** the owner has been told and has until the closing date to restart. Nothing to do, unless you want to call them.
- **A name under "Needs you" that never finished setup:** a call can save the sale. If nobody does anything, the trial is cancelled before the charge and they can start again.
- **The monitor says `/readyz` is down:** nobody can open the site, and texts from owners get lost: Telnyx gives up after a few quick tries. Look at the web service at the host first: a failed deploy (go back to the last one), then its last log lines. If it runs, it is the database. Afterwards, look in the Telnyx portal for texts received meanwhile, STOP and CANCEL first. Stripe sends its own again for 3 days.
- **The monitor says `/workerz` is down and `/readyz` is fine:** the entry above, "The worker looks down".
- **No alerts and no Monday email:** a quiet week still has a Monday email. If it didn't come, check the worker, then `OPERATOR_EMAILS` on the worker service, then Postmark.

## Bring the database back from a copy

For when the database is gone and the host can't bring it back. If the host still can (Render: the database's Recovery page), use that: it loses minutes, a copy loses up to a week. Allow an hour.

You need: the private backup key, `TOKEN_ENCRYPTION_KEY`, `SESSION_SECRET` and `TRIAL_HASH_SECRET` from your password manager, and the `BACKUP_S3_` values.

1. **Stop everything.** Suspend the worker, and turn on maintenance mode for the web service. Both stay that way until step 6.
2. **Make a new, empty Postgres database,** version 17, in the same region. Never restore over the old one: the command refuses a database with anything in it.
3. **Load the newest copy.** In a shell on your own computer, in this repository after `npm ci` (allow your own address in the new database's access list first, and take it out again after), or in the worker's shell at a new host:

   ```sh
   export BACKUP_S3_BUCKET=... BACKUP_S3_ENDPOINT=... BACKUP_S3_ACCESS_KEY_ID=... BACKUP_S3_SECRET_ACCESS_KEY=...
   export BACKUP_PRIVATE_KEY=...
   RESTORE_DATABASE_URL='postgres://...' RESTORE_DATABASE_SSL=require npm run backup -- restore latest
   ```

   (`node dist/scripts/backup.js restore latest` in the image.) It prints when the copy was made and how many rows of each kind went in. Everything goes in or nothing does. If it says the copy doesn't open, check the key, then run `npm run backup -- list` and restore the one before by name.
4. **Point the app at it.** Set `DATABASE_URL` on both services, and the three secrets if the host is new too. Without the old `TOKEN_ENCRYPTION_KEY` every owner has to connect Google again. Deploy.
5. **Catch up with Stripe, before the worker runs.** In the web service's shell: `node dist/scripts/backup.js catch-up`. It asks Stripe how every subscription stands now. People who left since the copy are closed again, instead of getting texts. It also lists anyone who signed up after the copy: they are being charged and have no account here. Write to them and ask them to sign up again, or cancel and refund in Stripe. And it lists customers whose setup wasn't finished when the copy was made: they may have finished since, so the rule that cancels unfinished setups leaves them alone. Ask them to go through the last steps again. Don't skip this step: without it the worker cancels them.
6. **Start again.** Resume the worker, turn maintenance mode off, open `/ops`. Within a few hours every profile is read and reviews that need an answer are drafted again.
7. **By hand, the same day.** In the Telnyx portal, look through texts received since the copy for STOP or CANCEL and close those accounts (Telnyx blocks texts to anyone who sent STOP by itself). Orders for call lines made since are in Telnyx too. If the copy is more than a day old, email customers: what they changed since then (a new number, auto-replies, hours) has to be done again.

Not in a copy, and normal to miss: review text and ratings, the wording of drafts and posted replies (they are on Google), callers' details, sign-in links, work that was under way, and the business name as Google has it, which comes back with the next daily profile check.

**Last practiced:** December 27, 2026, on Node 24 and Postgres 16 on one computer, with a stand-in for the storage and made-up customers. Not yet on Render, Postgres 17 or R2: do it once there before launch.

| Step | Result |
| --- | --- |
| `backup.js run`, 370 MB database, 744,000 rows | 10 seconds, one 32.6 MB file, read back and checked |
| The same inside a working worker, 1.34 million rows | 30 seconds, 56.6 MB, the whole worker peaked at 315 MB of its 512 |
| `backup.js check latest` with the wrong key | refused: "the copy doesn't open" |
| `backup.js restore latest` into an empty database | 21 seconds, 198 MB of memory, every count the same |
| The same again, into the now full database | refused: "that database isn't empty" |
| `migrate-cli.js` on the restored database | "Database is up to date" |
| Compared with the original | same tables, columns and indexes, the same 300,000 texts to the letter, no review text, drafts or profile names |
| The built app started on it | `/readyz` 200, the site and sign-in page open, `ops.js status` showed 1,800 paying and 200 closed |
