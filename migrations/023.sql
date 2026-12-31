-- Existing refunds and credit notes stay unlinked. Only explicit instructions move money.
ALTER TABLE live_refunds
 ADD COLUMN credit_note_id uuid,
 ADD COLUMN credit_attempt integer,
 ADD CONSTRAINT refund_credit_note FOREIGN KEY (tenant,credit_note_id) REFERENCES billing_credit_notes(tenant,id),
 ADD CONSTRAINT refund_credit_attempt CHECK (
   (credit_note_id IS NULL AND credit_attempt IS NULL) OR
   (credit_note_id IS NOT NULL AND credit_attempt IS NOT NULL AND credit_attempt BETWEEN 1 AND 10 AND requested IS NOT NULL)
 );
CREATE UNIQUE INDEX live_refund_credit_history ON live_refunds(tenant,credit_note_id,credit_attempt)
 WHERE credit_note_id IS NOT NULL;
CREATE UNIQUE INDEX live_refund_credit_active ON live_refunds(tenant,credit_note_id)
 WHERE credit_note_id IS NOT NULL AND status NOT IN ('failed','reversed');
