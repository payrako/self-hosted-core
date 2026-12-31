-- Append-only merchant policies. No implicit enrollment or changes to existing collections.
CREATE TABLE live_routing_policies (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), version int NOT NULL CHECK(version>0),
 actor uuid NOT NULL REFERENCES people, policy jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (tenant,version)
);
CREATE TABLE live_route_runs (
 tenant text NOT NULL, id uuid NOT NULL, actor uuid NOT NULL REFERENCES people, version int NOT NULL,
 order_id text NOT NULL, amount int NOT NULL CHECK(amount>0), currency text NOT NULL CHECK(currency IN ('EUR','USD')),
 decision jsonb NOT NULL, state text NOT NULL CHECK(state IN ('checking','unavailable','stopped','dispatched')),
 provider text, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,version) REFERENCES live_routing_policies(tenant,version),
 FOREIGN KEY(tenant,provider,id) REFERENCES live_collections(tenant,provider,id),
 CHECK ((state='dispatched')=(provider IS NOT NULL))
);
CREATE INDEX live_route_history ON live_route_runs(tenant,created_at DESC);
CREATE UNIQUE INDEX live_route_claim ON live_route_runs(tenant,order_id) WHERE state='checking';
CREATE TABLE live_route_probes (
 tenant text NOT NULL, run_id uuid NOT NULL, provider text NOT NULL, version int NOT NULL,
 code text NOT NULL CHECK(code IN ('ready','unavailable','throttled','disabled','credentials','mismatch')),
 latency_ms int NOT NULL CHECK(latency_ms>=0), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,run_id,provider),
 FOREIGN KEY(tenant,run_id) REFERENCES live_route_runs(tenant,id)
);
CREATE INDEX live_route_health ON live_route_probes(tenant,provider,version,created_at DESC);
