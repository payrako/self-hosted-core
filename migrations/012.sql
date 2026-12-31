-- An authorization for one read-only statement stream. Secrets and the full URL
-- are kept in the live keyring. Removing a source erases its envelope.
CREATE TABLE statement_sources (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL,
 label text NOT NULL, driver text NOT NULL CHECK(driver IN ('qonto','stripe','adyen','bank_feed','payout_feed')),
 provider text, store_id text, host text NOT NULL, binding text NOT NULL,
 actor uuid NOT NULL REFERENCES people, version integer NOT NULL DEFAULT 1,
 key_version integer NOT NULL DEFAULT 1, envelope jsonb,
 interval_minutes integer NOT NULL CHECK(interval_minutes IN (15,60,360,1440)),
 origin bigint NOT NULL CHECK(origin>=1), position bigint NOT NULL CHECK(position>=origin),
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','attention','removed')),
 due_at timestamptz DEFAULT clock_timestamp(), lease uuid, lease_until timestamptz,
 failures integer NOT NULL DEFAULT 0, last_error text, last_success timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant,id),
 CHECK ((driver IN ('qonto','bank_feed')) = (provider IS NULL)),
 CHECK ((provider IS NULL) = (store_id IS NULL)),
 CHECK ((lease IS NULL) = (lease_until IS NULL)),
 CHECK ((state='removed') = (envelope IS NULL)),
 CHECK ((state='active') = (due_at IS NOT NULL)),
 CHECK (lease IS NULL OR state='active')
);
CREATE UNIQUE INDEX statement_binding ON statement_sources(tenant,binding) WHERE state <> 'removed';
CREATE INDEX statement_due ON statement_sources(due_at,id) WHERE state='active';
CREATE TABLE statement_runs (
 tenant text NOT NULL, source_id uuid NOT NULL, id uuid NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
 outcome text NOT NULL CHECK(outcome IN ('running','imported','unchanged','waiting','retry','attention','cancelled','expired')),
 code text, start_position bigint NOT NULL, end_position bigint,
 added integer NOT NULL DEFAULT 0, ignored integer NOT NULL DEFAULT 0, import_id uuid,
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,source_id) REFERENCES statement_sources(tenant,id),
 FOREIGN KEY(tenant,import_id) REFERENCES settlement_imports(tenant,id),
 CHECK ((outcome='running') = (finished_at IS NULL))
);
CREATE INDEX statement_history ON statement_runs(tenant,started_at DESC,id);
CREATE UNIQUE INDEX statement_inflight ON statement_runs(tenant,source_id) WHERE finished_at IS NULL;
CREATE UNIQUE INDEX statement_import ON statement_runs(tenant,import_id) WHERE import_id IS NOT NULL;
-- Provider amendments are signals. The original evidence stays immutable.
ALTER TABLE settlement_credits ADD COLUMN source_changed boolean NOT NULL DEFAULT false;
ALTER TABLE settlement_payouts ADD COLUMN source_changed boolean NOT NULL DEFAULT false;
CREATE INDEX settlement_credit_history ON settlement_credits(tenant,entry_id);
CREATE INDEX settlement_payout_history ON settlement_payouts(tenant,provider,store_id,payout);
