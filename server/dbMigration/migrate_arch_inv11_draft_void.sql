-- ARCH-INV-11 correction D3: let a draft that was never issued be voided.
-- Requires migrate_arch_inv11_invoicing.sql. Safe to run more than once.
--
-- The two provenance checks exempted only status = 'DRAFT'. Voiding a draft moves it to 'VOID', so a draft that was not
-- yet complete (customs use without supplier authorization, or "supplier-authorized" without a reference) could not be
-- voided. A voided draft was never issued (issued_at IS NULL) and has no document, so those checks do not apply to it.
-- Every issued, superseded and voided-after-issue invoice stays bound by them exactly as before.
--
-- No table, column or row is added, changed or removed. The two constraints are replaced in one transaction by looser
-- ones, so every existing row still satisfies them and the earlier application code keeps working.

BEGIN;

DO $$ BEGIN IF to_regclass('public.shipment_invoices') IS NULL THEN RAISE EXCEPTION 'Run migrate_arch_inv11_invoicing.sql first: shipment_invoices does not exist.'; END IF; END $$;

ALTER TABLE shipment_invoices DROP CONSTRAINT IF EXISTS ck_si_customs_needs_supplier;
ALTER TABLE shipment_invoices ADD CONSTRAINT ck_si_customs_needs_supplier
  CHECK (status = 'DRAFT' OR (status = 'VOID' AND issued_at IS NULL) OR intended_use = 'INTERNAL_RECORD' OR issuer_type = 'SUPPLIER_AUTHORIZED');

ALTER TABLE shipment_invoices DROP CONSTRAINT IF EXISTS ck_si_supplier_authorization;
ALTER TABLE shipment_invoices ADD CONSTRAINT ck_si_supplier_authorization
  CHECK (status = 'DRAFT' OR (status = 'VOID' AND issued_at IS NULL) OR source = 'EXTERNAL' OR issuer_type = 'BUYER_PREPARED' OR supplier_approval_reference IS NOT NULL);

COMMIT;
