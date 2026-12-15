-- Migration: ARCH-POS-01 POS-2 — sales, payments, receipts and financial subledger
-- Date: 2026-12-13
-- STATUS: written and tested on disposable scratch databases only. NOT applied to staging or production.
--
-- ADDITIVE and BACKWARD COMPATIBLE:
--   * only NEW tables, indexes, functions and triggers; no existing column, constraint or row is changed;
--   * two new triggers on existing tables. One on physical_inventory acts only on a unit that is on an active sale line.
--     One on order_requests acts only on a status change of a request that is on a sale, or (POS-8) on fulfilling a
--     request that is not positively non-US after the owner has activated POS (table pos_activation, empty until then).
--     Nothing changes until a sale exists or the owner activates POS;
--   * the application works before and after this file (server/sales/schema.js detects the tables);
--   * idempotent: re-running it is a no-op.
--
-- PREREQUISITES (hosted databases): a verified backup taken immediately before running this file, and explicit owner
-- approval. Rollback: rollback_arch_pos01_sales.sql, which refuses to run once anything has been recorded.
--
-- MONEY is NUMERIC(14,2), US dollars only. PostgreSQL rounds a third decimal instead of refusing it, so the application
-- computes in integer cents (server/invoicing/money.js) and refuses such input before it reaches the database.
--
-- WHAT THE DATABASE ITSELF ENFORCES (the application enforces the same rules and gives the readable messages):
--   * no POS row is ever deleted or truncated;
--   * a sale can be completed only when its lines add up to its totals and verified payments equal the total;
--   * payments can never exceed a sale's total, nor refunds the money received;
--   * money received beyond the total is recorded as kind OVERPAYMENT: held for the customer until returned, never part
--     of the sale, and returned without tax. Revenue comes from the sale's lines, never from payments;
--   * only a completed sale's refunds carry tax, and a sale is REFUNDED only when all its money and tax went back;
--   * a completed sale's money, tax, date and lines, a payment's amount, method and reference, issued receipts, filed
--     tax figures and the audit history cannot be changed;
--   * a unit on an active sale line cannot leave RESERVED or SOLD except through the sales code, which marks its
--     transaction with SET LOCAL pos.write = 'on'.
--
-- LINE ARITHMETIC: line_total = quantity x unit_price - discount_amount (tax not included).
--   sale subtotal = sum(quantity x unit_price); total = subtotal - discount_total + tax_total.
--
-- This file must keep LF line endings (.gitattributes): the schema check hashes the function bodies.

BEGIN;

SET LOCAL lock_timeout = '5s'; -- fail rather than queue the live site behind a lock

DO $$ BEGIN
  IF to_regclass('public.physical_inventory') IS NULL OR to_regclass('public.order_request_items') IS NULL THEN
    RAISE EXCEPTION 'Run the inventory and order migrations first: physical_inventory or order_request_items is missing.';
  END IF;
END $$;

-- ============================================================
-- Tax setup
-- ============================================================
CREATE TABLE IF NOT EXISTS tax_locations (
  id                SERIAL PRIMARY KEY,
  name              VARCHAR(200) NOT NULL CHECK (btrim(name) <> ''),
  kind              VARCHAR(10) NOT NULL CHECK (kind IN ('VENUE', 'STORE', 'DELIVERY')),
  state             VARCHAR(2) NOT NULL CHECK (state ~ '^[A-Z]{2}$'),
  county_code       VARCHAR(10),
  delivery_taxable  BOOLEAN NOT NULL,
  -- Approved policy: delivery is taxed with taxable artwork. A location that does not tax it is an exception, and the
  -- owner's note says what was verified (required by the application; not enforced here so that older rows remain valid).
  delivery_exception_note TEXT,
  active            BOOLEAN NOT NULL DEFAULT true,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by        VARCHAR(100) NOT NULL
);

