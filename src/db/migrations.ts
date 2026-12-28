/**
 * `breaking: true` means the build before this one can't run against the new schema (a column it reads is
 * gone, say). Leave it out for anything that only adds: then a deploy can be rolled back without touching
 * the database. Old web processes keep running for a minute while a new one starts, so make breaking
 * changes in two deploys: first stop using the thing, then remove it.
 */
export type Migration = { id: string; sql: string; breaking?: boolean };

/**
 * Schema migrations, applied in order. Kept in TypeScript so they ship inside the build.
 *
 * Data rules from the spec:
 * - Google tokens are stored encrypted (accounts.google_*_token_enc).
 * - Review text, reviewer names, metrics and other Google API content live only in
 *   `api_content` (or in message bodies flagged `contains_api_content`) and are purged
 *   or redacted after 30 days.
 * - Consent records, message logs and our own drafts are kept for the life of the account.
 */
export const migrations: Migration[] = [
  {
    id: "001_init",
    sql: `
CREATE TABLE accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  owner_name text NOT NULL,
  business_name text,
  mobile text NOT NULL,
  email text NOT NULL,
  timezone text NOT NULL DEFAULT 'America/New_York',
  status text NOT NULL DEFAULT 'pending', -- pending | active | cancelled | deleted
  texting_line text NOT NULL,
  sms_opt_in_at timestamptz,
  sms_opted_out_at timestamptz,
  opt_in_prompted_at timestamptz,
  consent_at timestamptz,
  google_sub text,
  google_email text,
  google_account_name text,   -- accounts/123
  google_location_id text,    -- 456 (from locations/456)
  google_location_title text,
  google_refresh_token_enc text,
  google_access_token_enc text,
  google_token_expires_at timestamptz,
  stripe_customer_id text,
  stripe_subscription_id text,
  billing_status text NOT NULL DEFAULT 'none', -- none | trialing | active | past_due | canceled | unpaid | incomplete
  trial_ends_at timestamptz,
  deletion_requested_at timestamptz,
  deleted_at timestamptz
);
CREATE UNIQUE INDEX accounts_mobile_live ON accounts (mobile) WHERE status <> 'deleted';
CREATE UNIQUE INDEX accounts_google_sub_live ON accounts (google_sub) WHERE status <> 'deleted' AND google_sub IS NOT NULL;
CREATE INDEX accounts_location ON accounts (google_location_id);
CREATE INDEX accounts_stripe_customer ON accounts (stripe_customer_id);

CREATE TABLE consent_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  kind text NOT NULL,       -- post_and_reply | sms_opt_in | sms_opt_out
  granted boolean NOT NULL,
  text_shown text NOT NULL, -- exact wording the owner agreed to
  source text,              -- ip address or inbound message id
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  direction text NOT NULL,  -- in | out
  kind text NOT NULL,       -- e.g. review_prompt, reply_posted, summary, owner_text, photo_in
  body text NOT NULL,
  media_count int NOT NULL DEFAULT 0,
  contains_api_content boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'logged', -- out: queued, sent or failed. in: logged
  provider_id text,
  email_copy_status text,   -- out only: queued | sent | failed | skipped
  email_text text,          -- out only: a longer email body when it differs from the text
  error text,
  created_at timestamptz NOT NULL,
  sent_at timestamptz,
  redacted_at timestamptz
);
CREATE UNIQUE INDEX messages_provider_in ON messages (provider_id) WHERE direction = 'in' AND provider_id IS NOT NULL;
CREATE INDEX messages_account_time ON messages (account_id, created_at DESC);

CREATE TABLE api_content (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  kind text NOT NULL,       -- review
  ref text NOT NULL,        -- review resource name
  data jsonb NOT NULL,
  fetched_at timestamptz NOT NULL,
  UNIQUE (account_id, kind, ref)
);

CREATE TABLE review_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  review_name text NOT NULL,       -- accounts/a/locations/l/reviews/r
  star_rating int NOT NULL,
  draft_text text NOT NULL,
  final_text text,
  status text NOT NULL,            -- queued | awaiting | approved | posted | skipped | expired | failed | rejected
  decision text,                   -- yes | edit | skip | timeout
  reply_state text,                -- PENDING | APPROVED | REJECTED (from Google)
  reply_state_reason text,
  error text,
  created_at timestamptz NOT NULL,
  prompted_at timestamptz,
  expires_at timestamptz,
  decided_at timestamptz,
  posted_at timestamptz,
  UNIQUE (account_id, review_name)
);
CREATE INDEX review_drafts_status ON review_drafts (account_id, status);

CREATE TABLE photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  inbound_message_id uuid REFERENCES messages(id),
  source_url text,
  storage_key text,
  content_type text,
  bytes int,
  width int,
  height int,
  owner_text text,
  caption text,
  media_name text,
  post_name text,
  post_url text,
  status text NOT NULL,            -- received | posted | failed | rejected
  error text,
  created_at timestamptz NOT NULL,
  posted_at timestamptz,
  storage_deleted_at timestamptz
);

CREATE TABLE weekly_summaries (
  account_id uuid NOT NULL REFERENCES accounts(id),
  week_key text NOT NULL,          -- ISO week of the Monday it was sent, e.g. 2026-W49
  sent_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, week_key)
);

CREATE TABLE oauth_states (
  state text PRIMARY KEY,
  account_id uuid REFERENCES accounts(id),
  purpose text NOT NULL,           -- connect | login
  created_at timestamptz NOT NULL
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued', -- queued | running | done | failed
  run_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  dedupe_key text,
  last_error text,
  locked_at timestamptz,
  created_at timestamptz NOT NULL,
  finished_at timestamptz
);
CREATE UNIQUE INDEX jobs_dedupe ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX jobs_runnable ON jobs (status, run_at, seq);
`,
  },
  {
    id: "002_hardening",
    sql: `
ALTER TABLE jobs ADD COLUMN lock_token text;
ALTER TABLE accounts ADD COLUMN session_version int NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN billing_event_at timestamptz;      -- created time of the newest Stripe event applied
ALTER TABLE accounts ADD COLUMN google_disconnected_at timestamptz; -- refresh token stopped working
ALTER TABLE accounts ADD COLUMN offboard_at timestamptz;           -- STOP grace period ends; START before then keeps the account
ALTER TABLE accounts ADD COLUMN last_info_reply_at timestamptz;     -- rate limit for automatic "got it" replies
ALTER TABLE accounts ADD COLUMN google_reconnect_texted_at timestamptz;
ALTER TABLE review_drafts ADD COLUMN pending_edit text;            -- an edit the owner texted, waiting for YES
ALTER TABLE review_drafts ADD COLUMN yes_confirm_asked_at timestamptz; -- a YES arrived seconds after this draft was sent; we asked again
ALTER TABLE review_drafts ALTER COLUMN star_rating DROP NOT NULL;  -- Google data: cleared after 30 days
ALTER TABLE oauth_states ADD COLUMN browser_hash text;             -- hash of a nonce cookie set on the browser that started the flow

CREATE TABLE stripe_events (
  id text PRIMARY KEY,
  type text NOT NULL,
  received_at timestamptz NOT NULL
);

CREATE TABLE rate_events (
  bucket text NOT NULL,     -- e.g. signup:ip:1.2.3.4, outbound:<account id>
  at timestamptz NOT NULL
);
CREATE INDEX rate_events_bucket ON rate_events (bucket, at);
`,
  },
  {
    id: "003_calls",
    sql: `
-- Calls tier ($39): one voice-only number per owner for missed-call catching.
ALTER TABLE accounts ADD COLUMN plan text NOT NULL DEFAULT 'pilot'; -- pilot | calls
ALTER TABLE accounts ADD COLUMN voice_number text;
ALTER TABLE accounts ADD COLUMN carrier text;
ALTER TABLE accounts ADD COLUMN forwarding_verified_at timestamptz;
CREATE UNIQUE INDEX accounts_voice_number_live ON accounts (voice_number) WHERE voice_number IS NOT NULL AND status <> 'deleted';

CREATE TABLE voice_events (
  event_id text PRIMARY KEY,
  received_at timestamptz NOT NULL
);

CREATE TABLE calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  call_control_id text NOT NULL UNIQUE,
  caller text NOT NULL,
  status text NOT NULL,             -- in_progress | ended | processed
  step text,
  recordings_started int NOT NULL DEFAULT 0,
  caller_name text,
  job text,
  urgency text,
  summary text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  processed_at timestamptz
);
CREATE INDEX calls_account_time ON calls (account_id, started_at);

CREATE TABLE call_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id uuid NOT NULL REFERENCES calls(id),
  prompt text NOT NULL,             -- name | job | urgency
  provider_url text,
  storage_key text,
  transcript text,
  created_at timestamptz NOT NULL,
  deleted_at timestamptz,
  UNIQUE (call_id, prompt)
);

CREATE TABLE forwarding_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  call_control_id text,
  status text NOT NULL,             -- calling | verified | answered | failed
  started_at timestamptz NOT NULL,
  finished_at timestamptz
);
`,
  },
  {
    id: "004_round4",
    sql: `
ALTER TABLE photos ADD COLUMN post_started_at timestamptz;          -- set just before createLocalPost; a retry looks for that post first
ALTER TABLE accounts ADD COLUMN auto_reply_at timestamptz;          -- opted in to auto-replies for 4 and 5 star reviews with no text
ALTER TABLE accounts ADD COLUMN billing_interval text NOT NULL DEFAULT 'month'; -- 'month' or 'year'
ALTER TABLE accounts ADD COLUMN checkout_reminder_at timestamptz;   -- emailed once after an abandoned Stripe Checkout
ALTER TABLE accounts ADD COLUMN resume_nonce text;                  -- one-time setup link from the sign-up page; cleared when used
-- Keyed hashes of the mobile, email, Google account and profile of every account that had a trial: one trial each.
CREATE TABLE trials_used (hash text PRIMARY KEY, account_id uuid NOT NULL, used_at timestamptz NOT NULL);
-- One live account per Google profile, enforced by the database and not only by a check before the update.
CREATE UNIQUE INDEX accounts_one_live_per_profile ON accounts (google_location_id) WHERE google_location_id IS NOT NULL AND status <> 'deleted';
`,
  },
  {
    id: "005_pilot_finish",
    sql: `
-- Sign-up confirms the email before setup goes on; an unconfirmed sign-up can be replaced by a new one for the same mobile.
ALTER TABLE accounts ADD COLUMN email_confirmed_at timestamptz;
UPDATE accounts SET email_confirmed_at = created_at WHERE status <> 'pending' OR billing_status <> 'none';
-- Billing holds: an open card dispute, or collection paused in Stripe. Either stops work like an unpaid account.
ALTER TABLE accounts ADD COLUMN disputed_at timestamptz;
ALTER TABLE accounts ADD COLUMN billing_paused_at timestamptz;
CREATE TABLE billing_disputes (
  id text PRIMARY KEY,          -- Stripe dispute id
  account_id uuid NOT NULL REFERENCES accounts(id),
  charge_id text,
  status text NOT NULL,         -- Stripe's dispute status
  reason text,
  amount int,
  currency text,
  created_at timestamptz NOT NULL,
  closed_at timestamptz
);
CREATE INDEX billing_disputes_account ON billing_disputes (account_id) WHERE closed_at IS NULL;
-- Set just before createMedia; a retry looks for that photo in the gallery first.
ALTER TABLE photos ADD COLUMN media_started_at timestamptz;
-- A notice with a key is sent at most once per account, however often the job that sends it runs.
ALTER TABLE messages ADD COLUMN dedupe_key text;
CREATE UNIQUE INDEX messages_dedupe ON messages (account_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
-- The tone-check draft texted at setup, as opposed to drafts for reviews that came in afterwards.
ALTER TABLE review_drafts ADD COLUMN onboarding_sample boolean NOT NULL DEFAULT false;
`,
  },
  {
    id: "005_calls_round5",
    sql: `
-- Every voice number we have bought, so one is never lost, bought twice or handed to a second customer.
-- ordered: bought, not yet saved on the account. active: on the account. held: kept after a move to Pilot or a
-- close, because the owner's phone may still forward to it. releasing/released: given back to the carrier.
CREATE TABLE voice_numbers (
  phone_number text PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id),
  status text NOT NULL,
  hold_until timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  released_at timestamptz
);
CREATE INDEX voice_numbers_account ON voice_numbers (account_id, status);
CREATE INDEX voice_numbers_hold ON voice_numbers (status, hold_until);
INSERT INTO voice_numbers (phone_number, account_id, status, created_at, updated_at)
  SELECT voice_number, id, 'active', now(), now() FROM accounts WHERE voice_number IS NOT NULL AND status <> 'deleted';

ALTER TABLE call_recordings ADD COLUMN provider_recording_id text; -- the carrier's copy, deleted once we have ours
ALTER TABLE calls ADD COLUMN answered_at timestamptz;               -- set once our answer command went through
ALTER TABLE calls ADD COLUMN alerted_at timestamptz;                -- when the owner was told about this call
ALTER TABLE calls ADD COLUMN merged_into uuid;                      -- a repeat hang-up folded into an earlier alert
ALTER TABLE calls ADD COLUMN repeat_count int NOT NULL DEFAULT 0;   -- repeat hang-ups folded into this alert
CREATE INDEX calls_account_caller ON calls (account_id, caller, started_at);
`,
  },
  {
    id: "006_calls_finish",
    sql: `
-- Missed-call work jumps the queue: the alert is promised within a minute, even on a Monday morning
-- when every summary is due at once. Everything else keeps priority 0 and the old order.
ALTER TABLE jobs ADD COLUMN priority smallint NOT NULL DEFAULT 0;
CREATE INDEX jobs_runnable_priority ON jobs (status, priority DESC, run_at, seq);
-- The owner picked their carrier on the setup page; a later lookup doesn't overwrite it.
ALTER TABLE accounts ADD COLUMN carrier_chosen_at timestamptz;
`,
  },
  {
    id: "007_renewal_date",
    sql: `
-- When the paid period ends and Stripe charges again: a STOP closes the account before then.
ALTER TABLE accounts ADD COLUMN current_period_ends_at timestamptz;
`,
  },
  {
    id: "008_platform",
    sql: `
-- One running job per customer at a time (lane = account id), so several jobs can run at once without
-- one owner's texts swapping places. Urgent jobs have no lane.
ALTER TABLE jobs ADD COLUMN lane text;
ALTER TABLE jobs ADD COLUMN throttled int NOT NULL DEFAULT 0; -- times a provider asked us to slow down (not counted as attempts)
CREATE UNIQUE INDEX jobs_one_running_per_lane ON jobs (lane) WHERE status = 'running' AND lane IS NOT NULL;
-- The queue only ever looks at waiting and running jobs. A month of finished ones stays out of these indexes.
CREATE INDEX jobs_waiting ON jobs (priority DESC, run_at, seq) WHERE status = 'queued';
CREATE INDEX jobs_running ON jobs (locked_at) WHERE status = 'running';
CREATE INDEX jobs_finished ON jobs (finished_at) WHERE status IN ('done', 'failed');
DROP INDEX jobs_runnable;
DROP INDEX jobs_runnable_priority;
ALTER TABLE jobs SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02);

-- What the carrier said happened to a text after we handed it over.
ALTER TABLE messages ADD COLUMN delivery_status text;       -- delivered, failed or unconfirmed
ALTER TABLE messages ADD COLUMN delivery_code text;         -- the carrier's error code when it failed
ALTER TABLE messages ADD COLUMN delivered_at timestamptz;
CREATE INDEX messages_provider_out ON messages (provider_id) WHERE direction = 'out' AND provider_id IS NOT NULL;
CREATE INDEX messages_receipts ON messages (sent_at) WHERE delivery_status IS NOT NULL;
CREATE INDEX messages_to_redact ON messages (created_at) WHERE contains_api_content AND redacted_at IS NULL;

-- An address that bounces or complained. It counts only while it is still the account's address.
ALTER TABLE accounts ADD COLUMN email_failed_address text;
ALTER TABLE accounts ADD COLUMN email_failed_at timestamptz;
ALTER TABLE accounts ADD COLUMN email_failed_reason text;
CREATE INDEX accounts_email ON accounts (lower(email));

CREATE INDEX api_content_fetched ON api_content (fetched_at);
CREATE INDEX photos_account_time ON photos (account_id, created_at DESC);
CREATE INDEX photos_stored ON photos (created_at) WHERE storage_key IS NOT NULL AND storage_deleted_at IS NULL;
CREATE INDEX review_drafts_waiting ON review_drafts (expires_at) WHERE status = 'awaiting';
CREATE INDEX consent_records_account ON consent_records (account_id);
CREATE INDEX forwarding_tests_account ON forwarding_tests (account_id, started_at);

-- Every running worker checks in here. The web process raises the alarm when none has for a few minutes.
CREATE TABLE worker_heartbeats (
  worker_id text PRIMARY KEY,
  started_at timestamptz NOT NULL,
  seen_at timestamptz NOT NULL
);
-- When each kind of alert last went out, so an outage sends one message and a count, not hundreds.
CREATE TABLE alert_log (
  key text PRIMARY KEY,
  sent_at timestamptz NOT NULL,
  sending boolean NOT NULL,
  held int NOT NULL DEFAULT 0,
  held_before int NOT NULL DEFAULT 0
);
`,
  },
  {
    id: "009_accounts",
    sql: `
-- A subscription that lapsed (failed payments, not a request to leave) keeps the account until offboard_at, so the owner can restart it.
ALTER TABLE accounts ADD COLUMN billing_ended_at timestamptz;
ALTER TABLE accounts ADD COLUMN subscription_ends_at timestamptz;   -- cancelled in Stripe's portal, still running until this date
ALTER TABLE accounts ADD COLUMN payment_action_url text;            -- Stripe's page where the owner confirms a payment with their bank
-- A new mobile number waits here until a YES arrives from it.
ALTER TABLE accounts ADD COLUMN pending_mobile text;
ALTER TABLE accounts ADD COLUMN pending_mobile_at timestamptz;
ALTER TABLE accounts ADD COLUMN pending_email text;                 -- a new email address waits here until its link is used
CREATE INDEX accounts_pending_mobile ON accounts (pending_mobile) WHERE pending_mobile IS NOT NULL;
CREATE INDEX accounts_email_live ON accounts (email) WHERE status <> 'deleted';
-- Name, number and email of a closed account are cleared once its consent records are too old to matter.
ALTER TABLE accounts ADD COLUMN identity_purged_at timestamptz;
-- The number a texting consent was given for: the account's number can change later.
ALTER TABLE consent_records ADD COLUMN phone text;
UPDATE consent_records c SET phone = a.mobile FROM accounts a WHERE a.id = c.account_id;
-- A text that goes to a number other than the account's current one (confirming a new number, or telling the old one).
ALTER TABLE messages ADD COLUMN to_mobile text;
`,
  },
  {
    id: "010_reviews",
    sql: `
-- Older unanswered reviews: offered once by text, and drafted a few a day after the owner says CATCHUP.
ALTER TABLE accounts ADD COLUMN catchup_offered_at timestamptz;
ALTER TABLE accounts ADD COLUMN catchup_on_at timestamptz;
-- Google has refused every read of the profile since this time (no longer a manager, profile suspended).
ALTER TABLE accounts ADD COLUMN google_denied_since timestamptz;
ALTER TABLE review_drafts ADD COLUMN catch_up boolean NOT NULL DEFAULT false;
ALTER TABLE review_drafts ADD COLUMN bumped_at timestamptz;       -- put back in line so a bad review could go first
ALTER TABLE review_drafts ADD COLUMN pending_edit_at timestamptz; -- when the owner's own wording arrived
ALTER TABLE photos ADD COLUMN gallery_only boolean NOT NULL DEFAULT false; -- second and later photos of one text
`,
  },
  {
    id: "011_calls",
    sql: `
-- Set once an event's work is finished. An event seen but never finished (we were restarted half way) is done again when Telnyx retries it.
ALTER TABLE voice_events ADD COLUMN done_at timestamptz;
UPDATE voice_events SET done_at = received_at;
-- An order Telnyx hasn't finished yet: the owner isn't told to forward calls to the number until it has.
ALTER TABLE voice_numbers ADD COLUMN pending_order_id text;
ALTER TABLE calls ADD COLUMN carrier_spam boolean NOT NULL DEFAULT false; -- the carrier's call screening marked the caller
ALTER TABLE calls ADD COLUMN sales_call boolean NOT NULL DEFAULT false;   -- the message was plainly a recorded sales or scam call
ALTER TABLE calls ADD COLUMN limited text;                               -- why no message was taken: busy | usage
ALTER TABLE calls ADD COLUMN answers_told int NOT NULL DEFAULT 0;        -- answers whose words the owner has been sent
ALTER TABLE accounts ADD COLUMN calls_usage_alert text;                  -- last usage alert raised to us, such as 2026-12:max
`,
  },
  {
    id: "012_compliance",
    sql: `
-- Stripe's start date of the subscription: yearly notices for monthly plans count from it.
ALTER TABLE accounts ADD COLUMN subscription_started_at timestamptz;
-- Texts agreed to on the web form (the optional box) or by texting START. Until it is set we never text first.
ALTER TABLE accounts ADD COLUMN sms_consent_at timestamptz;
UPDATE accounts SET sms_consent_at = created_at;
-- Billing notices already emailed, one row each. Kept for as long as the account is, unlike finished jobs.
CREATE TABLE billing_notices (
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key text NOT NULL,
  sent_at timestamptz NOT NULL,
  PRIMARY KEY (account_id, key)
);
`,
  },
  {
    id: "013_owner_tools",
    sql: `
-- A change to one or more days' hours the owner texted (or a holiday we asked about), and where it stands.
-- Holds only the owner's own dates and the question we asked, never what Google had there before.
CREATE TABLE hours_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id),
  source text NOT NULL,             -- owner | holiday
  change jsonb NOT NULL,
  status text NOT NULL,             -- checking | awaiting | approved | posting | posted | declined | superseded | expired | failed
  prompt_text text,                 -- the question exactly as texted, copied to consent_records on YES
  created_at timestamptz NOT NULL,
  asked_at timestamptz,             -- when it was last asked: compared with review_drafts.prompted_at to see which question is newest
  yielded_at timestamptz,           -- the owner turned to the review draft instead, so a YES is for that until we ask again
  asks int NOT NULL DEFAULT 0,
  expires_at timestamptz,
  decided_at timestamptz,
  posting_at timestamptz,
  finished_at timestamptz,
  error text
);
CREATE INDEX hours_requests_account ON hours_requests (account_id, status);
-- One hours question at a time, as with review drafts.
CREATE UNIQUE INDEX hours_requests_one_open ON hours_requests (account_id) WHERE status IN ('checking', 'awaiting');
ALTER TABLE accounts ADD COLUMN holiday_prompts_off_at timestamptz; -- texted HOLIDAYS OFF
ALTER TABLE accounts ADD COLUMN link_mentioned_at timestamptz;      -- last told about LINK after a photo post
`,
  },
  {
    id: "014_operator",
    sql: `
-- The private operator console: every sign-in, customer page viewed and action taken, with who and why.
-- No foreign key to accounts: unfinished sign-ups are deleted after a week, and a record here must not block that.
CREATE TABLE operator_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL,
  operator text NOT NULL,       -- the operator's email, or cli:<user> for the command line
  action text NOT NULL,         -- signed_in, signed_out, viewed, searched, or the name of an action
  account_id uuid,
  reason text,
  detail text,                  -- what exactly: a job id, the new trial end
  result text NOT NULL          -- done, started (never finished), or failed and why
);
CREATE INDEX operator_audit_at ON operator_audit (at);
CREATE INDEX operator_audit_account ON operator_audit (account_id, at);
CREATE INDEX operator_audit_signed_out ON operator_audit (operator, at) WHERE action = 'signed_out';
ALTER TABLE accounts ADD COLUMN operator_hold_at timestamptz; -- we put the account on hold by hand: no drafting or posting
ALTER TABLE accounts ADD COLUMN first_paid_at timestamptz;    -- first seen paying after the trial, for trial conversion
ALTER TABLE billing_disputes ADD COLUMN cleared_at timestamptz; -- a person decided this dispute no longer holds the account
CREATE INDEX messages_out_time ON messages (created_at) WHERE direction = 'out';
CREATE INDEX jobs_failed ON jobs (finished_at) WHERE status = 'failed';
CREATE INDEX jobs_ticks ON jobs (finished_at) WHERE type = 'scheduler.tick';
`,
  },
  {
    id: "015_rules",
    sql: `
-- Setup never finished: cancelled before the card was charged (UNFINISHED_SETUP=cancel).
ALTER TABLE accounts ADD COLUMN setup_cancelled_at timestamptz;
ALTER TABLE accounts ADD COLUMN setup_charge_at timestamptz;    -- the charge it was cancelled for, or one whose date passed while setup was unfinished
ALTER TABLE accounts ADD COLUMN setup_charged_cents int;        -- taken by Stripe before we cancelled: a person refunds it
CREATE INDEX accounts_pending ON accounts (created_at) WHERE status = 'pending';

-- A notice to customers about a change to the price or the terms, written by an operator.
CREATE TABLE announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL,
  created_by text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  audience text NOT NULL,         -- all | pilot | calls
  effective_on date NOT NULL,     -- the day the change starts
  tested_at timestamptz,          -- this wording went to an operator. Cleared by any edit
  sent_at timestamptz,            -- confirmed. From here on the words can't change
  sent_by text
);
-- Who got it, when and at which address. No foreign key to accounts: the record outlives them.
CREATE TABLE announcement_sends (
  announcement_id uuid NOT NULL REFERENCES announcements(id),
  account_id uuid NOT NULL,
  email text,
  status text NOT NULL,           -- queued | sending | sent | bounced | failed | left
  round int NOT NULL DEFAULT 1,   -- goes up when an operator tries again
  queued_at timestamptz NOT NULL,
  sent_at timestamptz,
  error text,
  PRIMARY KEY (announcement_id, account_id)
);
CREATE INDEX announcement_sends_account ON announcement_sends (account_id);
CREATE INDEX messages_refund_asks ON messages (created_at) WHERE kind = 'refund_request';
`,
  },
  {
    id: "016_infra",
    sql: `
-- Every attempt at a copy of the database kept outside the host. Finished and without an error means it was read back and checked.
CREATE TABLE backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  bytes bigint,
  row_count int,
  error text,
  deleted_at timestamptz
);
`,
  },
  {
    id: "018_preflight",
    sql: `
-- Each run of the setup check started from /ops/setup, with what it found. Only the last few are kept.
CREATE TABLE setup_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_at timestamptz NOT NULL,
  requested_by text NOT NULL,
  options jsonb NOT NULL,         -- the stage, whether to ask the AI, and what only the web service knows (fingerprints of settings, never values)
  finished_at timestamptz,
  findings jsonb
);
`,
  },
  {
    id: "019_invites",
    sql: `
-- A personal invite to try the service: a single-use link with a longer free trial, made by an operator.
CREATE TABLE invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token text NOT NULL UNIQUE,     -- readable, so the message with the link can be copied again. It gives a longer trial and nothing else
  created_at timestamptz NOT NULL,
  created_by text NOT NULL,
  first_name text,                -- these five are cleared once the trial starts, or the invite is withdrawn or runs out
  business_name text,
  mobile text,
  email text,
  note text,
  free_days int NOT NULL,
  expires_at timestamptz NOT NULL,
  opened_at timestamptz,          -- first seen in a real browser, as far as we can tell
  withdrawn_at timestamptz,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL, -- the sign-up it was used for. A sign-up that is deleted gives the invite back
  signed_up_at timestamptz
);
CREATE INDEX invites_account ON invites (account_id);
ALTER TABLE accounts ADD COLUMN trial_days int;               -- free days promised by an invite. Null: TRIAL_DAYS
ALTER TABLE accounts ADD COLUMN setup_moved_at timestamptz;   -- last step forward in setup that no other column dates (Google connected, profile picked)
-- The business had a free trial on an earlier account, found once Google was connected: what was decided. paid | took_over | allowed
ALTER TABLE accounts ADD COLUMN repeat_trial text;

-- What an owner said about the service: the one check-in question by text, and why they left.
CREATE TABLE owner_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL,             -- checkin | leaving
  asked_at timestamptz NOT NULL,
  message_id uuid,                -- checkin: the text that asked
  answered_at timestamptz,
  reason text,                    -- leaving: which of the choices
  answer text,                    -- their own words. Cleared after a year
  held_text text,                 -- a text that could be the answer or a reply to the review waiting. They were asked which
  held_draft_id uuid,
  held_at timestamptz,
  UNIQUE (account_id, kind)
);
CREATE INDEX owner_feedback_answered ON owner_feedback (answered_at) WHERE answered_at IS NOT NULL;
`,
  },
  {
    id: "020_review3",
    sql: `
-- Setup was unfinished in a database copy we restored. They may have finished since, so nothing cancels them by itself.
ALTER TABLE accounts ADD COLUMN setup_unsure_at timestamptz;
`,
  },
  {
    id: "024_billing",
    sql: `
-- What Stripe's price on the subscription is each period, in cents. Null: not told yet, so our own price list counts.
-- An owner can stay on an older price than the one our pages show to new customers.
ALTER TABLE accounts ADD COLUMN price_cents int;
`,
  },
];
