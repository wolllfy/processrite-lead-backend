-- Additive, owner-only permitted callback review workflow. No calls can be placed.
CREATE TABLE IF NOT EXISTS sales_callback_queue (
 id bigserial PRIMARY KEY,
 lead_id bigint NOT NULL REFERENCES lead_submissions(id),
 phone_key text NOT NULL CHECK (phone_key ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'),
 timezone text NOT NULL CHECK(timezone IN ('America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Phoenix','America/Anchorage','Pacific/Honolulu')),
 permission_source text NOT NULL CHECK(permission_source IN ('customer_requested_phone_callback','explicit_phone_permission_in_person','explicit_phone_permission_recorded_inbound','explicit_phone_permission_written')),
 permission_at timestamptz NOT NULL,
 permission_evidence text NOT NULL CHECK(length(permission_evidence) BETWEEN 12 AND 500),
 dnc_verified_at timestamptz NOT NULL DEFAULT now(),
 created_by bigint NOT NULL REFERENCES crm_users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','reviewed','closed')),
 review_owner bigint REFERENCES crm_users(id),
 reviewed_at timestamptz,
 closed_at timestamptz,
 outcome text CHECK(outcome IN ('connected','no_answer','busy','wrong_number','requested_followup','permission_withdrawn','not_called')),
 outcome_note text CHECK(length(outcome_note)<=500),
 manually_called boolean,
 CHECK ((status='closed') = (closed_at IS NOT NULL)),
 CHECK ((status='closed') = (outcome IS NOT NULL)),
 CHECK ((status='closed') = (manually_called IS NOT NULL)),
 CHECK ((review_owner IS NULL) = (reviewed_at IS NULL)),
 CHECK (status<>'reviewed' OR review_owner IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS sales_callback_active_phone_idx ON sales_callback_queue(phone_key) WHERE status IN ('queued','reviewed');
CREATE UNIQUE INDEX IF NOT EXISTS sales_callback_single_review_idx ON sales_callback_queue ((true)) WHERE status='reviewed';
CREATE INDEX IF NOT EXISTS sales_callback_phone_history_idx ON sales_callback_queue(phone_key,created_at DESC);
CREATE TABLE IF NOT EXISTS sales_callback_suppressions (
 phone_key text PRIMARY KEY CHECK(phone_key ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$'),
 reason text NOT NULL CHECK(reason IN ('permission_withdrawn','wrong_number')),
 asserted_by bigint NOT NULL REFERENCES crm_users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sales_callback_audit (
 id bigserial PRIMARY KEY,
 queue_id bigint NOT NULL REFERENCES sales_callback_queue(id),
 actor_id bigint NOT NULL REFERENCES crm_users(id),
 action text NOT NULL CHECK(action IN ('queued','reviewed','closed','suppressed')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_callback_audit_queue_idx ON sales_callback_audit(queue_id,id);
