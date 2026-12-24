-- Apply explicitly after 003_user_accounts.sql, before enabling SALES_REFERRALS_ENABLED.
-- Additive tables only; no customer outreach, CRM contact creation, payment or balance updates.
CREATE TABLE IF NOT EXISTS sales_referrals (
 id bigserial PRIMARY KEY,
 business_name text NOT NULL CHECK(char_length(business_name) BETWEEN 1 AND 120),
 business_location text NOT NULL CHECK(char_length(business_location) BETWEEN 1 AND 120),
 business_key text NOT NULL UNIQUE,
 partner_name text NOT NULL CHECK(char_length(partner_name) BETWEEN 1 AND 120),
 channel text NOT NULL CHECK(channel IN ('phone','email')),
 contact text NOT NULL CHECK(char_length(contact) BETWEEN 1 AND 254),
 contact_key text NOT NULL UNIQUE,
 share_permission boolean NOT NULL CHECK(share_permission=true),
 channel_permission boolean NOT NULL CHECK(channel_permission=true),
 permission_source text NOT NULL CHECK(permission_source IN ('written','verbal','in_person','other_documented')),
 permission_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'new' CHECK(status IN ('new','qualified','proposal','funded','closed','withdrawn')),
 created_by bigint NOT NULL REFERENCES crm_users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 funding_recorded_at timestamptz,
 withdrawn_at timestamptz,
 CHECK(status<>'funded' OR funding_recorded_at IS NOT NULL),
 CHECK((status='withdrawn')=(withdrawn_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS sales_referrals_created_idx ON sales_referrals(created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS sales_referral_events (
 id bigserial PRIMARY KEY,
 referral_id bigint NOT NULL REFERENCES sales_referrals(id),
 actor_id bigint NOT NULL REFERENCES crm_users(id),
 action text NOT NULL CHECK(action IN ('created','status_changed','permission_withdrawn')),
 from_status text CHECK(from_status IN ('new','qualified','proposal','funded','closed','withdrawn')),
 to_status text NOT NULL CHECK(to_status IN ('new','qualified','proposal','funded','closed','withdrawn')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_referral_events_referral_idx ON sales_referral_events(referral_id,id DESC);

