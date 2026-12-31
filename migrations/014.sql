-- A channel is scoped to one merchant and one verified recipient.
CREATE TABLE notice_channels (
 tenant text NOT NULL REFERENCES merchant_profiles(tenant), id uuid NOT NULL,
 medium text NOT NULL CHECK(medium IN ('email','sms')), provider text NOT NULL,
 version integer NOT NULL CHECK(version>0), key_version integer NOT NULL CHECK(key_version>0),
 state text NOT NULL CHECK(state IN ('pending','active','paused','removed')),
 envelope jsonb, recipient_hint text, sender_hint text,
 priority text NOT NULL CHECK(priority IN ('critical','all')),
 topics text[] NOT NULL CHECK(cardinality(topics)>0 AND topics <@ ARRAY['activity','followup','closure']),
 locale text NOT NULL CHECK(locale IN ('fr','en')), daily_limit integer NOT NULL CHECK(daily_limit BETWEEN 1 AND 1000),
 verified_at timestamptz, expires_at timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),
 CHECK ((state='removed')=(envelope IS NULL)),
 CHECK ((state='pending')=(expires_at IS NOT NULL)),
 CHECK ((state IN ('active','paused'))=(verified_at IS NOT NULL))
);
CREATE INDEX notice_active ON notice_channels(tenant,id) WHERE state='active';
CREATE INDEX notice_pending ON notice_channels(changed_at) WHERE state='pending';

-- The outbox contains no destination, credential, message body, code or notes.
CREATE TABLE notice_jobs (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), channel_id uuid NOT NULL,
 version integer NOT NULL, key_version integer NOT NULL, medium text NOT NULL, provider text NOT NULL,
 purpose text NOT NULL CHECK(purpose IN ('verification','test','case')), event_id uuid,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','accepted','failed','uncertain','cancelled')),
 failure text, tries integer NOT NULL DEFAULT 0, replays integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), due_at timestamptz DEFAULT clock_timestamp(),
 submitted_at timestamptz, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 acknowledged boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant,id), UNIQUE(tenant,channel_id,event_id),
 FOREIGN KEY(tenant,channel_id) REFERENCES notice_channels(tenant,id),
 FOREIGN KEY(tenant,event_id) REFERENCES reconciliation_events(tenant,id),
 CHECK((purpose='case')=(event_id IS NOT NULL)),
 CHECK((state IN ('queued','sending'))=(due_at IS NOT NULL))
);
CREATE INDEX notice_delivery ON notice_jobs(due_at,id) WHERE state IN ('queued','sending');
CREATE INDEX notice_recent ON notice_jobs(tenant,created_at DESC,id);
CREATE INDEX notice_pending_review ON notice_jobs(tenant) WHERE state IN ('failed','uncertain') AND NOT acknowledged;
CREATE INDEX notice_usage ON notice_jobs(tenant,channel_id,submitted_at) WHERE purpose='case';
CREATE INDEX notice_retention ON notice_jobs(updated_at) WHERE state NOT IN ('queued','sending');
