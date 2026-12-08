-- Migration: ARCH-INV-11 shipment-linked supplier invoices, shipment expenses and landed cost
-- Date: 2026-12-07
-- STATUS: written and tested on disposable scratch databases only. NOT applied to staging or production.
--
-- ADDITIVE ONLY and BACKWARD COMPATIBLE:
--   * only NEW tables, indexes, trigger functions and triggers; no existing table, column, constraint or row is touched;
--   * the application detects these tables, so the code can be deployed before or after this migration (without them
--     every invoicing route answers 503 INVOICING_NOT_AVAILABLE and the rest of the site is unchanged);
--   * idempotent: re-running it is a no-op.
--
-- PREREQUISITES (production): a verified database backup taken immediately before running this file, and explicit owner
-- approval. Rollback: rollback_arch_inv11_invoicing.sql (drops the new tables and everything recorded in them).
--
-- Nothing here changes shipments, physical inventory, movements, orders or prices. Cost and packing attributes are
-- SEPARATE records, so they can be added to a CLOSED (locked) shipment without altering the shipment record.
--
-- Trigger function bodies are deliberately written on one line each, so their stored source (and therefore the schema
-- fingerprint) is identical whatever the line endings of the checkout.

BEGIN;

-- Configurable business details (parties, signature, default terms). One row. Nothing is pre-filled here.
CREATE TABLE IF NOT EXISTS invoicing_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_by  VARCHAR(100),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Per shipment costing settings and shipping-document facts. Four quantities are kept apart and never equated:
--   shipping packages (parcels on the waybill), merchandise quantity DECLARED in the shipment/customs documents,
--   VERIFIED physical artwork pieces (sum of the line details, confirmed by an admin), and saleable artworks/sets
--   (the manifest quantity). A difference between declared and verified is a documentation exception, not missing stock.
CREATE TABLE IF NOT EXISTS shipment_costing (
  shipment_id                    INTEGER PRIMARY KEY REFERENCES shipments(id),
  purchase_currency              VARCHAR(3) NOT NULL DEFAULT 'INR' CHECK (purchase_currency IN ('INR', 'USD')),
  purchase_inr_per_usd           NUMERIC(14,6) CHECK (purchase_inr_per_usd > 0),
  package_count                  INTEGER CHECK (package_count > 0),
  gross_weight                   NUMERIC(12,3) CHECK (gross_weight > 0),
  gross_weight_unit              VARCHAR(2) CHECK (gross_weight_unit IN ('kg', 'lb')),
  declared_merchandise_quantity  INTEGER CHECK (declared_merchandise_quantity > 0),
  declared_quantity_source       VARCHAR(255),
  quantity_exception_note        VARCHAR(1000),
  components_verified_basis      TEXT,
  components_verified_by         VARCHAR(100),
  components_verified_at         TIMESTAMPTZ,
  version                        INTEGER NOT NULL DEFAULT 1,
  updated_by                     VARCHAR(100),
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_sc_gross_weight_pair CHECK ((gross_weight IS NULL) = (gross_weight_unit IS NULL))
);

