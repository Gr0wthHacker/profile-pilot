# Runbook

One entry for each alert the app can send, by its title. Alerts go to `ALERT_WEBHOOK_URL`, or to the log as `"alert": true` when that isn't set. In a title, `…` stands for the part that changes.

An alert carries an `accountId` or a job id. Open `/ops/customers/<accountId>`, or `/ops/jobs` for a job. When the web app is down, use `npm run ops -- customer <accountId>` and `npm run ops -- failed-jobs`.

A test (`test/runbook.test.ts`) fails when an alert in the code has no entry here.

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
- `hours.post`: a change to someone's hours may not have reached Google. The owner is told when it fails. Look at the customer's page before you retry.
- `retention.purge`: old Google content wasn't deleted. It runs again tomorrow. Two days in a row breaks the 30 day limit: read the error (storage or database), fix it and retry.

### a setup that was never finished isn't cancelled yet: the card may be charged

- **Means:** someone added a card, never finished setting up, and was told they won't be charged. Their charge is less than three hours away (or just past) and our cancel hasn't gone through. Nearly always Stripe is down or refusing us.
- **Check:** `chargeAt` in the alert, and `subscriptionId` in Stripe. Stripe takes the money about an hour after a trial ends.
- **Do:** if Stripe's dashboard works, cancel the subscription there now, immediately and not at the end of the period. The account then closes by itself. If the money was taken, refund it (see "Giving a refund").

### someone who never finished setup was charged: refund them

- **Means:** we were too late, and Stripe took the first payment from someone we had promised not to charge. The subscription is cancelled and the owner has an email saying the money is on its way back.
- **Do:** refund it today, all of it (see "Giving a refund"). Then find out why the cancel was late: the worker or Stripe was down for hours.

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

### missed-call alerts late

- **Means:** an owner has waited more than two minutes to hear about a missed call.
- **Do:** the same as the two entries above, sooner.

### database unreachable from the web service

- **Means:** nothing works until it is back: no sign-in, no texts in or out.
- **Check:** the database at the host.
- **Do:** wait out a restart, or free space or connections. Telnyx, Stripe and Google send what they couldn't deliver again for a while.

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
- **Check:** the log for the `reqId`. A webhook address (`/webhooks/…`) matters most: Stripe, Telnyx and Google try again for a while and then stop.
- **Do:** if it's a webhook, fix it within a day, then resend the failed events from the Stripe or Telnyx portal.

### a text from an owner could not be handled: find it in the Telnyx portal by this id

- **Means:** an owner texted us and we failed every time we tried to deal with it. It could be a STOP.
- **Check:** the message id in the Telnyx portal: who sent it and what it says.
- **Do:** if it says STOP or CANCEL, close the account in the console the same day. If it's an answer to a draft, let the owner know by phone or email that it didn't arrive.

### … failed: customers may be unable to pay

- **Means:** Stripe refused to open checkout or the billing page. If a price id is wrong or the customer portal is off, this stops everyone.
- **Check:** the error, then the Stripe status page.
- **Do:** fix the price id or turn the portal on in Stripe. Then email the customer in the alert a sign-in link so they can try again.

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
- **Do:** if they are real calls, raise the limit or talk to the owner. If not, leave it until next month.

## Look when you have a minute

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
- **Check:** whether it repeats. Several in an hour is an Anthropic outage, an empty balance or a wrong key.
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

1. Open the customer in `/ops`, then **Open in Stripe**. Find the payment. If they ask by email, make sure the address is the one on the account.
2. In Stripe: the payment's menu (⋯), **Refund payment**, the full amount, reason "Requested by customer". Stripe keeps its card fee.
3. If the bank already has a dispute open on that payment, don't refund it: accept the dispute instead, or they get the money twice.
4. **A refund doesn't end the plan.** Unless they want to stay, use **Close the account** in `/ops` the same day. Otherwise their card is charged again at the next renewal. Closing ends the subscription, removes our access to Google and deletes their data, and they get an email that says so. If they want to stay, leave the account alone: nothing in it changes.
5. Write to them: the amount, and that their bank can take 5 to 10 business days to show it.
6. Someone who got the service doesn't get a second free trial if they come back.

## Announcing a price or terms change

1. `/ops`, **Notices**, **Write one**. Give the old and the new price, or what changes in the terms, in plain words.
2. Pick a day at least 30 days away. The form refuses anything sooner, and so does the send button if you wait too long.
3. Send yourself the test and read it in your inbox. Any edit after that needs a new test. No test after a few minutes: look at `/ops/jobs`. A wrong `POSTMARK_NOTICES_STREAM` shows up here.
4. Type `SEND` and the number, and send. A thousand emails take about five minutes.
5. Come back the next day. Reach everyone under "Not reached" by phone or another address, and note on paper that you did.
6. New customers who sign up before the change don't have it. The page offers to send it to them: do that a few days before the change at the latest.
7. On the day: the new price in Stripe and in the code, or the new terms and `LEGAL_EFFECTIVE_DATE`.

## Good news, nothing to do

### card dispute closed in our favour: work resumed

- **Means:** the dispute was won and drafts and posts have started again by themselves.
- **Do:** nothing.

## Not an alert, but you will see it

- **"The worker looks down" on `/ops`, or `/workerz` failing:** the worker hasn't checked in for three minutes. Nothing is texted or posted until it does. Restart it at the host and watch "Worker last checked in". Waiting jobs run by themselves once it is back.
- **"The worker is running but behind" on `/ops`:** jobs are waiting longer than they should. Look at "Jobs waiting" again in ten minutes. If it keeps growing, read the worker's log for one job failing over and over, then add a second worker at the host.
- **A name under "Needs you" with a subscription that ended:** the owner has been told and has until the closing date to restart. Nothing to do, unless you want to call them.
- **A name under "Needs you" that never finished setup:** a call can save the sale. If nobody does anything, the trial is cancelled before the charge and they can start again.
- **No alerts and no Monday email:** a quiet week still has a Monday email. If it didn't come, check the worker, then `OPERATOR_EMAILS` on the worker service, then Postmark.
