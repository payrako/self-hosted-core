-- A profile is immutable. A checkout refers to the exact revision seen at issuance.
CREATE TABLE checkout_profiles (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 version int NOT NULL CHECK(version>0), actor uuid NOT NULL REFERENCES people,
 profile jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant,version)
);
CREATE TABLE checkout_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant text NOT NULL,
 key_id uuid NOT NULL, version int NOT NULL, request_hash text NOT NULL,
 reference text NOT NULL, amount int NOT NULL CHECK (amount>0),
 currency text NOT NULL CHECK (currency IN ('XOF','EUR','USD')),
 created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
 cancelled_at timestamptz, submitted_at timestamptz, payment_id uuid,
 CHECK(expires_at>created_at AND expires_at<=created_at+interval '30 minutes'),
 CHECK(cancelled_at IS NULL OR submitted_at IS NULL),
 CHECK((submitted_at IS NULL)=(payment_id IS NULL)),
 UNIQUE (tenant,request_hash), UNIQUE(tenant,payment_id),
 FOREIGN KEY(tenant,version) REFERENCES checkout_profiles(tenant,version),
 FOREIGN KEY(tenant,key_id) REFERENCES live_api_keys(tenant,id),
 FOREIGN KEY(tenant,payment_id,key_id) REFERENCES live_api_requests(tenant,id,key_id)
);
CREATE INDEX checkout_reference ON checkout_sessions(tenant,reference,expires_at)
 WHERE submitted_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX checkout_history ON checkout_sessions(tenant,created_at DESC);
