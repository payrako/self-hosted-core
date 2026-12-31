CREATE TABLE tenants(
 tenant text PRIMARY KEY, enabled text[] NOT NULL DEFAULT ARRAY['atlas','boreal'],
 suspended boolean NOT NULL DEFAULT false, daily_limit integer NOT NULL DEFAULT 10000 CHECK(daily_limit>0)
);
INSERT INTO tenants(tenant) VALUES ('demo'),('second');
CREATE TABLE usage_daily(
 tenant text NOT NULL REFERENCES tenants(tenant), day date NOT NULL, commands integer NOT NULL DEFAULT 1,
 PRIMARY KEY(tenant,day)
);
CREATE TABLE disputes(
 tenant text NOT NULL, operation uuid NOT NULL, status text NOT NULL CHECK(status IN ('open','won','lost')),
 created_at timestamptz DEFAULT now(), PRIMARY KEY(tenant,operation),
 FOREIGN KEY(tenant,operation) REFERENCES operations(tenant,id)
);
ALTER TABLE operations ADD COLUMN distribution bigint[];
ALTER TABLE reviews ADD COLUMN resolution text, ADD COLUMN resolved_at timestamptz;
CREATE INDEX simulator_operation ON simulator_effects(tenant,operation);
