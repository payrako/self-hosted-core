-- Individual accounts coexist with the two unclaimable fixture tenants.
CREATE TABLE people (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL CHECK(email=lower(email)),
 name text NOT NULL, password_hash text NOT NULL, factor text, last_step bigint,
 recovery text[] NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), person uuid NOT NULL REFERENCES people,
 digest text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '12 hours',
 pending_factor text, pending_until timestamptz
);
CREATE INDEX active_sessions ON sessions(person,expires_at);
CREATE TABLE identity_limits (
 bucket text PRIMARY KEY, attempts integer NOT NULL DEFAULT 1, until_at timestamptz NOT NULL
);
CREATE TABLE challenges (
 email text NOT NULL, purpose text NOT NULL CHECK(purpose IN ('register','reset')),
 digest text NOT NULL, expires_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
 PRIMARY KEY(email,purpose)
);
CREATE TABLE organizations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
 owner_id uuid NOT NULL REFERENCES people, archived boolean NOT NULL DEFAULT false,
 version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX owned_organizations ON organizations(owner_id);
CREATE TABLE merchant_profiles (
 tenant text PRIMARY KEY REFERENCES tenants, organization uuid NOT NULL REFERENCES organizations,
 name text NOT NULL, country char(2) NOT NULL, currency char(3) NOT NULL,
 paused boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE (organization,tenant)
);
CREATE UNIQUE INDEX merchant_names ON merchant_profiles(organization,lower(name));
CREATE TYPE team_role AS ENUM ('admin','operator','viewer','approver');
CREATE TABLE memberships (
 organization uuid NOT NULL REFERENCES organizations, person uuid NOT NULL REFERENCES people,
 role team_role NOT NULL, merchant text, PRIMARY KEY(organization,person),
 FOREIGN KEY(organization,merchant) REFERENCES merchant_profiles(organization,tenant),
 CHECK(role<>'admin' OR merchant IS NULL)
);
CREATE INDEX person_memberships ON memberships(person);
CREATE TABLE invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization uuid NOT NULL REFERENCES organizations,
 email text NOT NULL, role team_role NOT NULL, merchant text,
 issuer uuid NOT NULL REFERENCES people, expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
 UNIQUE(organization,email), FOREIGN KEY(organization,merchant) REFERENCES merchant_profiles(organization,tenant),
 CHECK(role<>'admin' OR merchant IS NULL)
);
CREATE INDEX invited_email ON invitations(email);
CREATE TABLE access_history (
 id bigserial PRIMARY KEY, person uuid NOT NULL REFERENCES people,
 organization uuid REFERENCES organizations, action text NOT NULL, subject text,
 happened_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX org_history ON access_history(organization,id DESC);
CREATE INDEX person_history ON access_history(person,id DESC);
-- Messages are sealed with per-purpose authenticated context. Never put codes into logs.
CREATE TABLE access_mail (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL, purpose text NOT NULL,
 message text NOT NULL, expires_at timestamptz NOT NULL, tries int NOT NULL DEFAULT 0,
 due timestamptz NOT NULL DEFAULT now(), UNIQUE(email,purpose)
);
ALTER TABLE operations ADD COLUMN initiator uuid REFERENCES people;
