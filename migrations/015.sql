-- A callback address identifies a single channel, never an application session.
CREATE UNIQUE INDEX notice_channel_address ON notice_channels(id);
ALTER TABLE notice_channels
 ADD COLUMN tracking_version integer NOT NULL DEFAULT 0,
 ADD COLUMN tracking_epoch integer,
 ADD COLUMN last_report_at timestamptz,
 ADD CHECK (tracking_epoch IS NULL OR
   (tracking_epoch BETWEEN 1 AND tracking_version AND state IN ('active','paused')));

-- Submission and delivery are two independent facts. No inferred historical deliveries.
ALTER TABLE notice_jobs
 ADD COLUMN accepted_at timestamptz,
 ADD COLUMN message_key text,
 ADD COLUMN tracking_epoch integer,
 ADD COLUMN delivery text CHECK (delivery IN
   ('waiting','sent','delayed','delivered','failed','bounced','blocked','complained','conflict','stopped')),
 ADD COLUMN reported_at timestamptz,
 ADD CHECK (delivery IS NULL OR (state='accepted' AND tracking_epoch IS NOT NULL));
CREATE INDEX notice_message_lookup ON notice_jobs(tenant,channel_id,tracking_epoch,message_key) WHERE message_key IS NOT NULL;
CREATE INDEX notice_delivery_counts ON notice_jobs(tenant,accepted_at) WHERE delivery IS NOT NULL;
CREATE INDEX notice_delivery_review ON notice_jobs(tenant,delivery,accepted_at)
 WHERE NOT acknowledged AND delivery IS NOT NULL;

-- Retain one normalized observation per state. A signed receipt can beat the HTTP response.
CREATE TABLE notice_reports (
 tenant text NOT NULL, channel_id uuid NOT NULL, tracking_epoch integer NOT NULL,
 message_key text NOT NULL, event_key text NOT NULL,
 status text NOT NULL CHECK (status IN ('sent','delayed','delivered','failed','bounced','blocked','complained')),
 received_at timestamptz NOT NULL DEFAULT clock_timestamp(), job_id uuid,
 PRIMARY KEY(tenant,channel_id,tracking_epoch,event_key),
 UNIQUE(tenant,channel_id,tracking_epoch,message_key,status),
 FOREIGN KEY(tenant,channel_id) REFERENCES notice_channels(tenant,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant,job_id) REFERENCES notice_jobs(tenant,id) ON DELETE CASCADE
);
CREATE INDEX notice_report_timeline ON notice_reports(tenant,job_id,received_at);
CREATE INDEX notice_report_pending ON notice_reports(received_at) WHERE job_id IS NULL;
