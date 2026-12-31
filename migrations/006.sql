-- Only provisioned merchants may hold sandbox integration credentials.
CREATE TABLE merchant_keys (
 id uuid PRIMARY KEY, tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 environment text NOT NULL DEFAULT 'sandbox' CHECK (environment='sandbox'),
 name text NOT NULL, prefix text NOT NULL, digest text UNIQUE NOT NULL,
 scopes text[] NOT NULL CHECK ('read'=ANY(scopes) AND cardinality(scopes)>0),
 creator uuid NOT NULL REFERENCES people, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL, last_used_at timestamptz, revoked_at timestamptz,
 retire_at timestamptz, successor uuid, version int NOT NULL DEFAULT 1 CHECK(version>0),
 UNIQUE(tenant,id), FOREIGN KEY (tenant,successor) REFERENCES merchant_keys(tenant,id),
 CHECK((retire_at IS NULL)=(successor IS NULL)), CHECK(expires_at>created_at)
);
CREATE INDEX merchant_key_history ON merchant_keys(tenant,created_at DESC);
ALTER TABLE operations ADD COLUMN initiator_key uuid,
 ADD FOREIGN KEY (tenant,initiator_key) REFERENCES merchant_keys(tenant,id);
CREATE TABLE provider_secrets (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), provider text NOT NULL,
 environment text NOT NULL DEFAULT 'sandbox' CHECK (environment='sandbox'),
 version int NOT NULL CHECK(version>0), key_id text, wrapped_key text, ciphertext text,
 changed_by uuid NOT NULL REFERENCES people, changed_at timestamptz NOT NULL DEFAULT now(),
 checked_at timestamptz, used_at timestamptz, revoked_at timestamptz,
 PRIMARY KEY(tenant,environment,provider),
 CHECK ((revoked_at IS NULL AND key_id IS NOT NULL AND ciphertext IS NOT NULL AND wrapped_key IS NOT NULL)
    OR (revoked_at IS NOT NULL AND key_id IS NULL AND ciphertext IS NULL AND wrapped_key IS NULL))
);
CREATE INDEX provider_key_rotation ON provider_secrets(key_id) WHERE revoked_at IS NULL;
CREATE TABLE credential_events (
 seq bigserial PRIMARY KEY, tenant text NOT NULL REFERENCES merchant_profiles(tenant),
 actor uuid REFERENCES people, action text NOT NULL, subject text NOT NULL,
 happened_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX credential_history ON credential_events(tenant,seq DESC);
