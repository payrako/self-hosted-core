-- Reconciliation casework is isolated from payment commands and original evidence.
CREATE TABLE reconciliation_watch (
 tenant text PRIMARY KEY REFERENCES merchant_profiles(tenant),
 version integer NOT NULL DEFAULT 0,
 grace_hours integer NOT NULL DEFAULT 72 CHECK(grace_hours BETWEEN 0 AND 720),
 escalation_hours integer NOT NULL DEFAULT 24 CHECK(escalation_hours BETWEEN 1 AND 720),
 orphans boolean NOT NULL DEFAULT false,
 alerts text NOT NULL DEFAULT 'off' CHECK(alerts IN ('off','critical','all')),
 destination_version integer,
 cursors jsonb NOT NULL DEFAULT '{}', last_scan timestamptz,
 due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 failed boolean NOT NULL DEFAULT false,
 CHECK ((alerts='off')=(destination_version IS NULL))
);
CREATE INDEX reconciliation_due ON reconciliation_watch(due_at,tenant);
CREATE TABLE reconciliation_cases (
 tenant text NOT NULL REFERENCES reconciliation_watch(tenant), id uuid NOT NULL DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK(kind IN ('payout','credit','payment','receipt','source','delivery')),
 subject uuid NOT NULL, evidence jsonb NOT NULL, fingerprint text NOT NULL,
 state text NOT NULL CHECK(state IN ('open','deferred','accepted','resolved')),
 severity text NOT NULL CHECK(severity IN ('critical','warning')),
 assignee uuid REFERENCES people, version integer NOT NULL CHECK(version>0),
 alert_version integer NOT NULL CHECK(alert_version BETWEEN 1 AND version),
 opened_at timestamptz NOT NULL, changed_at timestamptz NOT NULL,
 wake_at timestamptz, escalated boolean NOT NULL,
 PRIMARY KEY(tenant,id), UNIQUE(tenant,kind,subject),
 CHECK ((state='deferred')=(wake_at IS NOT NULL))
);
CREATE INDEX reconciliation_inbox ON reconciliation_cases(tenant,state,severity,changed_at DESC,id);
CREATE INDEX reconciliation_active ON reconciliation_cases(tenant,kind,subject) WHERE state<>'resolved';
CREATE TABLE reconciliation_seen (
 tenant text NOT NULL, case_id uuid NOT NULL, person uuid NOT NULL REFERENCES people,
 version integer NOT NULL, PRIMARY KEY(tenant,case_id,person),
 FOREIGN KEY (tenant,case_id) REFERENCES reconciliation_cases(tenant,id)
);
-- A timeline entry and its optional delivery are one transaction with the case.
CREATE TABLE reconciliation_events (
 tenant text NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 case_id uuid NOT NULL, version integer NOT NULL,
 action text NOT NULL, actor uuid REFERENCES people, note text, state text NOT NULL,
 severity text NOT NULL, issues text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 destination_version integer, delivery text CHECK(delivery IN ('queued','sending','delivered','dead','cancelled')),
 tries integer NOT NULL DEFAULT 0, replays integer NOT NULL DEFAULT 0,
 due_at timestamptz, response_code integer, failure text,
 PRIMARY KEY(tenant,id), UNIQUE(tenant,case_id,version),
 FOREIGN KEY (tenant,case_id) REFERENCES reconciliation_cases(tenant,id),
 CHECK((destination_version IS NULL)=(delivery IS NULL)),
 CHECK((due_at IS NOT NULL)=coalesce(delivery IN ('queued','sending'),false))
);
CREATE INDEX reconciliation_outbox ON reconciliation_events(due_at,id) WHERE delivery IN ('queued','sending');
CREATE INDEX reconciliation_dead ON reconciliation_events(tenant,case_id) WHERE delivery='dead';
CREATE INDEX reconciliation_payment_seek ON live_collections(tenant,id) WHERE status IN ('confirmed','pending','unknown');
CREATE INDEX reconciliation_credit_seek ON settlement_credits(tenant,id) WHERE NOT retired AND source_changed;
CREATE INDEX reconciliation_receipt_seek ON live_receipts(tenant,id) WHERE reviewed_at IS NULL AND outcome IN ('unmatched','conflict','missing');
CREATE INDEX reconciliation_delivery_seek ON live_deliveries(tenant,id) WHERE event<>'webhook.test' AND (state='dead' OR (replays>0 AND state IN ('queued','sending')));
CREATE INDEX reconciliation_source_errors ON statement_runs(tenant,source_id,finished_at DESC,id DESC) WHERE outcome='attention';
