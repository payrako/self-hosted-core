-- Independent statement evidence. No write privileges on collection state required.
CREATE TABLE settlement_imports (
  tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL DEFAULT gen_random_uuid(),
  digest text NOT NULL, source text NOT NULL CHECK(source IN ('bank','standard','stripe','adyen')),
  provider text, store_id text, row_count int NOT NULL CHECK(row_count>0),
  actor uuid NOT NULL REFERENCES people, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz, PRIMARY KEY(tenant,id),
  CHECK ((source='bank')=(provider IS NULL)), CHECK ((provider IS NULL)=(store_id IS NULL))
);
CREATE UNIQUE INDEX settlement_import_once ON settlement_imports(tenant,digest) WHERE retired_at IS NULL;
CREATE INDEX settlement_import_time ON settlement_imports(tenant,created_at DESC);

CREATE TABLE settlement_credits (
  tenant text NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),import_id uuid NOT NULL,
  entry_id text NOT NULL, booked_on date NOT NULL, currency text NOT NULL CHECK(currency IN ('XOF','EUR','USD')),
  amount bigint NOT NULL CHECK(amount>0), reference text, retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant,id), FOREIGN KEY(tenant,import_id) REFERENCES settlement_imports(tenant,id)
);
CREATE UNIQUE INDEX settlement_entry_once ON settlement_credits(tenant,entry_id) WHERE NOT retired;
CREATE INDEX settlement_credit_reference ON settlement_credits(tenant,reference) WHERE NOT retired;
CREATE INDEX settlement_credit_time ON settlement_credits(tenant,currency,booked_on DESC,id) WHERE NOT retired;
CREATE INDEX settlement_credits_import ON settlement_credits(tenant,import_id);

CREATE TABLE settlement_payouts (
  tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),import_id uuid NOT NULL,
  provider text NOT NULL,store_id text NOT NULL, payout text NOT NULL, paid_on date NOT NULL,
  currency text NOT NULL CHECK(currency IN ('XOF','EUR','USD')), reference text NOT NULL,
  declared bigint NOT NULL CHECK(declared>0), gross bigint NOT NULL, fees bigint NOT NULL, adjustments bigint NOT NULL, net bigint NOT NULL,
  manual_credit uuid,retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant,id),FOREIGN KEY(tenant,import_id) REFERENCES settlement_imports(tenant,id),
  FOREIGN KEY(tenant,manual_credit) REFERENCES settlement_credits(tenant,id),
  UNIQUE(tenant,provider,store_id,id), UNIQUE(tenant,manual_credit)
);
CREATE UNIQUE INDEX settlement_payout_once ON settlement_payouts(tenant,provider,store_id,payout) WHERE NOT retired;
CREATE INDEX settlement_payout_ref ON settlement_payouts(tenant,reference) WHERE NOT retired;
CREATE INDEX settlement_payout_time ON settlement_payouts(tenant,currency,paid_on DESC,id) WHERE NOT retired;
CREATE INDEX settlement_payouts_import ON settlement_payouts(tenant,import_id);
CREATE TABLE settlement_items (
  tenant text NOT NULL,provider text NOT NULL,store_id text NOT NULL, payout_id uuid NOT NULL, item text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('payment','refund','chargeback','fee','adjustment')),
  payment_ref text, collection_id uuid, gross bigint NOT NULL,fee bigint NOT NULL,net bigint NOT NULL,
  retired boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant,payout_id,item),
  FOREIGN KEY(tenant,provider,store_id,payout_id) REFERENCES settlement_payouts(tenant,provider,store_id,id),
  FOREIGN KEY(tenant,provider,collection_id) REFERENCES live_collections(tenant,provider,id)
);
CREATE UNIQUE INDEX settlement_line_once ON settlement_items(tenant,provider,store_id,item) WHERE NOT retired;
CREATE UNIQUE INDEX settlement_payment_once ON settlement_items(tenant,collection_id) WHERE kind='payment' AND NOT retired;
CREATE INDEX settlement_debits ON settlement_items(tenant,collection_id) WHERE kind IN ('refund','chargeback') AND NOT retired;
CREATE INDEX settlement_retired ON settlement_imports(tenant,digest,retired_at DESC) WHERE retired_at IS NOT NULL;
CREATE TABLE settlement_tariffs (
  tenant text NOT NULL REFERENCES merchant_profiles(tenant),id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider text NOT NULL,store_id text NOT NULL,currency text NOT NULL CHECK(currency IN ('XOF','EUR','USD')),
  effective date NOT NULL, bps int NOT NULL CHECK(bps BETWEEN 0 AND 10000), fixed bigint NOT NULL CHECK(fixed>=0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), retired_at timestamptz,
  PRIMARY KEY(tenant,id)
);
CREATE UNIQUE INDEX settlement_effective ON settlement_tariffs(tenant,provider,store_id,currency,effective DESC) WHERE retired_at IS NULL;
CREATE TABLE settlement_events (
  tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor uuid NOT NULL REFERENCES people, action text NOT NULL, target uuid NOT NULL,
  related uuid, reason text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,id)
);
CREATE INDEX settlement_history ON settlement_events(tenant,created_at DESC,id);

-- A repeated transfer reference on either side is ambiguous, even in another month.
-- Explicit pairs consume a credit exclusively. No pairing by amount or dates alone.
CREATE VIEW settlement_pairs AS
SELECT p.*, r.n>1 OR b.n>1 AS ambiguous,
 CASE WHEN p.manual_credit IS NOT NULL THEN p.manual_credit
      WHEN r.n=1 AND b.n=1 THEN b.candidate END AS credit_id
FROM settlement_payouts p
LEFT JOIN LATERAL (SELECT count(*) AS n FROM settlement_payouts x
 WHERE x.tenant=p.tenant AND NOT x.retired AND x.reference=p.reference AND x.manual_credit IS NULL) r ON true
LEFT JOIN LATERAL (SELECT count(*) AS n,min(c.id::text)::uuid AS candidate FROM settlement_credits c
 WHERE c.tenant=p.tenant AND NOT c.retired AND c.reference=p.reference
 AND NOT EXISTS (SELECT 1 FROM settlement_payouts x WHERE x.tenant=c.tenant AND x.manual_credit=c.id)) b ON true
WHERE NOT p.retired;