-- Rates are fractions (0.040000 = 4%). A sale keeps its own copy, so changing a rate never changes a past sale.
CREATE TABLE IF NOT EXISTS tax_rates (
  id               SERIAL PRIMARY KEY,
  tax_location_id  INTEGER NOT NULL REFERENCES tax_locations(id),
  state_rate       NUMERIC(7,6) NOT NULL CHECK (state_rate >= 0 AND state_rate <= 0.2),
  local_rate       NUMERIC(7,6) NOT NULL CHECK (local_rate >= 0 AND local_rate <= 0.2),
  effective_from   DATE NOT NULL,
  effective_to     DATE, -- inclusive; NULL = still in force
  source_note      VARCHAR(500),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by       VARCHAR(100) NOT NULL,
  CONSTRAINT ck_tax_rates_period CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE INDEX IF NOT EXISTS idx_tax_rates_location ON tax_rates(tax_location_id, effective_from);

-- ============================================================
-- Sales
-- ============================================================
CREATE TABLE IF NOT EXISTS sales (
  id                 SERIAL PRIMARY KEY,
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  status             VARCHAR(12) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'OPEN', 'COMPLETED', 'CANCELLED', 'REFUNDED')),
  channel            VARCHAR(12) NOT NULL CHECK (channel IN ('EXHIBITION', 'STORE', 'WEBSITE', 'HISTORICAL')),
  order_request_id   INTEGER REFERENCES order_requests(id) ON DELETE RESTRICT,
  sale_date          DATE,
  customer_name      VARCHAR(255),
  customer_email     VARCHAR(254),
  customer_phone     VARCHAR(50),
  ship_to_state      VARCHAR(2),
  ship_to_postal     VARCHAR(12),
  tax_location_id    INTEGER REFERENCES tax_locations(id),
  state_rate         NUMERIC(7,6) CHECK (state_rate >= 0 AND state_rate <= 0.2),
  local_rate         NUMERIC(7,6) CHECK (local_rate >= 0 AND local_rate <= 0.2),
  county_code        VARCHAR(10),
  tax_rate_id        INTEGER REFERENCES tax_rates(id), -- the rate period the sale was held under; none for a past sale
  tax_date           DATE,                             -- the business day that rate was chosen for
  tax_exempt         BOOLEAN NOT NULL DEFAULT false,
  exempt_reference   VARCHAR(100),
  -- Where the exemption document is filed: an identifier only, never a link or a path.
  exempt_document_ref VARCHAR(100) CHECK (exempt_document_ref ~ '^[A-Za-z0-9][A-Za-z0-9._-]{2,99}$'),
  currency           VARCHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  subtotal           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  taxable_total      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (taxable_total >= 0),
  state_tax_total    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (state_tax_total >= 0),
  local_tax_total    NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (local_tax_total >= 0),
  tax_total          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  total              NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  already_reported   BOOLEAN NOT NULL DEFAULT false,
  completed_by       VARCHAR(100),
  completed_at       TIMESTAMPTZ,
  cancelled_by       VARCHAR(100),
  cancelled_at       TIMESTAMPTZ,
  cancel_reason      VARCHAR(1000),
  version            INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  CONSTRAINT uq_sales_client_request UNIQUE (client_request_id),
  CONSTRAINT ck_sales_not_nan CHECK ('NaN'::numeric NOT IN (subtotal, discount_total, taxable_total, state_tax_total, local_tax_total, tax_total, total)),
  CONSTRAINT ck_sales_total CHECK (total = subtotal - discount_total + tax_total),
  CONSTRAINT ck_sales_discount CHECK (discount_total <= subtotal),
  CONSTRAINT ck_sales_taxable CHECK (taxable_total <= subtotal - discount_total),
  CONSTRAINT ck_sales_tax_split CHECK (state_tax_total + local_tax_total = tax_total),
  CONSTRAINT ck_sales_exempt CHECK (NOT tax_exempt OR (tax_total = 0 AND taxable_total = 0 AND (status IN ('DRAFT', 'CANCELLED') OR btrim(coalesce(exempt_reference, '')) <> '' AND exempt_document_ref IS NOT NULL))),
  CONSTRAINT ck_sales_reported CHECK (NOT already_reported OR channel = 'HISTORICAL'),
  CONSTRAINT ck_sales_location CHECK (status IN ('DRAFT', 'CANCELLED') OR channel = 'HISTORICAL' OR (tax_location_id IS NOT NULL AND state_rate IS NOT NULL AND local_rate IS NOT NULL)),
  CONSTRAINT ck_sales_completed CHECK (status NOT IN ('COMPLETED', 'REFUNDED') OR (sale_date IS NOT NULL AND completed_at IS NOT NULL AND completed_by IS NOT NULL)),
  CONSTRAINT ck_sales_cancelled CHECK (status <> 'CANCELLED' OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND btrim(coalesce(cancel_reason, '')) <> ''))
);
-- One live (draft or held) sale per website request. A later sale for the same request is possible only while the request
-- still holds a reserved piece the earlier, completed sale left for the customer (guard in pos01_guard_sale below).
CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_order_request ON sales(order_request_id) WHERE status IN ('DRAFT', 'OPEN');
CREATE INDEX IF NOT EXISTS idx_sales_status ON sales(status);
CREATE INDEX IF NOT EXISTS idx_sales_sale_date ON sales(sale_date);

CREATE TABLE IF NOT EXISTS sale_lines (
  id                       SERIAL PRIMARY KEY,
  sale_id                  INTEGER NOT NULL REFERENCES sales(id),
  line_no                  INTEGER NOT NULL CHECK (line_no > 0),
  line_type                VARCHAR(15) NOT NULL CHECK (line_type IN ('UNIT', 'MADE_TO_ORDER', 'CUSTOM', 'DELIVERY')),
  physical_inventory_id    INTEGER REFERENCES physical_inventory(id) ON DELETE RESTRICT,
  artwork_id               VARCHAR(50) REFERENCES artworks(id) ON DELETE RESTRICT,
  -- No foreign key on purpose: editing an artwork's sizes must keep working, and size_label below keeps the history.
  artwork_size_id          INTEGER,
  order_request_item_id    INTEGER REFERENCES order_request_items(id) ON DELETE RESTRICT,
  sku                      VARCHAR(100),
  title                    VARCHAR(500) NOT NULL CHECK (btrim(title) <> ''),
  size_label               VARCHAR(255),
  quantity                 INTEGER NOT NULL DEFAULT 1 CHECK (quantity > 0),
  list_price               NUMERIC(14,2) CHECK (list_price >= 0),
  unit_price               NUMERIC(14,2) NOT NULL CHECK (unit_price >= 0),
  discount_amount          NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  discount_reason          VARCHAR(500),
  taxable                  BOOLEAN NOT NULL,
  tax_amount               NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  line_total               NUMERIC(14,2) NOT NULL CHECK (line_total >= 0),
  active                   BOOLEAN NOT NULL DEFAULT true, -- false: removed before completion, or returned
  was_reserved_by_request  BOOLEAN NOT NULL DEFAULT false,
  cost_status              VARCHAR(15) NOT NULL DEFAULT 'INCOMPLETE' CHECK (cost_status IN ('COMPLETE', 'INCOMPLETE', 'NOT_APPLICABLE')),
  cost_amount              NUMERIC(14,2) CHECK (cost_amount >= 0),
  cost_basis               JSONB,
  returned_at              TIMESTAMPTZ,
  return_reason            VARCHAR(1000),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by               VARCHAR(100) NOT NULL,
  CONSTRAINT uq_sale_lines_number UNIQUE (sale_id, line_no),
  CONSTRAINT ck_sale_lines_not_nan CHECK ('NaN'::numeric NOT IN (list_price, unit_price, discount_amount, tax_amount, line_total, cost_amount)),
  CONSTRAINT ck_sale_lines_total CHECK (line_total = quantity * unit_price - discount_amount),
  CONSTRAINT ck_sale_lines_discount_reason CHECK (discount_amount = 0 OR btrim(coalesce(discount_reason, '')) <> ''),
  CONSTRAINT ck_sale_lines_untaxed CHECK (taxable OR tax_amount = 0),
  CONSTRAINT ck_sale_lines_unit CHECK (CASE WHEN line_type = 'UNIT' THEN physical_inventory_id IS NOT NULL AND artwork_id IS NOT NULL AND quantity = 1 ELSE physical_inventory_id IS NULL END),
  CONSTRAINT ck_sale_lines_made_to_order CHECK (line_type <> 'MADE_TO_ORDER' OR artwork_id IS NOT NULL),
  CONSTRAINT ck_sale_lines_cost CHECK ((cost_status = 'COMPLETE') = (cost_amount IS NOT NULL)),
  CONSTRAINT ck_sale_lines_returned CHECK (returned_at IS NULL OR (NOT active AND btrim(coalesce(return_reason, '')) <> ''))
);
-- A physical piece can be on only one live sale line.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sale_lines_active_unit ON sale_lines(physical_inventory_id) WHERE active;
CREATE INDEX IF NOT EXISTS idx_sale_lines_artwork ON sale_lines(artwork_id);

