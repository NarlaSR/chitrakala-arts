-- Rollback for migrate_arch_inv11_draft_void.sql: restores the two original checks.
-- No data is deleted or changed. If any voided draft exists that only the looser checks allow, the rollback REFUSES and
-- changes nothing: those records are permanent history. Rolling back application code does not require this script;
-- earlier code works with the looser checks.

BEGIN;

DO $$ DECLARE n integer; BEGIN SELECT count(*) INTO n FROM shipment_invoices WHERE status = 'VOID' AND issued_at IS NULL AND NOT ((intended_use = 'INTERNAL_RECORD' OR issuer_type = 'SUPPLIER_AUTHORIZED') AND (source = 'EXTERNAL' OR issuer_type = 'BUYER_PREPARED' OR supplier_approval_reference IS NOT NULL)); IF n > 0 THEN RAISE EXCEPTION 'Rollback refused: % voided draft invoice(s) depend on this change. Nothing was changed and no record may be deleted.', n; END IF; END $$;

ALTER TABLE shipment_invoices DROP CONSTRAINT IF EXISTS ck_si_customs_needs_supplier;
ALTER TABLE shipment_invoices ADD CONSTRAINT ck_si_customs_needs_supplier
  CHECK (status = 'DRAFT' OR intended_use = 'INTERNAL_RECORD' OR issuer_type = 'SUPPLIER_AUTHORIZED');

ALTER TABLE shipment_invoices DROP CONSTRAINT IF EXISTS ck_si_supplier_authorization;
ALTER TABLE shipment_invoices ADD CONSTRAINT ck_si_supplier_authorization
  CHECK (status = 'DRAFT' OR source = 'EXTERNAL' OR issuer_type = 'BUYER_PREPARED' OR supplier_approval_reference IS NOT NULL);

COMMIT;
