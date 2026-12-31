-- Live only. Retain the ledger, its order reservation and existing lookup hints.
ALTER TABLE live_collections
 ADD COLUMN lookup_token uuid, ADD COLUMN lookup_until timestamptz,
 ADD COLUMN wake_pending boolean NOT NULL DEFAULT false,
 ADD COLUMN check_failures int NOT NULL DEFAULT 0,
 ADD COLUMN revision int NOT NULL DEFAULT 0,
 ADD CONSTRAINT live_lookup_lease CHECK ((lookup_token IS NULL)=(lookup_until IS NULL));
CREATE INDEX live_merchant_collections ON live_collections(tenant,created_at DESC,id DESC);
CREATE TABLE live_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 provider text NOT NULL, collection_id uuid, event_key text NOT NULL, fingerprint text NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('scheduled','confirmed','unchanged','unmatched','conflict','missing')),
 discrepancy text CHECK(discrepancy IN ('amount','currency','store','attempt','reference','method','terminal','event')),
 reported_amount bigint NOT NULL,reported_currency text,
 CHECK ((outcome='conflict')=(discrepancy IS NOT NULL)),
 duplicates integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_seen timestamptz NOT NULL DEFAULT clock_timestamp(), reviewed_at timestamptz, reviewed_by uuid REFERENCES people,
 FOREIGN KEY(tenant,provider,collection_id) REFERENCES live_collections(tenant,provider,id),
 UNIQUE(tenant,provider,event_key)
);
CREATE INDEX live_receipt_history ON live_receipts(tenant,created_at DESC,id DESC);
CREATE TABLE live_checks (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant text NOT NULL, provider text NOT NULL, collection_id uuid NOT NULL,
 source text NOT NULL CHECK(source IN ('manual','webhook','poll')), outcome text NOT NULL DEFAULT 'checking'
 CHECK(outcome IN ('checking','unknown','pending','declined','confirmed','expired','superseded')),
 reason text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), finished_at timestamptz,
 FOREIGN KEY(tenant,provider,collection_id) REFERENCES live_collections(tenant,provider,id)
);
CREATE INDEX live_check_history ON live_checks(tenant,created_at DESC,id DESC);
CREATE INDEX live_check_item ON live_checks(tenant,provider,collection_id,created_at DESC);
CREATE TABLE live_destinations (
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant), version int NOT NULL CHECK(version>0),
 host text, envelope jsonb, verified_at timestamptz, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK ((host IS NULL)=(envelope IS NULL)), CHECK (verified_at IS NULL OR envelope IS NOT NULL)
);
CREATE TABLE live_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 provider text, collection_id uuid, revision int, destination_version int NOT NULL,
 event text NOT NULL CHECK(event IN ('webhook.test','payment.confirmed','payment.declined','payment.pending','payment.unknown','payment.rejected')),
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','delivered','dead','cancelled')),
 tries int NOT NULL DEFAULT 0, replays int NOT NULL DEFAULT 0, response_code int, reason text,
 due_at timestamptz DEFAULT clock_timestamp(), created_at timestamptz NOT NULL DEFAULT clock_timestamp(), attempted_at timestamptz,
 FOREIGN KEY(tenant,provider,collection_id) REFERENCES live_collections(tenant,provider,id),
 UNIQUE(tenant,provider,collection_id,revision),
 CHECK ((event='webhook.test' AND collection_id IS NULL AND provider IS NULL AND revision IS NULL)
   OR (event<>'webhook.test' AND collection_id IS NOT NULL AND provider IS NOT NULL AND revision IS NOT NULL))
);
CREATE INDEX live_delivery_work ON live_deliveries(due_at,id) WHERE state IN ('queued','sending');
CREATE INDEX live_delivery_history ON live_deliveries(tenant,created_at DESC,id DESC);
CREATE INDEX live_destination_keys ON live_destinations ((envelope->>'keyId')) WHERE envelope IS NOT NULL;
CREATE INDEX live_receipt_issues ON live_receipts(tenant,created_at DESC,id DESC) WHERE outcome IN ('unmatched','conflict','missing') AND reviewed_at IS NULL;
CREATE INDEX live_check_timeout ON live_checks(created_at) WHERE outcome='checking';
CREATE INDEX live_delivery_errors ON live_deliveries(tenant,created_at DESC,id DESC) WHERE state='dead' AND event<>'webhook.test';
CREATE INDEX live_delivery_pending ON live_deliveries(tenant) WHERE state IN ('queued','sending');
