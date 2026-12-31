-- Independent namespace. No changes to the sandbox key space, routing or effect ledger.
CREATE TABLE live_provider_secrets (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), provider text NOT NULL,
 version int NOT NULL CHECK (version>0), changed_by uuid NOT NULL REFERENCES people,
 store_id uuid NOT NULL, store_name text NOT NULL, webhook boolean NOT NULL,
 key_id text, wrapped_key text, ciphertext text,
 changed_at timestamptz NOT NULL DEFAULT now(), checked_at timestamptz,
 used_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(tenant,provider),
 CHECK ((revoked_at IS NULL AND key_id IS NOT NULL AND wrapped_key IS NOT NULL AND ciphertext IS NOT NULL)
     OR (revoked_at IS NOT NULL AND key_id IS NULL AND wrapped_key IS NULL AND ciphertext IS NULL AND NOT webhook))
);
CREATE INDEX live_rotation ON live_provider_secrets(key_id) WHERE revoked_at IS NULL;
CREATE TABLE live_collections (
 tenant text NOT NULL, provider text NOT NULL, id uuid NOT NULL, attempt uuid NOT NULL UNIQUE,
 actor uuid NOT NULL REFERENCES people, order_id text NOT NULL, version int NOT NULL CHECK(version>0), store_id uuid NOT NULL,
 amount int NOT NULL CHECK(amount>0), currency text NOT NULL CHECK(currency='XOF'), method text NOT NULL,
 reference text NOT NULL, request_id uuid, status text NOT NULL CHECK(status IN ('unknown','pending','declined','confirmed','rejected')),
 reason text, next_action jsonb, check_after timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant,provider,id), UNIQUE(tenant,order_id), UNIQUE(provider,reference), UNIQUE(provider,request_id),
 FOREIGN KEY(tenant,provider) REFERENCES live_provider_secrets(tenant,provider),
 CHECK (status NOT IN ('pending','confirmed') OR request_id IS NOT NULL),
 CHECK (next_action IS NULL OR status='pending')
);
CREATE INDEX live_recent ON live_collections(tenant,provider,created_at DESC);
CREATE INDEX live_reconciliation ON live_collections(check_after) WHERE status IN ('unknown','pending');
CREATE INDEX live_open ON live_collections(tenant,provider,store_id) WHERE status IN ('unknown','pending');
