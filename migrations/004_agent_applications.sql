CREATE TABLE IF NOT EXISTS sales_agent_applications (
 id bigserial PRIMARY KEY,
 name text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
 email text NOT NULL CHECK (email = lower(email) AND length(email) <= 160),
 territory text NOT NULL CHECK (length(territory) BETWEEN 2 AND 120),
 availability text NOT NULL CHECK (length(availability) <= 50),
 experience text NOT NULL CHECK (length(experience) <= 70),
 interest text NOT NULL CHECK (length(interest) <= 70),
 consent_version text NOT NULL,
 consent_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','reviewing','ready_for_onboarding','declined','withdrawn')),
 gates jsonb NOT NULL DEFAULT '{}'::jsonb,
 reviewed_by bigint REFERENCES crm_users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(email)
);
CREATE TABLE IF NOT EXISTS sales_agent_application_events (
 id bigserial PRIMARY KEY,
 application_id bigint NOT NULL REFERENCES sales_agent_applications(id) ON DELETE CASCADE,
 actor_id bigint REFERENCES crm_users(id),
 action text NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sales_agent_applications_status_idx ON sales_agent_applications(status,created_at DESC);
