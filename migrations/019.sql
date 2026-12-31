-- No grant or merchant is implicitly enabled. Live and sandbox disputes are separate.
ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK ('read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds','disputes']::text[]);
CREATE TABLE live_dispute_settings (
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant), version integer NOT NULL CHECK(version>0),
 enabled boolean NOT NULL, destination_version integer, actor uuid NOT NULL REFERENCES people,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- These receipts intentionally omit raw payloads, evidence, issuer comments and card details.
CREATE TABLE live_dispute_receipts (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), provider text NOT NULL, store_id text NOT NULL,
 event_id text NOT NULL, external_id text NOT NULL, event text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,provider,store_id,event_id)
);
CREATE INDEX live_dispute_proof ON live_dispute_receipts(tenant,provider,store_id,external_id,event);
CREATE TABLE live_dispute_inbox (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), provider text NOT NULL, store_id text NOT NULL,
 external_id text NOT NULL, original_id text NOT NULL, amount integer NOT NULL CHECK(amount>0), currency text NOT NULL,
 conflict boolean NOT NULL DEFAULT false, attempts integer NOT NULL DEFAULT 0, lease uuid,
 next_check timestamptz, PRIMARY KEY(tenant,provider,store_id,external_id)
);
CREATE INDEX live_dispute_due ON live_dispute_inbox(next_check) WHERE next_check IS NOT NULL;
CREATE INDEX live_dispute_match ON live_dispute_inbox(tenant,provider,store_id,original_id);

CREATE TABLE live_disputes (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), provider text NOT NULL,
 store_id text NOT NULL, external_id text NOT NULL, payment_id uuid NOT NULL,
 amount integer NOT NULL CHECK(amount>0), currency text NOT NULL,
 status text NOT NULL CHECK(status IN ('inquiry','needs_response','under_review','reversed','accepted','won','lost','closed','review')),
 funds text NOT NULL CHECK(funds IN ('unreported','withdrawn','reinstated')),
 reason text, due_at timestamptz, revision int NOT NULL DEFAULT 1 CHECK(revision>0),
 response text NOT NULL DEFAULT 'none' CHECK(response IN ('none','unknown','sent','failed')),
 decision text CHECK(decision IN ('accept','defend')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id), UNIQUE(id), UNIQUE(tenant,provider,store_id,external_id),
 FOREIGN KEY(tenant,provider,store_id,external_id) REFERENCES live_dispute_inbox,
 FOREIGN KEY(tenant,provider,payment_id) REFERENCES live_collections(tenant,provider,id)
);
CREATE INDEX live_dispute_parent ON live_disputes(tenant,payment_id);
CREATE INDEX live_dispute_created ON live_disputes(tenant,created_at DESC,id DESC);
CREATE TABLE live_dispute_history (
 tenant text NOT NULL, dispute_id uuid NOT NULL, revision integer NOT NULL, source text NOT NULL,
 snapshot jsonb NOT NULL, happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,dispute_id,revision), FOREIGN KEY(tenant,dispute_id) REFERENCES live_disputes
);
CREATE TABLE live_dispute_actions (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), dispute_id uuid NOT NULL,
 revision integer NOT NULL, key_hash text NOT NULL, fingerprint text NOT NULL,
 actor uuid REFERENCES people, api_key_id uuid, decision text NOT NULL CHECK(decision IN ('accept','defend')),
 document_count integer NOT NULL, state text NOT NULL CHECK(state IN ('unknown','failed','sent')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,key_hash), UNIQUE(tenant,dispute_id,revision),
 FOREIGN KEY(tenant,dispute_id) REFERENCES live_disputes,
 FOREIGN KEY(tenant,api_key_id) REFERENCES live_api_keys(tenant,id),
 CHECK ((actor IS NULL)<>(api_key_id IS NULL))
);
-- 018 used an unnamed event check. Select only that check, independently of the generated name.
DO $$ DECLARE name_to_drop name;
BEGIN
 SELECT conname INTO STRICT name_to_drop FROM pg_constraint
 WHERE conrelid='live_deliveries'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%refund.updated%';
 EXECUTE format('ALTER TABLE live_deliveries DROP CONSTRAINT %I',name_to_drop);
END $$;
ALTER TABLE live_deliveries ADD COLUMN dispute_id uuid,
 ADD FOREIGN KEY(tenant,dispute_id,revision) REFERENCES live_dispute_history,
 ADD CONSTRAINT live_deliveries_kind CHECK (
 (event IN ('webhook.test','payment.confirmed','payment.declined','payment.pending','payment.unknown','payment.rejected') AND refund_id IS NULL AND dispute_id IS NULL)
 OR (event='refund.updated' AND refund_id IS NOT NULL AND dispute_id IS NULL)
 OR (event='dispute.updated' AND dispute_id IS NOT NULL AND refund_id IS NULL));
DROP INDEX live_delivery_payment_revision;
CREATE UNIQUE INDEX live_delivery_payment_revision ON live_deliveries(tenant,provider,collection_id,revision)
 WHERE refund_id IS NULL AND dispute_id IS NULL;
CREATE UNIQUE INDEX live_delivery_dispute_revision ON live_deliveries(tenant,dispute_id,revision) WHERE dispute_id IS NOT NULL;
