CREATE TABLE IF NOT EXISTS policies (
 tenant text NOT NULL, version int NOT NULL, policy jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant,version)
);
CREATE TABLE IF NOT EXISTS operations (
 id uuid PRIMARY KEY, tenant text NOT NULL, request_key text NOT NULL,
 fingerprint text NOT NULL, kind text NOT NULL, amount bigint NOT NULL CHECK(amount>0),
 currency char(3) NOT NULL, state text NOT NULL, request jsonb NOT NULL,
 parent uuid, routing jsonb NOT NULL, version int NOT NULL, revision int NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant,kind,request_key), UNIQUE(tenant,id),
 FOREIGN KEY(tenant,parent) REFERENCES operations(tenant,id),
 FOREIGN KEY(tenant,version) REFERENCES policies(tenant,version)
);
CREATE INDEX IF NOT EXISTS history ON operations(tenant,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS children ON operations(tenant,parent);
CREATE INDEX IF NOT EXISTS pending ON operations(state,updated_at);
CREATE TABLE IF NOT EXISTS attempts (
 id uuid PRIMARY KEY, tenant text NOT NULL, operation uuid NOT NULL, provider text NOT NULL,
 status text NOT NULL, reference text, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(operation,provider), FOREIGN KEY(tenant,operation) REFERENCES operations(tenant,id)
);
-- Separate simulator ledger. Committed independently from Payrako's attempts.
CREATE TABLE IF NOT EXISTS simulator_effects (
 id uuid PRIMARY KEY, tenant text NOT NULL, operation uuid UNIQUE NOT NULL,
 provider text NOT NULL, amount bigint NOT NULL, currency char(3) NOT NULL, created_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS inbox (
 tenant text NOT NULL, source text NOT NULL, event_id uuid NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant,source,event_id)
);
CREATE TABLE IF NOT EXISTS events (
 id uuid PRIMARY KEY, tenant text NOT NULL, operation uuid NOT NULL, revision int NOT NULL,
 payload jsonb NOT NULL, status text NOT NULL DEFAULT 'queued', tries int NOT NULL DEFAULT 0,
 due timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(operation,revision), FOREIGN KEY(tenant,operation) REFERENCES operations(tenant,id)
);
CREATE INDEX IF NOT EXISTS dispatch ON events(status,due);
CREATE TABLE IF NOT EXISTS reviews (
 tenant text NOT NULL, operation uuid NOT NULL, reason text NOT NULL, created_at timestamptz DEFAULT now(),
 PRIMARY KEY(tenant,operation,reason), FOREIGN KEY(tenant,operation) REFERENCES operations(tenant,id)
);
CREATE TABLE IF NOT EXISTS audit (
 tenant text NOT NULL, actor text NOT NULL, action text NOT NULL, subject text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS schedules (
 id uuid PRIMARY KEY,tenant text NOT NULL,request_key text NOT NULL, fingerprint text NOT NULL,
 next_at timestamptz NOT NULL, config jsonb NOT NULL, status text NOT NULL DEFAULT 'active',
 UNIQUE(tenant,request_key)
);