-- ============================================================
-- Money received and returned
-- ============================================================
CREATE TABLE IF NOT EXISTS bank_transactions (
  id                  SERIAL PRIMARY KEY,
  source              VARCHAR(5) NOT NULL CHECK (source IN ('BANK', 'CHASE')),
  import_batch        VARCHAR(64) NOT NULL,
  row_hash            VARCHAR(64) NOT NULL,
  txn_date            DATE NOT NULL,
  description         VARCHAR(500) NOT NULL DEFAULT '',
  amount              NUMERIC(14,2) NOT NULL, -- negative = money out
  fee_amount          NUMERIC(14,2),
  currency            VARCHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  external_reference  VARCHAR(100),
  status              VARCHAR(10) NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED', 'MATCHED', 'EXCLUDED')),
  difference_amount   NUMERIC(14,2),
  exclude_reason      VARCHAR(500),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          VARCHAR(100) NOT NULL,
  CONSTRAINT uq_bank_transactions_row UNIQUE (source, row_hash),
  CONSTRAINT ck_bank_transactions_not_nan CHECK ('NaN'::numeric NOT IN (amount, fee_amount, difference_amount)),
  CONSTRAINT ck_bank_transactions_excluded CHECK (status <> 'EXCLUDED' OR btrim(coalesce(exclude_reason, '')) <> '')
);

CREATE TABLE IF NOT EXISTS payments (
  id                   SERIAL PRIMARY KEY,
  sale_id              INTEGER NOT NULL REFERENCES sales(id),
  -- PAYMENT: money for the sale. OVERPAYMENT: money beyond it, owed back. REFUND: money returned, against one of them.
  kind                 VARCHAR(11) NOT NULL CHECK (kind IN ('PAYMENT', 'OVERPAYMENT', 'REFUND')),
  method               VARCHAR(5) NOT NULL CHECK (method IN ('CASH', 'ZELLE', 'CHASE')),
  -- How Chase took the money; each way has its own processing fee. NULL: not Chase, or a past sale where it is not known.
  chase_channel        VARCHAR(12) CHECK (chase_channel IN ('TAP_TO_PAY', 'CARD_READER', 'PAYMENT_LINK', 'MANUAL_ENTRY')),
  amount               NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  currency             VARCHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  status               VARCHAR(8) NOT NULL DEFAULT 'RECORDED' CHECK (status IN ('RECORDED', 'VERIFIED', 'VOID')),
  reference            VARCHAR(100) CHECK (btrim(reference) <> ''),
  client_request_id    VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  received_at          TIMESTAMPTZ NOT NULL,
  verified_by          VARCHAR(100),
  verified_at          TIMESTAMPTZ,
  voided_by            VARCHAR(100),
  voided_at            TIMESTAMPTZ,
  void_reason          VARCHAR(1000),
  refunds_payment_id   INTEGER REFERENCES payments(id),
  refund_tax_amount    NUMERIC(14,2),
  fee_amount           NUMERIC(14,2) CHECK (fee_amount >= 0),    -- the fee actually charged
  fee_estimated        NUMERIC(14,2) CHECK (fee_estimated >= 0), -- from the owner's fee rates, or typed by the owner
  change_given         NUMERIC(14,2) CHECK (change_given > 0),   -- cash handed back at once; never part of amount
  CONSTRAINT ck_payments_channel CHECK (chase_channel IS NULL OR method = 'CHASE'),
  CONSTRAINT ck_payments_change CHECK (change_given IS NULL OR (method = 'CASH' AND kind <> 'REFUND')),
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  note                 VARCHAR(1000),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  CONSTRAINT uq_payments_client_request UNIQUE (client_request_id),
  CONSTRAINT ck_payments_not_nan CHECK ('NaN'::numeric NOT IN (amount, refund_tax_amount, fee_amount, fee_estimated, change_given)),
  CONSTRAINT ck_payments_refund CHECK (CASE WHEN kind = 'REFUND'
    THEN refunds_payment_id IS NOT NULL AND refund_tax_amount IS NOT NULL AND refund_tax_amount >= 0 AND refund_tax_amount <= amount
    ELSE refunds_payment_id IS NULL AND refund_tax_amount IS NULL END),
  CONSTRAINT ck_payments_verified CHECK (status <> 'VERIFIED' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL AND (method = 'CASH' OR reference IS NOT NULL))),
  CONSTRAINT ck_payments_void CHECK (status <> 'VOID' OR (voided_by IS NOT NULL AND voided_at IS NOT NULL AND btrim(coalesce(void_reason, '')) <> ''))
);
-- One Zelle or Chase reference pays one thing once, however it is typed (spaces and capitals ignored). Cash has none.
-- One transfer larger than the total is split into a PAYMENT and an OVERPAYMENT with the same reference.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_reference ON payments(kind, method, upper(regexp_replace(reference, '\s', '', 'g')))
  WHERE kind <> 'REFUND' AND status <> 'VOID' AND method <> 'CASH' AND reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_sale ON payments(sale_id);

-- ============================================================
-- Receipts
-- ============================================================
-- Gap-free numbering: the row is locked by the transaction that takes a number, and a rollback gives the number back.
-- The owner's processing-fee rates. No rate is built in. Entries are added, never edited.
CREATE TABLE IF NOT EXISTS payment_fee_rates (
  id             SERIAL PRIMARY KEY,
  method         VARCHAR(5) NOT NULL CHECK (method IN ('CASH','ZELLE','CHASE')),
  -- Chase rates are kept per way of taking the card; other methods have one rate.
  chase_channel  VARCHAR(12) CHECK (chase_channel IN ('TAP_TO_PAY', 'CARD_READER', 'PAYMENT_LINK', 'MANUAL_ENTRY')),
  CONSTRAINT ck_payment_fee_rates_channel CHECK ((method = 'CHASE') = (chase_channel IS NOT NULL)),
  percent_rate   NUMERIC(7,6) NOT NULL CHECK (percent_rate >= 0 AND percent_rate <= 0.2),
  fixed_amount   NUMERIC(14,2) NOT NULL CHECK (fixed_amount >= 0 AND fixed_amount <> 'NaN'::numeric),
  effective_from DATE NOT NULL,
  source_note    VARCHAR(500) NOT NULL CHECK (btrim(source_note) <> ''),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     VARCHAR(100) NOT NULL
);

