-- Machine identities never share the sandbox's key space. A manager's
-- interactive consent remains mandatory on the original console path.
CREATE TABLE live_api_keys (
 id uuid PRIMARY KEY, tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 environment text NOT NULL DEFAULT 'live' CHECK(environment='live'),
 name text NOT NULL, prefix text NOT NULL, digest text UNIQUE NOT NULL,
 scopes text[] NOT NULL CHECK ('read'=ANY(scopes) AND scopes <@ ARRAY['read','payments']::text[]),
 creator uuid NOT NULL REFERENCES people, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, last_used_at timestamptz, revoked_at timestamptz,
 retire_at timestamptz, successor uuid, version int NOT NULL DEFAULT 1 CHECK(version>0),
 UNIQUE(tenant,id), FOREIGN KEY (tenant,successor) REFERENCES live_api_keys(tenant,id),
 CHECK((retire_at IS NULL)=(successor IS NULL)), CHECK(expires_at>created_at)
);
CREATE INDEX live_key_history ON live_api_keys(tenant,created_at DESC);

CREATE TABLE live_api_requests (
 tenant text NOT NULL, id uuid NOT NULL, key_id uuid NOT NULL,
 seq bigserial NOT NULL UNIQUE, request_hash text NOT NULL, intent_mac text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id), UNIQUE(tenant,request_hash), UNIQUE(tenant,id,key_id),
 FOREIGN KEY(tenant,key_id) REFERENCES live_api_keys(tenant,id)
);
CREATE INDEX live_request_history ON live_api_requests(tenant,seq DESC);
CREATE INDEX live_request_quota ON live_api_requests(tenant,created_at);
-- Only a durable API reservation can replace the individual actor.
ALTER TABLE live_collections ALTER COLUMN actor DROP NOT NULL,
 ADD COLUMN api_key_id uuid,
 ADD CHECK ((actor IS NULL) <> (api_key_id IS NULL)),
 ADD FOREIGN KEY (tenant,id,api_key_id) REFERENCES live_api_requests(tenant,id,key_id);
CREATE UNIQUE INDEX live_machine_collection ON live_collections(tenant,id) WHERE api_key_id IS NOT NULL;
ALTER TABLE live_route_runs ALTER COLUMN actor DROP NOT NULL,
 ADD COLUMN api_key_id uuid,
 ADD CHECK ((actor IS NULL) <> (api_key_id IS NULL)),
 ADD FOREIGN KEY (tenant,id,api_key_id) REFERENCES live_api_requests(tenant,id,key_id);

-- Shared by all the merchant's keys. Lowered operator ceilings always win.
CREATE TABLE live_api_limits (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), version int NOT NULL CHECK(version>0),
 accepting boolean NOT NULL, daily_limit int NOT NULL CHECK (daily_limit>0),
 direct_max int NOT NULL CHECK (direct_max>0), hosted_max int NOT NULL CHECK(hosted_max>=50),
 actor uuid NOT NULL REFERENCES people, happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version)
);
