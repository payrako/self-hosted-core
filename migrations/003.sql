-- Recent activity by merchant. Fixture rows are never delivered.
CREATE INDEX events_activity ON events(tenant,created_at DESC,id DESC) WHERE status <> 'sample';
CREATE INDEX reviews_recent ON reviews(tenant,created_at DESC,operation,reason);