-- A payment that looks like one already recorded waits here for the owner. It is not money until approved.
CREATE TABLE IF NOT EXISTS payment_approvals (
  id                SERIAL PRIMARY KEY,
  sale_id           INTEGER NOT NULL REFERENCES sales(id),
  client_request_id VARCHAR(64) NOT NULL UNIQUE,
  request_hash      VARCHAR(64) NOT NULL,
  method            VARCHAR(5) NOT NULL CHECK (method IN ('CASH','ZELLE','CHASE')),
  amount            NUMERIC(14,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  request           JSONB NOT NULL,
  matches           JSONB NOT NULL, -- the entries it looked like
  evidence          VARCHAR(1000) NOT NULL CHECK (length(btrim(evidence)) >= 10),
  status            VARCHAR(8) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
  requested_by      VARCHAR(100) NOT NULL,
  requested_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by        VARCHAR(100),
  decided_at        TIMESTAMPTZ,
  decision_note     VARCHAR(1000),
  payment_id        INTEGER REFERENCES payments(id),
  CONSTRAINT ck_payment_approvals_decision CHECK (
    (status = 'PENDING') = (decided_by IS NULL) AND (decided_by IS NULL) = (decided_at IS NULL) AND (status = 'APPROVED') = (payment_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_payment_approvals_sale ON payment_approvals(sale_id);

CREATE TABLE IF NOT EXISTS receipt_counters (
  series       VARCHAR(10) PRIMARY KEY,
  last_number  INTEGER NOT NULL CHECK (last_number > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS receipts (
  id              SERIAL PRIMARY KEY,
  sale_id         INTEGER NOT NULL REFERENCES sales(id),
  receipt_number  VARCHAR(30) NOT NULL CHECK (btrim(receipt_number) <> ''),
  kind            VARCHAR(7) NOT NULL CHECK (kind IN ('SALE', 'DEPOSIT', 'REFUND')),
  snapshot        JSONB NOT NULL,
  pdf             BYTEA,
  sha256          VARCHAR(64),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      VARCHAR(100) NOT NULL,
  CONSTRAINT uq_receipts_number UNIQUE (receipt_number),
  CONSTRAINT ck_receipts_pdf CHECK ((pdf IS NULL) = (sha256 IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_receipts_sale ON receipts(sale_id);

-- ============================================================
-- Tax filings, expenses and adjustments, audit history
-- ============================================================
CREATE TABLE IF NOT EXISTS tax_filings (
  id                      SERIAL PRIMARY KEY,
  period_start            DATE NOT NULL,
  period_end              DATE NOT NULL,
  revision                INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  figures                 JSONB NOT NULL,
  filed_on                DATE NOT NULL,
  confirmation_reference  VARCHAR(100),
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by              VARCHAR(100) NOT NULL,
  CONSTRAINT uq_tax_filings_period UNIQUE (period_start, period_end, revision),
  CONSTRAINT ck_tax_filings_period CHECK (period_end >= period_start)
);

CREATE TABLE IF NOT EXISTS finance_entries (
  id                   SERIAL PRIMARY KEY,
  kind                 VARCHAR(15) NOT NULL CHECK (kind IN ('EXPENSE', 'USE_TAX', 'TAX_ADJUSTMENT', 'COST_ADJUSTMENT')),
  entry_date           DATE NOT NULL,
  amount               NUMERIC(14,2) NOT NULL CHECK (amount <> 0),
  currency             VARCHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  category             VARCHAR(60),
  description          VARCHAR(500) NOT NULL CHECK (btrim(description) <> ''),
  vendor               VARCHAR(255),
  sale_line_id         INTEGER REFERENCES sale_lines(id),
  reverses_id          INTEGER REFERENCES finance_entries(id),
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  CONSTRAINT uq_finance_entries_reversal UNIQUE (reverses_id),
  CONSTRAINT ck_finance_entries_not_nan CHECK (amount <> 'NaN'::numeric),
  CONSTRAINT ck_finance_entries_cost CHECK (kind <> 'COST_ADJUSTMENT' OR sale_line_id IS NOT NULL),
  CONSTRAINT ck_finance_entries_sign CHECK (reverses_id IS NOT NULL OR kind NOT IN ('EXPENSE', 'USE_TAX') OR amount > 0)
);
CREATE INDEX IF NOT EXISTS idx_finance_entries_date ON finance_entries(entry_date);

CREATE TABLE IF NOT EXISTS sales_audit (
  id          SERIAL PRIMARY KEY,
  action      VARCHAR(60) NOT NULL,
  sale_id     INTEGER REFERENCES sales(id),
  entity      VARCHAR(40),
  entity_id   VARCHAR(50),
  details     JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by  VARCHAR(100) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_audit_sale ON sales_audit(sale_id);

-- POS-8. The owner's explicit decision that sales are recorded here. One row at most, never changed or removed. Until it
-- exists nothing about the older order screens changes; from then on a US request is fulfilled only through a sale.
CREATE TABLE IF NOT EXISTS pos_activation (
  id            SMALLINT PRIMARY KEY CHECK (id = 1),
  activated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_by  VARCHAR(100) NOT NULL,
  note          TEXT NOT NULL CHECK (length(btrim(note)) >= 10)
);

-- ============================================================
-- Guards
-- ============================================================
CREATE OR REPLACE FUNCTION pos01_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'POS01: % rows are permanent records', TG_TABLE_NAME USING ERRCODE = '23514';
END $$;

CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_locations BEFORE DELETE OR TRUNCATE ON tax_locations FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_rates BEFORE DELETE OR TRUNCATE ON tax_rates FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sales BEFORE DELETE OR TRUNCATE ON sales FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sale_lines BEFORE DELETE OR TRUNCATE ON sale_lines FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_bank_transactions BEFORE DELETE OR TRUNCATE ON bank_transactions FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payments BEFORE DELETE OR TRUNCATE ON payments FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_receipt_counters BEFORE DELETE OR TRUNCATE ON receipt_counters FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_receipts BEFORE DELETE OR TRUNCATE ON receipts FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_filings BEFORE UPDATE OR DELETE OR TRUNCATE ON tax_filings FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_finance_entries BEFORE DELETE OR TRUNCATE ON finance_entries FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sales_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON sales_audit FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payment_fee_rates BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_fee_rates FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payment_approvals BEFORE DELETE OR TRUNCATE ON payment_approvals FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_pos_activation BEFORE UPDATE OR DELETE OR TRUNCATE ON pos_activation FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();

-- A request is decided once, and what was asked never changes.
CREATE OR REPLACE FUNCTION pos01_guard_payment_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'PENDING'
     OR to_jsonb(NEW) - '{status,decided_by,decided_at,decision_note,payment_id}'::text[]
        IS DISTINCT FROM to_jsonb(OLD) - '{status,decided_by,decided_at,decision_note,payment_id}'::text[] THEN
    RAISE EXCEPTION 'POS01: an approval request is decided once and cannot be rewritten' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_payment_approval BEFORE UPDATE ON payment_approvals FOR EACH ROW EXECUTE FUNCTION pos01_guard_payment_approval();

-- Two rate periods of one location never overlap. The location row is locked so two inserts cannot both pass.
-- A period that sales were held under keeps its rates and start; it can only be ended, never before its last sale.
CREATE OR REPLACE FUNCTION pos01_guard_tax_rate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM tax_locations WHERE id = NEW.tax_location_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' AND EXISTS (
       SELECT 1 FROM sales s WHERE s.tax_rate_id = OLD.id AND s.status <> 'CANCELLED'
          AND (ROW(NEW.tax_location_id, NEW.state_rate, NEW.local_rate, NEW.effective_from)
                 IS DISTINCT FROM ROW(OLD.tax_location_id, OLD.state_rate, OLD.local_rate, OLD.effective_from)
               OR NEW.effective_to < s.tax_date)) THEN
    RAISE EXCEPTION 'POS01: sales have used this rate' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM tax_rates r WHERE r.tax_location_id = NEW.tax_location_id AND r.id <> NEW.id
             AND daterange(r.effective_from, r.effective_to, '[]') && daterange(NEW.effective_from, NEW.effective_to, '[]')) THEN
    RAISE EXCEPTION 'POS01: this location already has a rate for part of that period' USING ERRCODE = '23P01';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_tax_rate BEFORE INSERT OR UPDATE ON tax_rates FOR EACH ROW EXECUTE FUNCTION pos01_guard_tax_rate();

-- Where a sale took place stays true: the state, county and kind of a location with sales cannot change.
CREATE OR REPLACE FUNCTION pos01_guard_tax_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.state, NEW.county_code, NEW.kind) IS DISTINCT FROM ROW(OLD.state, OLD.county_code, OLD.kind)
     AND EXISTS (SELECT 1 FROM sales WHERE tax_location_id = OLD.id AND status NOT IN ('DRAFT', 'CANCELLED')) THEN
    RAISE EXCEPTION 'POS01: sales have used this location' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_tax_location BEFORE UPDATE ON tax_locations FOR EACH ROW EXECUTE FUNCTION pos01_guard_tax_location();

-- A sale that is held (not a past sale) carries the rate in force at its active location on its tax date.
CREATE OR REPLACE FUNCTION pos01_check_tax_basis(s sales) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM tax_rates r JOIN tax_locations t ON t.id = r.tax_location_id
    WHERE r.id = s.tax_rate_id AND t.id = s.tax_location_id AND t.active AND t.county_code IS NOT DISTINCT FROM s.county_code
      AND r.state_rate = s.state_rate AND r.local_rate = s.local_rate
      AND s.tax_date >= r.effective_from AND (r.effective_to IS NULL OR s.tax_date <= r.effective_to)
      FOR SHARE OF t;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'POS01: a held sale needs the tax rate in force at its location' USING ERRCODE = '23514';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION pos01_guard_sale() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l        record;
  paid     numeric; -- payments not voided
  verified numeric; -- payments verified
  refunded numeric; -- refunds of payments, not voided
  returned numeric; -- refunds of payments, verified
  taxback  numeric; -- tax in those verified refunds
  extra    numeric; -- overpayments still held
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('DRAFT', 'OPEN') THEN
      RAISE EXCEPTION 'POS01: a sale starts as a draft or open' USING ERRCODE = '23514';
    END IF;
    -- A request already on a sale (not cancelled) takes another only for a piece the earlier sale left reserved for the customer.
    IF NEW.order_request_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM sales s WHERE s.order_request_id = NEW.order_request_id AND s.status <> 'CANCELLED')
       AND NOT EXISTS (SELECT 1 FROM order_request_items i JOIN physical_inventory u ON u.id = i.physical_inventory_id
                        WHERE i.order_request_id = NEW.order_request_id AND u.status = 'RESERVED') THEN
      RAISE EXCEPTION 'POS01: order request % is already on a sale', NEW.order_request_id USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'OPEN' AND NEW.channel <> 'HISTORICAL' THEN
      PERFORM pos01_check_tax_basis(NEW);
    END IF;
    RETURN NEW;
  END IF;

  IF ROW(NEW.id, NEW.client_request_id, NEW.created_at, NEW.created_by) IS DISTINCT FROM ROW(OLD.id, OLD.client_request_id, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION 'POS01: the identity of a sale cannot change' USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND (OLD.status || '>' || NEW.status) NOT IN ('DRAFT>OPEN', 'DRAFT>CANCELLED', 'OPEN>CANCELLED', 'OPEN>COMPLETED', 'COMPLETED>REFUNDED') THEN
    RAISE EXCEPTION 'POS01: a sale cannot go from % to %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'DRAFT' AND NEW.status = 'OPEN' AND NEW.channel <> 'HISTORICAL' THEN
    PERFORM pos01_check_tax_basis(NEW);
  END IF;
  IF OLD.status = 'OPEN' AND ROW(NEW.tax_location_id, NEW.tax_rate_id, NEW.tax_date, NEW.state_rate, NEW.local_rate, NEW.county_code, NEW.tax_exempt, NEW.exempt_reference, NEW.exempt_document_ref, NEW.channel)
       IS DISTINCT FROM ROW(OLD.tax_location_id, OLD.tax_rate_id, OLD.tax_date, OLD.state_rate, OLD.local_rate, OLD.county_code, OLD.tax_exempt, OLD.exempt_reference, OLD.exempt_document_ref, OLD.channel) THEN
    -- The one exception: the owner applying the current rate (marked for this transaction), checked like a new hold.
    IF coalesce(current_setting('pos.reprice', true), '') <> 'on' OR NEW.status <> 'OPEN'
       OR ROW(NEW.tax_location_id, NEW.county_code, NEW.tax_exempt, NEW.exempt_reference, NEW.exempt_document_ref, NEW.channel)
          IS DISTINCT FROM ROW(OLD.tax_location_id, OLD.county_code, OLD.tax_exempt, OLD.exempt_reference, OLD.exempt_document_ref, OLD.channel) THEN
      RAISE EXCEPTION 'POS01: the tax basis of a held sale cannot change' USING ERRCODE = '23514';
    END IF;
    PERFORM pos01_check_tax_basis(NEW);
  END IF;

  -- Closed sales: only the customer's contact details (and, for a completed sale, the move to REFUNDED) may change.
  IF OLD.status IN ('COMPLETED', 'REFUNDED', 'CANCELLED')
     AND to_jsonb(NEW) - '{status,customer_email,customer_phone,version}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{status,customer_email,customer_phone,version}'::text[] THEN
    RAISE EXCEPTION 'POS01: a closed sale cannot be changed' USING ERRCODE = '23514';
  END IF;

  -- o is the payment a refund is against.
  SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status = 'VERIFIED'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT'), 0),
         coalesce(sum(p.refund_tax_amount) FILTER (WHERE p.status = 'VERIFIED'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'OVERPAYMENT' AND p.status <> 'VOID'), 0)
           - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'OVERPAYMENT'), 0)
    INTO paid, verified, refunded, returned, taxback, extra
    FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
   WHERE p.sale_id = OLD.id;

  IF OLD.status IN ('DRAFT', 'OPEN') AND NEW.total <> OLD.total AND paid - returned > NEW.total THEN
    RAISE EXCEPTION 'POS01: the total cannot be less than the money already received' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('DRAFT', 'OPEN') AND NEW.total <> OLD.total AND extra <> 0 THEN
    RAISE EXCEPTION 'POS01: the total cannot change while money beyond it is held' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' THEN
    IF paid - returned <> 0 OR extra <> 0 THEN
      RAISE EXCEPTION 'POS01: refund or void the payments before cancelling' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM sale_lines WHERE sale_id = OLD.id AND active) THEN
      RAISE EXCEPTION 'POS01: release the lines before cancelling' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'COMPLETED' AND OLD.status <> 'COMPLETED' THEN
    IF EXISTS (SELECT 1 FROM payment_approvals WHERE sale_id = OLD.id AND status = 'PENDING') THEN
      RAISE EXCEPTION 'POS01: a payment is waiting for the owner to decide' USING ERRCODE = '23514';
    END IF;
    SELECT count(*) AS n,
           coalesce(sum(quantity * unit_price), 0) AS subtotal,
           coalesce(sum(discount_amount), 0) AS discount,
           coalesce(sum(line_total) FILTER (WHERE taxable), 0) AS taxable,
           coalesce(sum(tax_amount), 0) AS tax
      INTO l FROM sale_lines WHERE sale_id = OLD.id AND active;
    IF l.n = 0 OR l.subtotal <> NEW.subtotal OR l.discount <> NEW.discount_total OR l.tax <> NEW.tax_total
       OR NEW.taxable_total <> (CASE WHEN NEW.tax_exempt THEN 0 ELSE l.taxable END) THEN
      RAISE EXCEPTION 'POS01: the sale totals do not match its lines' USING ERRCODE = '23514';
    END IF;
    IF verified - refunded <> NEW.total THEN
      RAISE EXCEPTION 'POS01: verified payments must equal the total' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'REFUNDED' AND OLD.status <> 'REFUNDED' THEN
    IF paid - returned > 0 THEN
      RAISE EXCEPTION 'POS01: the sale is not fully refunded' USING ERRCODE = '23514';
    END IF;
    IF taxback <> NEW.tax_total THEN
      RAISE EXCEPTION 'POS01: a fully refunded sale returns all of its tax' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_sale BEFORE INSERT OR UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION pos01_guard_sale();

CREATE OR REPLACE FUNCTION pos01_guard_sale_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sale_status text;
BEGIN
  SELECT status INTO sale_status FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' AND ROW(NEW.id, NEW.sale_id, NEW.line_no, NEW.created_at, NEW.created_by) IS DISTINCT FROM ROW(OLD.id, OLD.sale_id, OLD.line_no, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION 'POS01: a sale line cannot be moved or renumbered' USING ERRCODE = '23514';
  END IF;
  IF sale_status IN ('DRAFT', 'OPEN') THEN
    IF NEW.returned_at IS NOT NULL THEN
      RAISE EXCEPTION 'POS01: only a completed sale can take a return' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'POS01: lines cannot be added to a closed sale' USING ERRCODE = '23514';
  END IF;
  -- Closed sale: the only change is one return of an active line on a completed or refunded sale.
  IF sale_status = 'CANCELLED' OR NOT OLD.active OR NEW.active OR NEW.returned_at IS NULL
     OR to_jsonb(NEW) - '{active,returned_at,return_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{active,returned_at,return_reason}'::text[] THEN
    RAISE EXCEPTION 'POS01: the lines of a closed sale cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_sale_line BEFORE INSERT OR UPDATE ON sale_lines FOR EACH ROW EXECUTE FUNCTION pos01_guard_sale_line();

-- The sale row is locked first, so two payments or refunds on one sale are checked one after the other.
CREATE OR REPLACE FUNCTION pos01_guard_payment() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s        record;
  source   record;
  paid     numeric;
  returned numeric;
  against  numeric;
  taxback  numeric;
  against_kind text; -- kind of the payment a refund is against
BEGIN
  -- One Zelle or Chase reference belongs to one sale, whichever kind of entry it is. The lock makes two sales take turns.
  IF NEW.kind <> 'REFUND' AND NEW.method <> 'CASH' AND NEW.reference IS NOT NULL AND NEW.status <> 'VOID' THEN
    PERFORM pg_advisory_xact_lock(hashtext('pos01-ref:' || NEW.method || ':' || upper(regexp_replace(NEW.reference, '\s', '', 'g'))));
    IF EXISTS (SELECT 1 FROM payments p WHERE p.sale_id <> NEW.sale_id AND p.kind <> 'REFUND' AND p.status <> 'VOID' AND p.method = NEW.method
                AND upper(regexp_replace(p.reference, '\s', '', 'g')) = upper(regexp_replace(NEW.reference, '\s', '', 'g'))) THEN
      RAISE EXCEPTION 'POS01: that payment reference is already recorded on another sale' USING ERRCODE = '23505', CONSTRAINT = 'uq_payments_reference';
    END IF;
  END IF;

  SELECT status, total, tax_total INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;

  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - '{status,reference,verified_by,verified_at,voided_by,voided_at,void_reason,fee_amount,fee_estimated,bank_transaction_id,note}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{status,reference,verified_by,verified_at,voided_by,voided_at,void_reason,fee_amount,fee_estimated,bank_transaction_id,note}'::text[] THEN
      RAISE EXCEPTION 'POS01: the amount, method and details of a payment cannot change' USING ERRCODE = '23514';
    END IF;
    IF OLD.reference IS NOT NULL AND NEW.reference IS DISTINCT FROM OLD.reference THEN
      RAISE EXCEPTION 'POS01: a payment reference cannot change; void the payment and record it again' USING ERRCODE = '23514';
    END IF;
    IF OLD.verified_at IS NOT NULL AND ROW(NEW.verified_by, NEW.verified_at) IS DISTINCT FROM ROW(OLD.verified_by, OLD.verified_at) THEN
      RAISE EXCEPTION 'POS01: who verified a payment cannot change' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'VOID' AND ROW(NEW.status, NEW.voided_by, NEW.voided_at, NEW.void_reason) IS DISTINCT FROM ROW(OLD.status, OLD.voided_by, OLD.voided_at, OLD.void_reason) THEN
      RAISE EXCEPTION 'POS01: a voided payment stays voided' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'VERIFIED' AND NEW.status = 'RECORDED' THEN
      RAISE EXCEPTION 'POS01: a verified payment cannot become unverified' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'VOID' AND OLD.status <> 'VOID' THEN
      IF NEW.kind <> 'REFUND' THEN
        IF NEW.kind = 'PAYMENT' AND s.status IN ('COMPLETED', 'REFUNDED') THEN
          RAISE EXCEPTION 'POS01: a payment on a completed sale is corrected with a refund, not voided' USING ERRCODE = '23514';
        END IF;
        IF EXISTS (SELECT 1 FROM payments WHERE refunds_payment_id = NEW.id AND status <> 'VOID') THEN
          RAISE EXCEPTION 'POS01: this payment has a refund; void the refund first' USING ERRCODE = '23514';
        END IF;
      ELSE
        SELECT kind INTO against_kind FROM payments WHERE id = NEW.refunds_payment_id;
        IF against_kind = 'PAYMENT' THEN
          IF s.status = 'REFUNDED' THEN
            RAISE EXCEPTION 'POS01: the refunds of a refunded sale cannot be voided' USING ERRCODE = '23514';
          END IF;
          SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0),
                 coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT' AND p.id <> NEW.id), 0)
            INTO paid, returned
            FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
           WHERE p.sale_id = NEW.sale_id;
          IF paid - returned > s.total THEN
            RAISE EXCEPTION 'POS01: voiding this refund would leave the sale overpaid' USING ERRCODE = '23514';
          END IF;
        END IF;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'VOID' THEN
    RAISE EXCEPTION 'POS01: a payment cannot be created voided' USING ERRCODE = '23514';
  END IF;
  SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT'), 0),
         coalesce(sum(p.refund_tax_amount) FILTER (WHERE p.status <> 'VOID'), 0)
    INTO paid, returned, taxback
    FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
   WHERE p.sale_id = NEW.sale_id;

  IF NEW.kind = 'PAYMENT' THEN
    IF s.status <> 'OPEN' THEN
      RAISE EXCEPTION 'POS01: payments are recorded on an open sale' USING ERRCODE = '23514';
    END IF;
    IF paid - returned + NEW.amount > s.total THEN
      RAISE EXCEPTION 'POS01: payments would exceed the sale total' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.kind = 'OVERPAYMENT' THEN
    IF s.status = 'DRAFT' OR (s.status = 'OPEN' AND paid - returned < s.total) THEN
      RAISE EXCEPTION 'POS01: the sale is not fully paid; record it as a payment' USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT sale_id, kind, status, amount INTO source FROM payments WHERE id = NEW.refunds_payment_id;
    IF source.sale_id IS DISTINCT FROM NEW.sale_id OR source.kind = 'REFUND' OR source.status <> 'VERIFIED' THEN
      RAISE EXCEPTION 'POS01: a refund must be against a verified payment of the same sale' USING ERRCODE = '23514';
    END IF;
    -- CANCELLED: a return recorded before cancelling was voided (it never arrived) and the money must still go back.
    IF source.kind = 'PAYMENT' AND s.status NOT IN ('OPEN', 'COMPLETED', 'CANCELLED') THEN
      RAISE EXCEPTION 'POS01: this sale cannot take a refund' USING ERRCODE = '23514';
    END IF;
    SELECT coalesce(sum(amount), 0) INTO against FROM payments WHERE refunds_payment_id = NEW.refunds_payment_id AND status <> 'VOID';
    IF against + NEW.amount > source.amount THEN
      RAISE EXCEPTION 'POS01: refunds would exceed the money received' USING ERRCODE = '23514';
    END IF;
    IF NEW.refund_tax_amount <> 0 AND (source.kind <> 'PAYMENT' OR s.status <> 'COMPLETED') THEN
      RAISE EXCEPTION 'POS01: money returned that was never a completed sale carries no tax' USING ERRCODE = '23514';
    END IF;
    IF taxback + NEW.refund_tax_amount > s.tax_total THEN
      RAISE EXCEPTION 'POS01: refunded tax would exceed the tax charged' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_payment BEFORE INSERT OR UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION pos01_guard_payment();

-- A receipt is issued once; the only later change is attaching its PDF, once.
CREATE OR REPLACE FUNCTION pos01_guard_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.pdf IS NOT NULL OR NEW.pdf IS NULL OR to_jsonb(NEW) - '{pdf,sha256}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{pdf,sha256}'::text[] THEN
    RAISE EXCEPTION 'POS01: an issued receipt cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_receipt BEFORE UPDATE ON receipts FOR EACH ROW EXECUTE FUNCTION pos01_guard_receipt();

-- Take a number with: INSERT INTO receipt_counters (series, last_number) VALUES ($1, 1)
--   ON CONFLICT (series) DO UPDATE SET last_number = receipt_counters.last_number + 1 RETURNING last_number
CREATE OR REPLACE FUNCTION pos01_guard_receipt_counter() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.last_number <> 1)
     OR (TG_OP = 'UPDATE' AND (NEW.series <> OLD.series OR NEW.last_number <> OLD.last_number + 1)) THEN
    RAISE EXCEPTION 'POS01: receipt numbers are issued one at a time and never reused' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_receipt_counter BEFORE INSERT OR UPDATE ON receipt_counters FOR EACH ROW EXECUTE FUNCTION pos01_guard_receipt_counter();

-- Corrections are made by a reversing entry. The only later change is the match with a bank line.
CREATE OR REPLACE FUNCTION pos01_guard_finance_entry() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - 'bank_transaction_id' IS DISTINCT FROM to_jsonb(OLD) - 'bank_transaction_id' THEN
      RAISE EXCEPTION 'POS01: an entry cannot be changed; reverse it and enter it again' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.reverses_id IS NOT NULL THEN
    SELECT kind, amount, reverses_id, sale_line_id INTO original FROM finance_entries WHERE id = NEW.reverses_id;
    IF original.reverses_id IS NOT NULL OR NEW.kind IS DISTINCT FROM original.kind OR NEW.amount IS DISTINCT FROM -original.amount
       OR NEW.sale_line_id IS DISTINCT FROM original.sale_line_id THEN
      RAISE EXCEPTION 'POS01: a reversal must exactly cancel an original entry' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_finance_entry BEFORE INSERT OR UPDATE ON finance_entries FOR EACH ROW EXECUTE FUNCTION pos01_guard_finance_entry();

-- An imported bank line is evidence: only its matching state may change.
CREATE OR REPLACE FUNCTION pos01_guard_bank_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - '{status,difference_amount,exclude_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{status,difference_amount,exclude_reason}'::text[] THEN
    RAISE EXCEPTION 'POS01: an imported bank line cannot be changed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_bank_transaction BEFORE UPDATE ON bank_transactions FOR EACH ROW EXECUTE FUNCTION pos01_guard_bank_transaction();

-- POS-8. Does a request need its sale recorded once POS is active? Yes unless every item was quoted for a country on this
-- list: real countries other than the US and its territories (Puerto Rico, Guam, the Virgin Islands and so on count as the
-- US). A blank, malformed, lower-case or unlisted code, or no quote at all, counts as the US, so nothing is let through for
-- lack of data. to_jsonb(i) keeps this working on a database whose order items have no quote columns.
CREATE OR REPLACE FUNCTION pos01_request_is_us(request_id INTEGER) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM order_request_items i WHERE i.order_request_id = request_id)
      OR EXISTS (SELECT 1 FROM order_request_items i WHERE i.order_request_id = request_id
                   AND coalesce(to_jsonb(i)->>'quote_country_code', '') <> ALL (ARRAY['AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AQ', 'AR', 'AT', 'AU', 'AW', 'AX', 'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ', 'BR', 'BS', 'BT', 'BV', 'BW', 'BY', 'BZ', 'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK', 'CL', 'CM', 'CN', 'CO', 'CR', 'CU', 'CV', 'CW', 'CX', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM', 'DO', 'DZ', 'EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FK', 'FM', 'FO', 'FR', 'GA', 'GB', 'GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GS', 'GT', 'GW', 'GY', 'HK', 'HM', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IM', 'IN', 'IO', 'IQ', 'IR', 'IS', 'IT', 'JE', 'JM', 'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN', 'KP', 'KR', 'KW', 'KY', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV', 'LY', 'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MQ', 'MR', 'MS', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NC', 'NE', 'NF', 'NG', 'NI', 'NL', 'NO', 'NP', 'NR', 'NU', 'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM', 'PN', 'PS', 'PT', 'PW', 'PY', 'QA', 'RE', 'RO', 'RS', 'RU', 'RW', 'SA', 'SB', 'SC', 'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV', 'SX', 'SY', 'SZ', 'TC', 'TD', 'TF', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR', 'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'UY', 'UZ', 'VA', 'VC', 'VE', 'VG', 'VN', 'VU', 'WF', 'WS', 'YE', 'YT', 'ZA', 'ZM', 'ZW']::text[]))
$$;

-- POS-8. A website request on a sale changes only through the sale. Once the owner has activated POS, a request is not
-- marked fulfilled without a sale unless every item was quoted for a country other than the US (those are not recorded
-- here); a request with no quote country is treated as US. The older order actions do not set the mark, so this guards them.
-- to_jsonb(i) keeps this working on a database whose order items have no quote columns.
CREATE OR REPLACE FUNCTION pos01_guard_order_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('pos.write', true) IS DISTINCT FROM 'on' THEN
    IF EXISTS (SELECT 1 FROM sales WHERE order_request_id = OLD.id AND status <> 'CANCELLED') THEN
      RAISE EXCEPTION 'POS01: order request % is on a sale; change it through the sale', OLD.id USING ERRCODE = '23514';
    END IF;
    -- Turning sales recording on takes this lock exclusively until it commits (activation.js): a fulfilment that began just
    -- before it finishes first, one that begins during it waits and then sees it. Nothing slips between the two.
    IF NEW.status = 'FULFILLED' THEN
      PERFORM pg_advisory_xact_lock_shared(hashtext('pos01_activation'));
    END IF;
    IF NEW.status = 'FULFILLED' AND EXISTS (SELECT 1 FROM pos_activation) AND pos01_request_is_us(OLD.id) THEN
      RAISE EXCEPTION 'POS01: record a sale to fulfil order request %', OLD.id USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_order_request BEFORE UPDATE OF status ON order_requests FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION pos01_guard_order_request();

-- Inventory guard. It holds even if the application is rolled back to a build that knows nothing about sales.
CREATE OR REPLACE FUNCTION pos01_guard_unit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('pos.write', true) IS DISTINCT FROM 'on'
     -- A draft is only a cart: it has set nothing aside, so it never stands in the way.
     AND EXISTS (SELECT 1 FROM sale_lines l JOIN sales s ON s.id = l.sale_id
                  WHERE l.physical_inventory_id = OLD.id AND l.active AND s.status <> 'DRAFT') THEN
    RAISE EXCEPTION 'POS01: unit % is part of a sale; change it through the sale', OLD.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_unit BEFORE UPDATE OF status ON physical_inventory FOR EACH ROW
  WHEN (OLD.status IN ('RESERVED', 'SOLD') AND NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION pos01_guard_unit();

COMMIT;
