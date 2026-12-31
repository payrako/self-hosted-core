-- Fiscal writes are opt-in even for existing billing credentials.
ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK (
 'read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds','disputes','subscriptions','billing','fiscal']::text[]
 AND (NOT 'fiscal'=ANY(scopes) OR 'billing'=ANY(scopes)));

ALTER TABLE billing_accounts ADD COLUMN basket jsonb CHECK (jsonb_typeof(basket)='object');
CREATE TABLE billing_tax_rules (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL DEFAULT gen_random_uuid(),
 country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'), category text NOT NULL CHECK (category ~ '^[a-z][a-z0-9_-]{0,31}$'),
 version int NOT NULL CHECK(version>0), label text NOT NULL, tax_bps int NOT NULL CHECK(tax_bps BETWEEN 0 AND 10000),
 treatment text NOT NULL CHECK (treatment IN ('taxable','exempt','reverse_charge')),
 basis text, enabled boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,country,category,version),
 CHECK(treatment='taxable' OR (tax_bps=0 AND basis IS NOT NULL))
);
CREATE TABLE billing_credit_numbers (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), year int NOT NULL, counter int NOT NULL CHECK(counter>0),
 PRIMARY KEY(tenant,year)
);
CREATE TABLE billing_credit_notes (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), number text NOT NULL,
 invoice_id uuid NOT NULL, issued_at timestamptz NOT NULL, total int NOT NULL CHECK(total>0),
 details jsonb NOT NULL CHECK(jsonb_typeof(details)='object' AND (details->>'total')::int=total),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,number), FOREIGN KEY(tenant,invoice_id) REFERENCES billing_invoices
);
CREATE INDEX billing_credit_invoice ON billing_credit_notes(tenant,invoice_id,issued_at,id);
