-- An existing payment key must never acquire permission to refund.
ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK ('read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds']::text[]);

CREATE TABLE live_refund_settings (
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant), version integer NOT NULL CHECK(version>0),
 enabled boolean NOT NULL, destination_version integer, actor uuid NOT NULL REFERENCES people,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE live_refunds (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), provider text NOT NULL,
 payment_id uuid NOT NULL, store_id text NOT NULL, original_id text NOT NULL, provider_id text,
 reference text NOT NULL, key_hash text NOT NULL, actor uuid REFERENCES people, api_key_id uuid,
 requested int CHECK(requested>0), amount int NOT NULL CHECK(amount>0), currency text NOT NULL CHECK(currency IN ('EUR','USD','XOF')),
 reason text NOT NULL CHECK(reason IN ('requested_by_customer','duplicate')),
 status text NOT NULL DEFAULT 'unknown' CHECK(status IN ('unknown','pending','accepted','succeeded','failed','reversed')),
 revision int NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 next_check timestamptz, attempts int NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant,id), UNIQUE(id), UNIQUE(tenant,key_hash), UNIQUE(tenant,reference),
 FOREIGN KEY(tenant,provider,payment_id) REFERENCES live_collections(tenant,provider,id),
 FOREIGN KEY(tenant,api_key_id) REFERENCES live_api_keys(tenant,id),
 CHECK((actor IS NULL)<>(api_key_id IS NULL)), CHECK(requested IS NULL OR requested=amount)
);
CREATE UNIQUE INDEX live_refund_provider ON live_refunds(provider,store_id,provider_id) WHERE provider_id IS NOT NULL;
CREATE UNIQUE INDEX live_refund_inflight ON live_refunds(tenant,payment_id) WHERE status IN ('unknown','pending');
CREATE INDEX live_refund_parent ON live_refunds(tenant,payment_id,created_at DESC,id DESC);
CREATE INDEX live_refund_timeline ON live_refunds(tenant,created_at DESC,id DESC);
CREATE INDEX live_refund_due ON live_refunds(next_check) WHERE next_check IS NOT NULL;

-- Immutable, authenticated evidence, including out-of-order capture and refund notices.
CREATE TABLE live_refund_evidence (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), provider text NOT NULL, store_id text NOT NULL,
 original_id text NOT NULL, event text NOT NULL, external_id text NOT NULL, reference text NOT NULL,
 amount bigint NOT NULL, currency text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,provider,store_id,original_id,event,external_id,reference,amount,currency)
);
CREATE INDEX live_refund_authority ON live_refund_evidence(tenant,provider,store_id,reference,event);
CREATE TABLE live_refund_history (
 tenant text NOT NULL, refund_id uuid NOT NULL, revision int NOT NULL, status text NOT NULL, source text NOT NULL,
 happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,refund_id,revision), FOREIGN KEY(tenant,refund_id) REFERENCES live_refunds(tenant,id)
);

-- Payment revisions and individual refund revisions have independent identities.
ALTER TABLE live_deliveries DROP CONSTRAINT live_deliveries_event_check,
 DROP CONSTRAINT live_deliveries_tenant_provider_collection_id_revision_key,
 ADD COLUMN refund_id uuid,
 ADD FOREIGN KEY(tenant,refund_id) REFERENCES live_refunds(tenant,id),
 ADD CHECK ((event IN ('webhook.test','payment.confirmed','payment.declined','payment.pending','payment.unknown','payment.rejected') AND refund_id IS NULL)
          OR (event='refund.updated' AND refund_id IS NOT NULL));
CREATE UNIQUE INDEX live_delivery_payment_revision ON live_deliveries(tenant,provider,collection_id,revision) WHERE refund_id IS NULL;
CREATE UNIQUE INDEX live_delivery_refund_revision ON live_deliveries(tenant,refund_id,revision) WHERE refund_id IS NOT NULL;