-- Per manifest line: physical components of ONE saleable artwork/set, weight, supplier purchase cost and exceptions.
-- A set stays ONE saleable inventory unit; components never become inventory units.
-- ON DELETE CASCADE: a line can be removed only from a DRAFT shipment (existing behaviour, unchanged); its packing
-- attributes describe nothing once the line is gone. Every change is also kept in shipment_invoicing_audit.
CREATE TABLE IF NOT EXISTS shipment_line_details (
  shipment_item_id    INTEGER PRIMARY KEY REFERENCES shipment_items(id) ON DELETE CASCADE,
  shipment_id         INTEGER NOT NULL REFERENCES shipments(id),
  components_per_set  INTEGER CHECK (components_per_set BETWEEN 1 AND 1000),
  packed_weight       NUMERIC(12,3) CHECK (packed_weight > 0),
  weight_unit         VARCHAR(2) CHECK (weight_unit IN ('kg', 'g', 'lb')),
  purchase_unit_cost  NUMERIC(14,2) CHECK (purchase_unit_cost >= 0),
  incomplete_sets     INTEGER NOT NULL DEFAULT 0 CHECK (incomplete_sets >= 0),
  missing_components  INTEGER NOT NULL DEFAULT 0 CHECK (missing_components >= 0),
  condition_note      VARCHAR(1000),
  component_notes     VARCHAR(1000),
  version             INTEGER NOT NULL DEFAULT 1,
  updated_by          VARCHAR(100),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ck_sld_weight_pair CHECK ((packed_weight IS NULL) = (weight_unit IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_sld_shipment ON shipment_line_details(shipment_id);

-- Actual money paid for a shipment, kept in its original currency. Never deleted: voided with a reason.
CREATE TABLE IF NOT EXISTS shipment_expenses (
  id            SERIAL PRIMARY KEY,
  shipment_id   INTEGER NOT NULL REFERENCES shipments(id),
  category      VARCHAR(30) NOT NULL CHECK (category IN ('SUPPLIER_PURCHASE', 'FREIGHT', 'PACKAGING', 'INSURANCE', 'CUSTOMS_DUTY', 'BROKERAGE', 'OTHER')),
  description   VARCHAR(500),
  amount        NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency      VARCHAR(3) NOT NULL CHECK (currency IN ('INR', 'USD')),
  treatment     VARCHAR(30) NOT NULL CHECK (treatment IN ('SEPARATE', 'INCLUDED_IN_SUPPLIER_PRICE', 'UNCONFIRMED')),
  inr_per_usd   NUMERIC(14,6) CHECK (inr_per_usd > 0),
  payment_date  DATE,
  paid_by       VARCHAR(255),
  reference     VARCHAR(255),
  status        VARCHAR(10) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOID')),
  void_reason   VARCHAR(1000),
  voided_by     VARCHAR(100),
  voided_at     TIMESTAMPTZ,
  version       INTEGER NOT NULL DEFAULT 1,
  created_by    VARCHAR(100),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by    VARCHAR(100),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shipment_expenses_shipment ON shipment_expenses(shipment_id);

-- Every saved allocation of an expense is a new run; earlier runs are kept as history.
CREATE TABLE IF NOT EXISTS expense_allocation_runs (
  id                SERIAL PRIMARY KEY,
  expense_id        INTEGER NOT NULL REFERENCES shipment_expenses(id),
  run_no            INTEGER NOT NULL,
  method            VARCHAR(10) NOT NULL CHECK (method IN ('PIECES', 'WEIGHT', 'UNITS', 'VALUE', 'MANUAL')),
  expense_amount    NUMERIC(14,2) NOT NULL,
  currency          VARCHAR(3) NOT NULL CHECK (currency IN ('INR', 'USD')),
  allocated_amount  NUMERIC(14,2) NOT NULL,
  is_current        BOOLEAN NOT NULL DEFAULT true,
  reason            VARCHAR(1000),
  created_by        VARCHAR(100),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- set when a material correction of the expense withdrew this allocation (it then has to be allocated again)
  withdrawn_reason  VARCHAR(1000),
  withdrawn_by      VARCHAR(100),
  withdrawn_at      TIMESTAMPTZ,
  CONSTRAINT uq_ear_run UNIQUE (expense_id, run_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ear_current ON expense_allocation_runs(expense_id) WHERE is_current;

-- shipment_item_id has NO foreign key on purpose: these are snapshots that must survive a Draft line removal.
CREATE TABLE IF NOT EXISTS expense_allocation_lines (
  id                  SERIAL PRIMARY KEY,
  run_id              INTEGER NOT NULL REFERENCES expense_allocation_runs(id),
  shipment_item_id    INTEGER NOT NULL,
  artwork_id          VARCHAR(50),
  sku                 VARCHAR(100),
  title               VARCHAR(500),
  size_label          VARCHAR(255),
  quantity            INTEGER NOT NULL,
  components_per_set  INTEGER,
  basis               NUMERIC(20,3),
  amount              NUMERIC(14,2) NOT NULL,
  is_override         BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT uq_eal_line UNIQUE (run_id, shipment_item_id)
);

-- Invoice versions. A "series" is one invoice and all its revisions.
CREATE TABLE IF NOT EXISTS shipment_invoices (
  id                           SERIAL PRIMARY KEY,
  shipment_id                  INTEGER NOT NULL REFERENCES shipments(id),
  series_id                    INTEGER REFERENCES shipment_invoices(id),
  revision                     INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  source                       VARCHAR(10) NOT NULL DEFAULT 'GENERATED' CHECK (source IN ('GENERATED', 'EXTERNAL')),
  status                       VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ISSUED', 'SUPERSEDED', 'VOID')),
  -- Provenance: a record prepared by the buyer, or a document issued with the supplier's authorization
  -- (supplier_approval_reference holds that authorization). Customs use needs the supplier's authorization.
  issuer_type                  VARCHAR(25) NOT NULL DEFAULT 'BUYER_PREPARED' CHECK (issuer_type IN ('BUYER_PREPARED', 'SUPPLIER_AUTHORIZED')),
  intended_use                 VARCHAR(20) NOT NULL DEFAULT 'INTERNAL_RECORD' CHECK (intended_use IN ('INTERNAL_RECORD', 'CUSTOMS')),
  invoice_number               VARCHAR(100),
  issue_date                   DATE,
  currency                     VARCHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency IN ('INR', 'USD')),
  header                       JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_amount                 NUMERIC(14,2),
  revision_type                VARCHAR(25) CHECK (revision_type IN ('INTERNAL_CORRECTION', 'SUPPLIER_AMENDMENT')),
  revision_reason              VARCHAR(1000),
  supplier_approval_reference  VARCHAR(255),
  additional_reason            VARCHAR(1000),
  issued_snapshot              JSONB,
  issued_by                    VARCHAR(100),
  issued_at                    TIMESTAMPTZ,
  void_reason                  VARCHAR(1000),
  voided_by                    VARCHAR(100),
  voided_at                    TIMESTAMPTZ,
  lock_version                 INTEGER NOT NULL DEFAULT 1,
  created_by                   VARCHAR(100),
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by                   VARCHAR(100),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_si_series_revision UNIQUE (series_id, revision),
  CONSTRAINT ck_si_customs_needs_supplier CHECK (status = 'DRAFT' OR intended_use = 'INTERNAL_RECORD' OR issuer_type = 'SUPPLIER_AUTHORIZED'),
  CONSTRAINT ck_si_supplier_authorization CHECK (status = 'DRAFT' OR source = 'EXTERNAL' OR issuer_type = 'BUYER_PREPARED' OR supplier_approval_reference IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_shipment_invoices_shipment ON shipment_invoices(shipment_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_si_one_draft ON shipment_invoices(series_id) WHERE status = 'DRAFT';
CREATE UNIQUE INDEX IF NOT EXISTS uq_si_one_issued ON shipment_invoices(series_id) WHERE status = 'ISSUED';

CREATE TABLE IF NOT EXISTS shipment_invoice_lines (
  id                  SERIAL PRIMARY KEY,
  invoice_id          INTEGER NOT NULL REFERENCES shipment_invoices(id),
  line_no             INTEGER NOT NULL,
  shipment_item_id    INTEGER,
  artwork_id          VARCHAR(50),
  sku                 VARCHAR(100),
  description         VARCHAR(500) NOT NULL DEFAULT '',
  size_label          VARCHAR(255),
  hs_code             VARCHAR(20),
  country_of_origin   VARCHAR(100),
  quantity            INTEGER CHECK (quantity > 0),
  components_per_set  INTEGER CHECK (components_per_set > 0),
  total_components    INTEGER CHECK (total_components > 0),
  unit_value          NUMERIC(14,2) CHECK (unit_value >= 0),
  line_total          NUMERIC(14,2) CHECK (line_total >= 0),
  unresolved          BOOLEAN NOT NULL DEFAULT false,
  unresolved_note     VARCHAR(1000),
  CONSTRAINT uq_sil_line UNIQUE (invoice_id, line_no)
);

-- An invoice number belongs to exactly one series for ever (revisions share it; void numbers are not reused).
CREATE TABLE IF NOT EXISTS shipment_invoice_numbers (
  number_key  VARCHAR(100) PRIMARY KEY,
  series_id   INTEGER NOT NULL REFERENCES shipment_invoices(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Issued PDFs, attached external invoices and expense receipts. Stored in the database (like artwork images), so they are
-- in every backup and are served only through authenticated routes. Never changed or deleted.
CREATE TABLE IF NOT EXISTS shipment_documents (
  id           SERIAL PRIMARY KEY,
  shipment_id  INTEGER NOT NULL REFERENCES shipments(id),
  invoice_id   INTEGER REFERENCES shipment_invoices(id),
  expense_id   INTEGER REFERENCES shipment_expenses(id),
  kind         VARCHAR(20) NOT NULL CHECK (kind IN ('ISSUED_PDF', 'EXTERNAL_INVOICE', 'EXPENSE_RECEIPT')),
  filename     VARCHAR(255) NOT NULL,
  mime_type    VARCHAR(100) NOT NULL,
  byte_size    INTEGER NOT NULL CHECK (byte_size > 0),
  sha256       CHAR(64) NOT NULL,
  data         BYTEA NOT NULL,
  uploaded_by  VARCHAR(100),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shipment_documents_shipment ON shipment_documents(shipment_id);

-- Append-only history of every invoicing and costing action.
CREATE TABLE IF NOT EXISTS shipment_invoicing_audit (
  id           SERIAL PRIMARY KEY,
  shipment_id  INTEGER NOT NULL,
  invoice_id   INTEGER,
  expense_id   INTEGER,
  action       VARCHAR(60) NOT NULL,
  actor        VARCHAR(100),
  details      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sia_shipment ON shipment_invoicing_audit(shipment_id);

-- Database-level protection of the immutable records (the application enforces the same rules).
CREATE OR REPLACE FUNCTION inv11_guard_invoice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'INV11: invoices are never deleted; void them instead' USING ERRCODE = '23514'; END IF; IF OLD.status <> 'DRAFT' AND ROW(NEW.shipment_id, NEW.series_id, NEW.revision, NEW.source, NEW.issuer_type, NEW.intended_use, NEW.invoice_number, NEW.issue_date, NEW.currency, NEW.header, NEW.total_amount, NEW.revision_type, NEW.revision_reason, NEW.supplier_approval_reference, NEW.additional_reason, NEW.issued_snapshot, NEW.issued_at, NEW.issued_by) IS DISTINCT FROM ROW(OLD.shipment_id, OLD.series_id, OLD.revision, OLD.source, OLD.issuer_type, OLD.intended_use, OLD.invoice_number, OLD.issue_date, OLD.currency, OLD.header, OLD.total_amount, OLD.revision_type, OLD.revision_reason, OLD.supplier_approval_reference, OLD.additional_reason, OLD.issued_snapshot, OLD.issued_at, OLD.issued_by) THEN RAISE EXCEPTION 'INV11: an issued invoice cannot be changed' USING ERRCODE = '23514'; END IF; IF OLD.status = 'VOID' AND ROW(NEW.void_reason, NEW.voided_by, NEW.voided_at) IS DISTINCT FROM ROW(OLD.void_reason, OLD.voided_by, OLD.voided_at) THEN RAISE EXCEPTION 'INV11: an issued invoice cannot be changed' USING ERRCODE = '23514'; END IF; IF (OLD.status IN ('VOID', 'SUPERSEDED') AND NEW.status <> OLD.status) OR (OLD.status = 'ISSUED' AND NEW.status = 'DRAFT') THEN RAISE EXCEPTION 'INV11: this invoice status change is not allowed' USING ERRCODE = '23514'; END IF; RETURN NEW; END $$;
CREATE OR REPLACE TRIGGER trg_inv11_guard_invoice BEFORE UPDATE OR DELETE ON shipment_invoices FOR EACH ROW EXECUTE FUNCTION inv11_guard_invoice();

CREATE OR REPLACE FUNCTION inv11_guard_invoice_line() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_OP <> 'INSERT' AND EXISTS (SELECT 1 FROM shipment_invoices i WHERE i.id = OLD.invoice_id AND i.status <> 'DRAFT') THEN RAISE EXCEPTION 'INV11: the lines of an issued invoice cannot be changed' USING ERRCODE = '23514'; END IF; IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM shipment_invoices i WHERE i.id = NEW.invoice_id AND i.status <> 'DRAFT') THEN RAISE EXCEPTION 'INV11: the lines of an issued invoice cannot be changed' USING ERRCODE = '23514'; END IF; IF TG_OP = 'DELETE' THEN RETURN OLD; END IF; RETURN NEW; END $$;
CREATE OR REPLACE TRIGGER trg_inv11_guard_invoice_line BEFORE INSERT OR UPDATE OR DELETE ON shipment_invoice_lines FOR EACH ROW EXECUTE FUNCTION inv11_guard_invoice_line();

CREATE OR REPLACE FUNCTION inv11_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'INV11: % rows are permanent records', TG_TABLE_NAME USING ERRCODE = '23514'; END $$;
CREATE OR REPLACE TRIGGER trg_inv11_documents_permanent BEFORE UPDATE OR DELETE ON shipment_documents FOR EACH ROW EXECUTE FUNCTION inv11_append_only();
CREATE OR REPLACE TRIGGER trg_inv11_audit_permanent BEFORE UPDATE OR DELETE ON shipment_invoicing_audit FOR EACH ROW EXECUTE FUNCTION inv11_append_only();

COMMIT;
