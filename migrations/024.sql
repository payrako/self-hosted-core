-- Evidence belongs to the statement. A late PSP callback or withdrawal must
-- change the projection without rewriting the refund or the fiscal document.
ALTER TABLE settlement_items
  ADD COLUMN refund_ref text,
  ADD COLUMN original_ref text,
  ADD CONSTRAINT settlement_refund_references CHECK (
    (refund_ref IS NULL AND original_ref IS NULL) OR
    (kind='refund' AND refund_ref IS NOT NULL AND length(refund_ref) BETWEEN 1 AND 128
      AND (original_ref IS NULL OR length(original_ref) BETWEEN 1 AND 128))
  );
CREATE INDEX settlement_refund_reference ON settlement_items(tenant,provider,store_id,refund_ref)
  WHERE kind='refund' AND NOT retired;
CREATE INDEX live_refund_subject ON live_refunds(tenant,provider,store_id,(id::text));
CREATE INDEX billing_credit_timeline ON billing_credit_notes(tenant,issued_at DESC,id DESC);

-- The processor identifier and the Payrako UUID occupy disjoint namespaces.
-- Never pair by amount, payment reference, fiscal number or row order.
CREATE VIEW settlement_refund_keys AS
 SELECT tenant,provider,store_id,id AS refund_id,payment_id,id::text AS refund_ref
 FROM live_refunds
 UNION ALL
 SELECT tenant,provider,store_id,id,payment_id,provider_id
 FROM live_refunds
 WHERE provider_id IS NOT NULL
 AND provider_id !~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';
CREATE VIEW settlement_refund_links AS
 SELECT i.tenant,i.provider,i.store_id,i.payout_id,i.item,i.refund_ref,r.refund_id
 FROM settlement_items i JOIN settlement_refund_keys r
 USING (tenant,provider,store_id,refund_ref)
 WHERE i.kind='refund' AND NOT i.retired;

ALTER TABLE live_api_keys DROP CONSTRAINT live_api_keys_scopes_check,
 ADD CONSTRAINT live_api_keys_scopes_check CHECK (
 'read'=ANY(scopes) AND scopes <@ ARRAY['read','payments','refunds','disputes','subscriptions','billing','fiscal','reconciliation']::text[]
 AND (NOT 'fiscal'=ANY(scopes) OR 'billing'=ANY(scopes)));
ALTER TABLE reconciliation_cases DROP CONSTRAINT reconciliation_cases_kind_check,
 ADD CONSTRAINT reconciliation_cases_kind_check CHECK (kind IN ('payout','credit','payment','receipt','source','delivery','refund'));
ALTER TABLE reconciliation_watch ADD COLUMN watch_refunds boolean NOT NULL DEFAULT false;

-- Keep the original document as a cursor anchor, even after a first refund.
-- The read adapter suppresses the document row once an attempt exists.
CREATE VIEW settlement_return_subjects AS
 SELECT r.tenant,r.id,r.created_at,r.provider,r.currency,r.amount,r.payment_id,
   c.order_id,c.api_key_id IS NOT NULL AS machine,r.reference,r.status,
   n.id AS note_id,n.number AS note_number,n.details->>'kind' AS note_kind,
   b.id AS invoice_id,b.number AS invoice_number
 FROM live_refunds r
 JOIN live_collections c ON (c.tenant,c.provider,c.id)=(r.tenant,r.provider,r.payment_id)
 LEFT JOIN billing_credit_notes n ON (n.tenant,n.id)=(r.tenant,r.credit_note_id)
 LEFT JOIN billing_invoices b ON (b.tenant,b.id)=(n.tenant,n.invoice_id)
 UNION ALL
 SELECT n.tenant,n.id,n.issued_at,b.provider,n.details->>'currency',n.total,b.payment_id,
   c.order_id,s.key_id IS NOT NULL,NULL::text,NULL::text,
   n.id,n.number,n.details->>'kind',b.id,b.number
 FROM billing_credit_notes n
 JOIN billing_invoices b ON (b.tenant,b.id)=(n.tenant,n.invoice_id)
 JOIN live_subscriptions s ON (s.tenant,s.id)=(b.tenant,b.subscription_id)
 LEFT JOIN live_collections c ON (c.tenant,c.provider,c.id)=(b.tenant,b.provider,b.payment_id);
