-- Preserve existing Jèko identifiers verbatim. Hosted accounts and checkout IDs are opaque.
-- Only the dedicated live tables take an exclusive schema lock.
ALTER TABLE live_provider_secrets ALTER COLUMN store_id TYPE text USING store_id::text;
ALTER TABLE live_collections
  ALTER COLUMN store_id TYPE text USING store_id::text,
  ALTER COLUMN request_id TYPE text USING request_id::text,
  DROP CONSTRAINT live_collections_currency_check,
  ADD CONSTRAINT live_collection_currency CHECK (
    (method = 'hosted' AND currency IN ('EUR','USD')) OR
    (method <> 'hosted' AND currency = 'XOF')
  ),
  ADD COLUMN hosted_reference jsonb,
  ADD COLUMN last_notification text,
  ADD COLUMN notified_at timestamptz,
  ADD CONSTRAINT live_reference_check CHECK (
    (method <> 'hosted' AND hosted_reference IS NULL)
    OR (method = 'hosted' AND (request_id IS NULL OR hosted_reference IS NOT NULL))
  );
-- A hosted URL can include the remote ID. Keep it sealed. Only an authenticated
-- lookup or creation response can populate the unique digest in request_id.
CREATE INDEX live_reference_rotation ON live_collections ((hosted_reference->>'keyId')) WHERE hosted_reference IS NOT NULL;
