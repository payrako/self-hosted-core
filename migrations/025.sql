-- A viewing preference for one authenticated browser, never a machine grant.
CREATE TABLE console_environments (
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tenant text NOT NULL REFERENCES merchant_profiles(tenant) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  version integer NOT NULL CHECK (version > 0),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id,tenant)
);
CREATE INDEX console_environments_merchant ON console_environments(tenant);
