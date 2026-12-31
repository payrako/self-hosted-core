ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK ('read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds','disputes','subscriptions','billing']::text[]);
ALTER TABLE live_subscriptions DROP CONSTRAINT live_subscriptions_cycles_check,
 ADD CONSTRAINT live_subscriptions_cycles_check CHECK(cycles BETWEEN 1 AND 600);

CREATE TABLE billing_profiles(
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant), version int NOT NULL CHECK(version>0),
 enabled boolean NOT NULL, profile jsonb NOT NULL, channel_version int,
 actor uuid NOT NULL REFERENCES people,updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE billing_products(
 tenant text NOT NULL REFERENCES merchant_profiles(tenant),id uuid NOT NULL DEFAULT gen_random_uuid(),
 code text NOT NULL,name text NOT NULL,archived boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),UNIQUE(tenant,code)
);
CREATE TABLE billing_plans(
 tenant text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),product_id uuid NOT NULL,code text NOT NULL,name text NOT NULL,
 cadence text NOT NULL CHECK(cadence IN ('once','week','month','year')),
 currency text NOT NULL CHECK(currency IN ('EUR','USD','XOF')),amount int NOT NULL CHECK(amount BETWEEN 1 AND 10000000),
 tax_bps int NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),trial_days int NOT NULL CHECK(trial_days BETWEEN 0 AND 365),
 archived boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),UNIQUE(tenant,code),FOREIGN KEY(tenant,product_id) REFERENCES billing_products
);
CREATE TABLE billing_accounts(
 tenant text NOT NULL,subscription_id uuid NOT NULL,plan_id uuid NOT NULL,customer jsonb NOT NULL,
 trial_until timestamptz,adjustment int NOT NULL DEFAULT 0,change_pending boolean NOT NULL DEFAULT false,
 consent_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,subscription_id), FOREIGN KEY(tenant,plan_id) REFERENCES billing_plans,
 FOREIGN KEY(tenant,subscription_id) REFERENCES live_subscriptions
);
CREATE INDEX billing_accounts_recent ON billing_accounts(tenant,created_at DESC,subscription_id DESC);
CREATE TABLE billing_offers(
 tenant text NOT NULL,subscription_id uuid NOT NULL,id uuid NOT NULL,revision int NOT NULL,quote jsonb NOT NULL,
 expires_at timestamptz NOT NULL,accepted_at timestamptz,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),FOREIGN KEY(tenant,subscription_id) REFERENCES billing_accounts
);
CREATE INDEX billing_offer_lookup ON billing_offers(tenant,subscription_id,revision,created_at DESC);
CREATE UNIQUE INDEX billing_offer_accepted ON billing_offers(tenant,subscription_id,revision) WHERE accepted_at IS NOT NULL;
CREATE TABLE billing_requests(
 tenant text NOT NULL REFERENCES merchant_profiles(tenant),hash text NOT NULL,actor uuid,key_id uuid,
 fingerprint text NOT NULL,action text NOT NULL,result_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,hash), CHECK((actor IS NULL)<>(key_id IS NULL))
);
CREATE TABLE billing_numbers(
 tenant text NOT NULL REFERENCES merchant_profiles(tenant),year int NOT NULL,counter int NOT NULL CHECK(counter>0),
 PRIMARY KEY(tenant,year)
);
CREATE TABLE billing_invoices(
 tenant text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),number text NOT NULL,subscription_id uuid NOT NULL,
 cycle int NOT NULL CHECK(cycle>0),provider text NOT NULL,payment_id uuid,issued_at timestamptz NOT NULL,due_at timestamptz NOT NULL,
 period_end timestamptz,details jsonb NOT NULL,seller jsonb NOT NULL,total int NOT NULL CHECK(total>0),
 status text NOT NULL CHECK(status IN ('open','processing','overdue','review','authorized','paid','void')),
 PRIMARY KEY(tenant,id),UNIQUE(tenant,number),UNIQUE(tenant,subscription_id,cycle),
 FOREIGN KEY(tenant,subscription_id) REFERENCES billing_accounts, FOREIGN KEY(tenant,provider,payment_id) REFERENCES live_collections(tenant,provider,id)
);
CREATE INDEX billing_invoices_recent ON billing_invoices(tenant,issued_at DESC,id DESC);
CREATE INDEX billing_invoice_payment ON billing_invoices(tenant,payment_id) WHERE payment_id IS NOT NULL;
CREATE TABLE billing_reminders(
 tenant text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),invoice_id uuid NOT NULL,
 channel_id uuid NOT NULL,channel_version int NOT NULL,days int NOT NULL CHECK(days BETWEEN 1 AND 30),
 due_at timestamptz NOT NULL,submitted_at timestamptz,finished_at timestamptz,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','failed','uncertain','cancelled')),
 failure text,PRIMARY KEY(tenant,id),UNIQUE(tenant,invoice_id,days),
 FOREIGN KEY(tenant,invoice_id) REFERENCES billing_invoices,FOREIGN KEY(tenant,channel_id) REFERENCES notice_channels(tenant,id)
);
CREATE INDEX billing_reminder_due ON billing_reminders(due_at,id) WHERE state IN ('queued','sending');
CREATE INDEX billing_reminder_limit ON billing_reminders(tenant,channel_id,submitted_at);

CREATE VIEW notice_channel_usage AS
 SELECT tenant,channel_id,submitted_at FROM notice_jobs WHERE purpose='case' AND submitted_at IS NOT NULL
 UNION ALL
 SELECT tenant,channel_id,submitted_at FROM billing_reminders WHERE submitted_at IS NOT NULL;
