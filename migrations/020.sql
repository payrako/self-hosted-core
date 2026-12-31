ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK ('read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds','disputes','subscriptions']::text[]);

CREATE TABLE live_subscription_settings (
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant), actor uuid NOT NULL REFERENCES people,
 version integer NOT NULL CHECK(version>0), enabled boolean NOT NULL, destination_version integer,
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE live_subscriptions (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL DEFAULT gen_random_uuid(),
 actor uuid REFERENCES people, key_id uuid, request_hash text NOT NULL, intent_hash text NOT NULL,
 reference text NOT NULL, provider text NOT NULL, store_id text NOT NULL, method text NOT NULL,
 amount integer NOT NULL CHECK(amount>0), currency text NOT NULL CHECK(currency IN ('XOF','EUR','USD')),
 cadence text NOT NULL CHECK(cadence IN ('week','month','year')), cycles integer CHECK(cycles BETWEEN 2 AND 600),
 status text NOT NULL CHECK(status IN ('pending','active','due','processing','paused','past_due','review','completed','cancelled','expired')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0), paid int NOT NULL DEFAULT 0 CHECK(paid>=0 AND (cycles IS NULL OR paid<=cycles)),
 anchor timestamptz, next_due timestamptz, wake_at timestamptz, payment_id uuid, mandate jsonb,
 reason text, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id), UNIQUE(id), UNIQUE(tenant,reference), UNIQUE(tenant,request_hash),
 FOREIGN KEY(tenant,key_id) REFERENCES live_api_keys(tenant,id),
 FOREIGN KEY(tenant,provider,payment_id) REFERENCES live_collections(tenant,provider,id),
 CHECK((actor IS NULL)<>(key_id IS NULL)), CHECK(status NOT IN ('cancelled','completed','expired') OR mandate IS NULL)
);
CREATE INDEX subscription_due ON live_subscriptions(wake_at,id) WHERE wake_at IS NOT NULL;
CREATE INDEX subscription_created ON live_subscriptions(tenant,created_at DESC,id DESC);
CREATE TABLE live_subscription_occurrences (
 tenant text NOT NULL, subscription_id uuid NOT NULL, provider text NOT NULL, payment_id uuid NOT NULL,
 revision int NOT NULL, due_at timestamptz NOT NULL, approved_at timestamptz, terms_version int,
 kind text NOT NULL CHECK(kind IN ('enrollment','renewal','approval')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,subscription_id,revision), UNIQUE(tenant,payment_id),
 FOREIGN KEY(tenant,subscription_id) REFERENCES live_subscriptions,
 FOREIGN KEY(tenant,provider,payment_id) REFERENCES live_collections(tenant,provider,id),
 CHECK((kind='renewal' AND approved_at IS NULL AND terms_version IS NULL) OR
       (kind<>'renewal' AND approved_at IS NOT NULL AND terms_version=1))
);
CREATE UNIQUE INDEX subscription_one_renewal ON live_subscription_occurrences(tenant,subscription_id,due_at) WHERE kind='renewal';
CREATE INDEX subscription_activity ON live_subscription_occurrences(tenant,created_at);
CREATE TABLE live_subscription_history (
 tenant text NOT NULL, subscription_id uuid NOT NULL, revision integer NOT NULL,
 source text NOT NULL, snapshot jsonb NOT NULL, happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,subscription_id,revision), FOREIGN KEY(tenant,subscription_id) REFERENCES live_subscriptions
);
CREATE TABLE live_subscription_commands (
 tenant text NOT NULL, key_hash text NOT NULL, intent_hash text NOT NULL, subscription_id uuid NOT NULL,
 PRIMARY KEY(tenant,key_hash),FOREIGN KEY(tenant,subscription_id) REFERENCES live_subscriptions
);
-- Revisions can precede the first payment. Only the subscription event can have this new shape.
DO $$ DECLARE rule name;
BEGIN
 SELECT conname INTO STRICT rule FROM pg_constraint WHERE conrelid='live_deliveries'::regclass
 AND contype='c' AND pg_get_constraintdef(oid) LIKE '%webhook.test%' AND pg_get_constraintdef(oid) LIKE '%collection_id IS NULL%';
 EXECUTE format('ALTER TABLE live_deliveries DROP CONSTRAINT %I',rule);
END $$;
ALTER TABLE live_deliveries DROP CONSTRAINT live_deliveries_kind, ADD COLUMN subscription_id uuid,
 ADD FOREIGN KEY(tenant,subscription_id,revision) REFERENCES live_subscription_history,
 ADD CONSTRAINT live_delivery_subject CHECK(
 (event='webhook.test' AND collection_id IS NULL AND provider IS NULL AND revision IS NULL)
 OR (event='subscription.updated' AND provider IS NOT NULL AND revision IS NOT NULL)
 OR (event NOT IN ('webhook.test','subscription.updated') AND collection_id IS NOT NULL AND provider IS NOT NULL AND revision IS NOT NULL)),
 ADD CONSTRAINT live_deliveries_kind CHECK (
 (event IN ('webhook.test','payment.confirmed','payment.declined','payment.pending','payment.unknown','payment.rejected') AND refund_id IS NULL AND dispute_id IS NULL AND subscription_id IS NULL)
 OR (event='refund.updated' AND refund_id IS NOT NULL AND dispute_id IS NULL AND subscription_id IS NULL)
 OR (event='dispute.updated' AND dispute_id IS NOT NULL AND refund_id IS NULL AND subscription_id IS NULL)
 OR (event='subscription.updated' AND subscription_id IS NOT NULL AND dispute_id IS NULL AND refund_id IS NULL));
DROP INDEX live_delivery_payment_revision;
CREATE UNIQUE INDEX live_delivery_payment_revision ON live_deliveries(tenant,provider,collection_id,revision)
 WHERE refund_id IS NULL AND dispute_id IS NULL AND subscription_id IS NULL;
CREATE UNIQUE INDEX live_delivery_subscription_revision ON live_deliveries(tenant,subscription_id,revision) WHERE subscription_id IS NOT NULL;
