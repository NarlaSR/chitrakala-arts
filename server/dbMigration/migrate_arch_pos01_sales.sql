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
--   * only a completed sale's refunds carry tax, and a sale is REFUNDED only when all its money and tax went back; a refund
--     voided afterwards completes the sale again, and a payment voided on a completed sale reopens it (checked at commit);
--   * the lines of a return are written with the return and never added afterwards;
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
  -- POS-9. What the customer was told about money paid before the sale is finished. NULL: not stated. Owner only. No
  -- tax is worked out from it: the deposit tax treatment is still to be confirmed with Georgia DOR.
  deposit_terms      VARCHAR(14) CHECK (deposit_terms IN ('REFUNDABLE', 'NON_REFUNDABLE')),
  deposit_terms_note VARCHAR(500),
  deposit_terms_by   VARCHAR(100),
  deposit_terms_at   TIMESTAMPTZ,
  -- The day the customer agreed to the terms. Terms already recorded, or recorded after money was taken, change only with this
  -- and a new note (the customer's documented agreement).
  deposit_terms_agreed_on DATE,
  -- POS-9 final. Set when a completed sale is held again because a payment on it was entered by mistake. It is never removed:
  -- the sale keeps its date and tax figures, and it is cancelled only once the pieces are confirmed to be back.
  reopened_at           TIMESTAMPTZ,
  recovery_confirmed_by VARCHAR(100),
  recovery_note         VARCHAR(1000),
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
  cost_status              VARCHAR(15) NOT NULL DEFAULT 'INCOMPLETE' CHECK (cost_status IN ('COMPLETE', 'ESTIMATED', 'INCOMPLETE', 'NOT_APPLICABLE')),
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
  CONSTRAINT ck_sale_lines_cost CHECK ((cost_status IN ('COMPLETE', 'ESTIMATED')) = (cost_amount IS NOT NULL)),
  CONSTRAINT ck_sale_lines_returned CHECK (returned_at IS NULL OR (NOT active AND btrim(coalesce(return_reason, '')) <> ''))
);
-- A physical piece can be on only one live sale line.
CREATE UNIQUE INDEX IF NOT EXISTS uq_sale_lines_active_unit ON sale_lines(physical_inventory_id) WHERE active;
CREATE INDEX IF NOT EXISTS idx_sale_lines_artwork ON sale_lines(artwork_id);

-- ============================================================
-- Money received and returned
-- ============================================================
-- POS-11. One approved statement file. Rows: the file's digest and the column mapping the owner approved, never changed.
CREATE TABLE IF NOT EXISTS bank_imports (
  id                  SERIAL PRIMARY KEY,
  source              VARCHAR(5) NOT NULL CHECK (source IN ('BANK', 'CHASE')),
  account_ref         VARCHAR(60) NOT NULL CHECK (btrim(account_ref) <> ''), -- a name for the account, never its number
  account_last4       VARCHAR(4) NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'), -- with source, what tells accounts apart
  file_name           VARCHAR(255),
  file_sha256         VARCHAR(64) NOT NULL,
  mapping             JSONB NOT NULL,
  summary             JSONB NOT NULL,
  client_request_id   VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash        VARCHAR(64) NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          VARCHAR(100) NOT NULL,
  CONSTRAINT uq_bank_imports_request UNIQUE (client_request_id),
  CONSTRAINT ck_bank_imports_no_number CHECK (account_ref !~ '[0-9]([ .-]?[0-9]){4}')
);

-- A statement line. BANK: a line of a bank account statement. CHASE: a line of the card processing report, where amount is
-- the gross, fee_amount the fee charged (negative: fee given back) and the net is amount less fee.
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
  status              VARCHAR(10) NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED', 'PARTIAL', 'MATCHED', 'EXCLUDED')),
  difference_amount   NUMERIC(14,2), -- what no match accounts for yet
  exclude_reason      VARCHAR(500),
  import_id           INTEGER REFERENCES bank_imports(id),
  account_ref         VARCHAR(60) NOT NULL DEFAULT '',
  line_type           VARCHAR(12) CHECK (line_type IN ('SALE', 'REFUND', 'CHARGEBACK', 'FEE', 'ADJUSTMENT')),
  batch_ref           VARCHAR(100), -- the settlement batch or deposit id the processor gives
  source_row          INTEGER,
  raw                 JSONB, -- the chosen columns of the file row, account and card numbers cut to their last four digits
  note                VARCHAR(500),
  account_last4       VARCHAR(4) NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          VARCHAR(100) NOT NULL,
  CONSTRAINT uq_bank_transactions_row UNIQUE (source, row_hash),
  CONSTRAINT ck_bank_transactions_not_nan CHECK ('NaN'::numeric NOT IN (amount, fee_amount, difference_amount)),
  CONSTRAINT ck_bank_transactions_type CHECK (line_type IS NULL OR source = 'CHASE'),
  CONSTRAINT ck_bank_transactions_excluded CHECK (status <> 'EXCLUDED' OR btrim(coalesce(exclude_reason, '')) <> ''),
  -- Money out of an imported statement is set aside only with a fuller reason.
  CONSTRAINT ck_bank_transactions_deduction CHECK (status <> 'EXCLUDED' OR import_id IS NULL OR amount >= 0 OR length(btrim(coalesce(exclude_reason, ''))) >= 20)
);
CREATE INDEX IF NOT EXISTS idx_bank_transactions_date ON bank_transactions(txn_date);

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
  fee_amount           NUMERIC(14,2),                            -- the fee actually charged (a refund may get a fee back)
  fee_estimated        NUMERIC(14,2) CHECK (fee_estimated >= 0), -- from the owner's fee rates, or typed by the owner
  change_given         NUMERIC(14,2) CHECK (change_given > 0),   -- cash handed back at once; never part of amount
  CONSTRAINT ck_payments_channel CHECK (chase_channel IS NULL OR method = 'CHASE'),
  CONSTRAINT ck_payments_fee CHECK (fee_amount >= 0 OR kind = 'REFUND'),
  CONSTRAINT ck_payments_change CHECK (change_given IS NULL OR (method = 'CASH' AND kind <> 'REFUND')),
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  note                 VARCHAR(1000),
  -- POS-9. Money returned says why, and whether it settles goods taken back from a completed sale (for_return). For a
  -- refund, received_at is the day the money actually went back.
  refund_reason        VARCHAR(1000),
  for_return           BOOLEAN NOT NULL DEFAULT false,
  -- An entry made by mistake says what shows that no money moved (a refund); money returned by a method other than the one
  -- it came by says why (the owner's audited exception).
  void_evidence        VARCHAR(1000),
  refund_method_exception VARCHAR(500),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  CONSTRAINT uq_payments_client_request UNIQUE (client_request_id),
  CONSTRAINT ck_payments_refund_reason CHECK (kind <> 'REFUND' OR btrim(coalesce(refund_reason, '')) <> ''),
  CONSTRAINT ck_payments_for_return CHECK (NOT for_return OR kind = 'REFUND'),
  CONSTRAINT ck_payments_void_evidence CHECK (kind <> 'REFUND' OR status <> 'VOID' OR btrim(coalesce(void_evidence, '')) <> ''),
  CONSTRAINT ck_payments_method_exception CHECK (refund_method_exception IS NULL OR (kind = 'REFUND' AND btrim(refund_method_exception) <> '')),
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
-- A Zelle or Chase reference of money sent back is recorded once against one payment. One transfer may settle several payments
-- of the same sale (a split), so the reference may repeat across payments, never on another sale (pos01_guard_payment).
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_refund_reference ON payments(method, upper(regexp_replace(reference, '\s', '', 'g')), refunds_payment_id)
  WHERE kind = 'REFUND' AND status <> 'VOID' AND method <> 'CASH' AND reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_sale ON payments(sale_id);

-- ============================================================
-- POS-9. Returns, price allowances and forfeited deposits
-- ============================================================
-- A return records what came back from a COMPLETED sale and what is owed to the customer for it (goods, then the sales tax
-- on them). It moves no money: refunds are entered against it afterwards, one per transfer. Rows are never changed.
--   RETURN: pieces or quantities taken back.  ALLOWANCE: part of the price given back, goods kept.
--   CORRECTION: the whole sale reversed because it was entered wrongly; a new sale is then entered.
CREATE TABLE IF NOT EXISTS sale_returns (
  id                 SERIAL PRIMARY KEY,
  sale_id            INTEGER NOT NULL REFERENCES sales(id),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  kind               VARCHAR(10) NOT NULL CHECK (kind IN ('RETURN', 'ALLOWANCE', 'CORRECTION')),
  returned_on        DATE NOT NULL,
  reason             VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  goods_amount       NUMERIC(14,2) NOT NULL CHECK (goods_amount >= 0),
  tax_amount         NUMERIC(14,2) NOT NULL CHECK (tax_amount >= 0),
  refund_due         NUMERIC(14,2) NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  -- The transaction that wrote the return. Its lines are written in that transaction and never afterwards (see pos01_guard_return_line).
  created_txid       xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT uq_sale_returns_request UNIQUE (client_request_id),
  CONSTRAINT ck_sale_returns_due CHECK (refund_due = goods_amount + tax_amount),
  CONSTRAINT ck_sale_returns_not_nan CHECK ('NaN'::numeric NOT IN (goods_amount, tax_amount, refund_due))
);
CREATE INDEX IF NOT EXISTS idx_sale_returns_sale ON sale_returns(sale_id);

CREATE TABLE IF NOT EXISTS sale_return_lines (
  id            SERIAL PRIMARY KEY,
  return_id     INTEGER NOT NULL REFERENCES sale_returns(id),
  sale_line_id  INTEGER NOT NULL REFERENCES sale_lines(id),
  quantity      INTEGER NOT NULL CHECK (quantity >= 0), -- taken back; 0 for a price allowance
  goods_amount  NUMERIC(14,2) NOT NULL CHECK (goods_amount >= 0), -- the price given back, after the line's discount
  tax_amount    NUMERIC(14,2) NOT NULL CHECK (tax_amount >= 0),
  CONSTRAINT uq_sale_return_lines UNIQUE (return_id, sale_line_id),
  CONSTRAINT ck_sale_return_lines_something CHECK (quantity > 0 OR goods_amount > 0),
  CONSTRAINT ck_sale_return_lines_not_nan CHECK ('NaN'::numeric NOT IN (goods_amount, tax_amount))
);
CREATE INDEX IF NOT EXISTS idx_sale_return_lines_line ON sale_return_lines(sale_line_id);

-- Money from an unfinished sale that the owner has decided to keep. The sale is then cancelled with nothing owed back.
-- No tax is reversed or adjusted automatically: tax_review stays PENDING until the owner records what was decided.
CREATE TABLE IF NOT EXISTS deposit_forfeitures (
  id                 SERIAL PRIMARY KEY,
  sale_id            INTEGER NOT NULL REFERENCES sales(id),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  amount             NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  forfeited_on       DATE NOT NULL,
  reason             VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  terms              VARCHAR(14) CHECK (terms IN ('REFUNDABLE', 'NON_REFUNDABLE')), -- the terms on the sale when it was kept
  overrides_terms    BOOLEAN NOT NULL DEFAULT false,
  approved_by        VARCHAR(100) NOT NULL,
  approved_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  tax_review         VARCHAR(8) NOT NULL DEFAULT 'PENDING' CHECK (tax_review IN ('PENDING', 'REVIEWED')),
  tax_review_note    VARCHAR(1000),
  tax_adjustment     NUMERIC(14,2) CHECK (tax_adjustment >= 0), -- the owner's own figure after review; never calculated
  tax_reviewed_by    VARCHAR(100),
  tax_reviewed_at    TIMESTAMPTZ,
  CONSTRAINT uq_deposit_forfeitures_request UNIQUE (client_request_id),
  CONSTRAINT ck_deposit_forfeitures_review CHECK ((tax_review = 'REVIEWED') = (tax_reviewed_by IS NOT NULL AND tax_reviewed_at IS NOT NULL AND btrim(coalesce(tax_review_note, '')) <> '')),
  CONSTRAINT ck_deposit_forfeitures_not_nan CHECK ('NaN'::numeric NOT IN (amount, tax_adjustment))
);
CREATE INDEX IF NOT EXISTS idx_deposit_forfeitures_sale ON deposit_forfeitures(sale_id);

-- POS-9 final. A return or a kept deposit entered by mistake is not edited or deleted: a reversal is recorded beside it, with
-- the reason and what shows it was a mistake, and the original stays. A reversal moves no money. For a return it also says
-- which pieces went back to the sale (only those still exactly where the return left them) and which were not touched.
CREATE TABLE IF NOT EXISTS sale_return_reversals (
  id                 SERIAL PRIMARY KEY,
  return_id          INTEGER NOT NULL REFERENCES sale_returns(id),
  sale_id            INTEGER NOT NULL REFERENCES sales(id),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  reason             VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  evidence           VARCHAR(1000) NOT NULL CHECK (btrim(evidence) <> ''),
  units_restored     INTEGER[] NOT NULL DEFAULT '{}',
  units_not_restored INTEGER[] NOT NULL DEFAULT '{}',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  CONSTRAINT uq_sale_return_reversals_return UNIQUE (return_id),
  CONSTRAINT uq_sale_return_reversals_request UNIQUE (client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_sale_return_reversals_sale ON sale_return_reversals(sale_id);

CREATE TABLE IF NOT EXISTS deposit_forfeiture_reversals (
  id                     SERIAL PRIMARY KEY,
  forfeiture_id          INTEGER NOT NULL REFERENCES deposit_forfeitures(id),
  sale_id                INTEGER NOT NULL REFERENCES sales(id),
  client_request_id      VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash           VARCHAR(64) NOT NULL,
  reason                 VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  evidence               VARCHAR(1000) NOT NULL CHECK (btrim(evidence) <> ''),
  tax_review_at_reversal VARCHAR(8) NOT NULL CHECK (tax_review_at_reversal IN ('PENDING', 'REVIEWED')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by             VARCHAR(100) NOT NULL,
  CONSTRAINT uq_deposit_forfeiture_reversals_forfeiture UNIQUE (forfeiture_id),
  CONSTRAINT uq_deposit_forfeiture_reversals_request UNIQUE (client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_deposit_forfeiture_reversals_sale ON deposit_forfeiture_reversals(sale_id);

-- POS-9 final. A kept deposit whose tax the owner had already reviewed, and which was then reversed, needs the owner's review of
-- that tax again: the review is derived (reversal.tax_review_at_reversal = 'REVIEWED' and no row here) and recorded once. The
-- software works nothing out: it keeps what the owner decided.
CREATE TABLE IF NOT EXISTS deposit_reversal_tax_reviews (
  id              SERIAL PRIMARY KEY,
  reversal_id     INTEGER NOT NULL REFERENCES deposit_forfeiture_reversals(id),
  sale_id         INTEGER NOT NULL REFERENCES sales(id),
  note            VARCHAR(1000) NOT NULL CHECK (btrim(note) <> ''),
  tax_adjustment  NUMERIC(14,2) CHECK (tax_adjustment >= 0 AND tax_adjustment <> 'NaN'::numeric), -- the owner's own figure; never calculated
  reviewed_by     VARCHAR(100) NOT NULL,
  reviewed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_deposit_reversal_tax_reviews_reversal UNIQUE (reversal_id)
);

-- What still stands: everything except what a reversal has taken back. Money, quotas and quantities are read from these.
CREATE OR REPLACE VIEW sale_returns_live AS
  SELECT r.* FROM sale_returns r WHERE NOT EXISTS (SELECT 1 FROM sale_return_reversals v WHERE v.return_id = r.id);
CREATE OR REPLACE VIEW sale_return_lines_live AS
  SELECT l.* FROM sale_return_lines l WHERE NOT EXISTS (SELECT 1 FROM sale_return_reversals v WHERE v.return_id = l.return_id);
CREATE OR REPLACE VIEW deposit_forfeitures_live AS
  SELECT f.* FROM deposit_forfeitures f WHERE NOT EXISTS (SELECT 1 FROM deposit_forfeiture_reversals v WHERE v.forfeiture_id = f.id);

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
  -- POS-9. A refund receipt is for one refund entry. A corrected receipt is a new receipt that replaces one issued
  -- earlier; the earlier one is never changed.
  payment_id          INTEGER REFERENCES payments(id),
  corrects_receipt_id INTEGER REFERENCES receipts(id),
  correction_reason   VARCHAR(500),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by      VARCHAR(100) NOT NULL,
  CONSTRAINT uq_receipts_number UNIQUE (receipt_number),
  CONSTRAINT ck_receipts_pdf CHECK ((pdf IS NULL) = (sha256 IS NULL)),
  CONSTRAINT ck_receipts_payment CHECK ((kind = 'REFUND') = (payment_id IS NOT NULL)),
  CONSTRAINT ck_receipts_correction CHECK (corrects_receipt_id IS NULL OR btrim(coalesce(correction_reason, '')) <> '')
);
CREATE INDEX IF NOT EXISTS idx_receipts_sale ON receipts(sale_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipts_refund_entry ON receipts(payment_id) WHERE corrects_receipt_id IS NULL AND payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_receipts_corrected ON receipts(corrects_receipt_id) WHERE corrects_receipt_id IS NOT NULL;

-- ============================================================
-- POS-10. What inventory cost (internal valuation; never public, never a price)
-- ============================================================
-- One row per confirmation by the owner: the costs of a shipment, the cost of one piece, or of one made-to-order line. It
-- carries the request id (a repeated request finds what it did) and what was declared, including each exchange rate with
-- its date and source.
CREATE TABLE IF NOT EXISTS cost_batches (
  id                 SERIAL PRIMARY KEY,
  kind               VARCHAR(8) NOT NULL CHECK (kind IN ('SHIPMENT', 'PIECE', 'LINE')),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  shipment_id        INTEGER REFERENCES shipments(id),
  reason             VARCHAR(1000),
  declaration        JSONB NOT NULL,
  summary            JSONB NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  CONSTRAINT uq_cost_batches_request UNIQUE (client_request_id)
);
CREATE INDEX IF NOT EXISTS idx_cost_batches_shipment ON cost_batches(shipment_id);

-- The landed cost of one physical piece in US dollars, by version. A version is never changed: a later or corrected cost is a
-- new version, and sales that hold the piece are adjusted in finance_entries. An unknown cost has no amount (never zero);
-- known_amount is the part that is known.
CREATE TABLE IF NOT EXISTS unit_costs (
  id                     SERIAL PRIMARY KEY,
  batch_id               INTEGER NOT NULL REFERENCES cost_batches(id),
  physical_inventory_id  INTEGER NOT NULL REFERENCES physical_inventory(id) ON DELETE RESTRICT,
  version                INTEGER NOT NULL CHECK (version > 0),
  cost_status            VARCHAR(10) NOT NULL CHECK (cost_status IN ('COMPLETE', 'ESTIMATED', 'INCOMPLETE')),
  amount                 NUMERIC(14,2) CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
  known_amount           NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (known_amount >= 0 AND known_amount <> 'NaN'::numeric),
  source                 VARCHAR(8) NOT NULL CHECK (source IN ('SHIPMENT', 'MANUAL')),
  basis                  JSONB NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by             VARCHAR(100) NOT NULL,
  CONSTRAINT uq_unit_costs_version UNIQUE (physical_inventory_id, version),
  CONSTRAINT ck_unit_costs_amount CHECK ((cost_status = 'INCOMPLETE') = (amount IS NULL))
);

-- A damaged or retired piece the owner has written off. Its cost is then a loss, at the piece's current cost, and it is not
-- sold unless the write-off is first reversed. A write-off is reversed, never removed.
CREATE TABLE IF NOT EXISTS inventory_write_offs (
  id                     SERIAL PRIMARY KEY,
  physical_inventory_id  INTEGER NOT NULL REFERENCES physical_inventory(id) ON DELETE RESTRICT,
  client_request_id      VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash           VARCHAR(64) NOT NULL,
  written_off_on         DATE NOT NULL,
  reason                 VARCHAR(1000) NOT NULL CHECK (btrim(reason) <> ''),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by             VARCHAR(100) NOT NULL,
  reversed_at            TIMESTAMPTZ,
  reversed_by            VARCHAR(100),
  reversal_reason        VARCHAR(1000),
  -- MISTAKE: the write-off should not have been made, so it leaves its own period. RECOVERED: the loss stands in its
  -- period and the recovery counts on the day of the reversal.
  reversal_kind          VARCHAR(9) CHECK (reversal_kind IN ('MISTAKE', 'RECOVERED')),
  CONSTRAINT ck_inventory_write_offs_kind CHECK ((reversed_at IS NULL) = (reversal_kind IS NULL)),
  CONSTRAINT uq_inventory_write_offs_request UNIQUE (client_request_id),
  CONSTRAINT ck_inventory_write_offs_reversal CHECK ((reversed_at IS NULL) = (reversed_by IS NULL) AND (reversed_at IS NULL) = (reversal_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_write_offs_live ON inventory_write_offs(physical_inventory_id) WHERE reversed_at IS NULL;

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
  -- POS-12. What the owner says the return showed. The software files and pays nothing.
  basis                   VARCHAR(7) NOT NULL CHECK (basis IN ('ACCRUAL', 'CASH')),
  reported_amount         NUMERIC(14,2) NOT NULL CHECK (reported_amount >= 0), -- the amount due on the return
  vendor_compensation     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (vendor_compensation >= 0),
  penalty_interest        NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (penalty_interest >= 0),
  amendment_reason        VARCHAR(500),
  basis_change_reference  VARCHAR(100), -- the DOR permission to change basis (Rule 560-12-1-.06)
  note                    VARCHAR(500),
  figures_hash            VARCHAR(64) NOT NULL,
  client_request_id       VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash            VARCHAR(64) NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by              VARCHAR(100) NOT NULL,
  -- A record entered by mistake is withdrawn, once, with a reason. It stays and no longer counts.
  withdrawn_at            TIMESTAMPTZ,
  withdrawn_by            VARCHAR(100),
  withdrawal_reason       VARCHAR(500),
  -- Returns are monthly unless the state approved another frequency in writing: a longer period names that approval.
  frequency_reference     VARCHAR(100),
  CONSTRAINT ck_tax_filings_frequency CHECK (period_end < (period_start + interval '1 month')::date OR btrim(coalesce(frequency_reference, '')) <> ''),
  CONSTRAINT ck_tax_filings_withdrawn CHECK ((withdrawn_at IS NULL) = (withdrawn_by IS NULL) AND (withdrawn_at IS NULL) = (btrim(coalesce(withdrawal_reason, '')) = '')),
  CONSTRAINT uq_tax_filings_request UNIQUE (client_request_id),
  CONSTRAINT ck_tax_filings_period CHECK (period_end >= period_start AND extract(day FROM period_start) = 1 AND extract(day FROM period_end + 1) = 1),
  CONSTRAINT ck_tax_filings_filed CHECK (filed_on > period_end),
  CONSTRAINT ck_tax_filings_amended CHECK ((revision > 1) = (btrim(coalesce(amendment_reason, '')) <> '')),
  CONSTRAINT ck_tax_filings_not_nan CHECK ('NaN'::numeric NOT IN (reported_amount, vendor_compensation, penalty_interest))
);

CREATE TABLE IF NOT EXISTS finance_entries (
  id                   SERIAL PRIMARY KEY,
  kind                 VARCHAR(15) NOT NULL CHECK (kind IN ('EXPENSE', 'USE_TAX', 'TAX_ADJUSTMENT', 'COST_ADJUSTMENT')),
  entry_date           DATE NOT NULL,
  -- US dollars. NULL only for a rupee expense whose exchange rate is not yet known: unknown, never zero.
  amount               NUMERIC(14,2),
  currency             VARCHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  category             VARCHAR(60),
  -- POS-10. Only OPERATING expenses count against profit. The others are recorded for the books and for bank matching:
  -- goods and capitalised freight reach profit through inventory cost, and owner funding and supplier settlements are not costs.
  nature               VARCHAR(20) NOT NULL DEFAULT 'OPERATING' CHECK (nature IN ('OPERATING', 'INVENTORY_PURCHASE', 'CAPITALIZED_FREIGHT', 'SUPPLIER_SETTLEMENT', 'OWNER_FUNDING')),
  original_amount      NUMERIC(14,2),
  original_currency    VARCHAR(3) CHECK (original_currency IN ('INR', 'USD')),
  fx_rate              NUMERIC(14,6) CHECK (fx_rate > 0), -- INR for 1 USD, as paid
  fx_date              DATE,
  fx_source            VARCHAR(255),
  reference            VARCHAR(255),
  paid_from            VARCHAR(14) CHECK (paid_from IN ('BUSINESS', 'OWNER_PERSONAL')),
  duplicate_reason     VARCHAR(500), -- why an entry that looks like one already recorded is nevertheless real
  client_request_id    VARCHAR(64) CHECK (btrim(client_request_id) <> ''),
  request_hash         VARCHAR(64),
  -- A change of what a sold line cost (amount may be 0 when only the status changes).
  batch_id             INTEGER REFERENCES cost_batches(id),
  cost_status          VARCHAR(10) CHECK (cost_status IN ('COMPLETE', 'ESTIMATED', 'INCOMPLETE')),
  description          VARCHAR(500) NOT NULL CHECK (btrim(description) <> ''),
  vendor               VARCHAR(255),
  sale_line_id         INTEGER REFERENCES sale_lines(id),
  reverses_id          INTEGER REFERENCES finance_entries(id),
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  -- POS-12. A tax adjustment names what supports it, and the county it belongs to (none: tied to no county).
  evidence_reference   VARCHAR(100),
  tax_location_id      INTEGER REFERENCES tax_locations(id),
  county_code          VARCHAR(10),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  CONSTRAINT ck_finance_entries_evidence CHECK (kind <> 'TAX_ADJUSTMENT' OR reverses_id IS NOT NULL OR btrim(coalesce(evidence_reference, '')) <> ''),
  CONSTRAINT ck_finance_entries_county CHECK ((tax_location_id IS NULL) = (county_code IS NULL)),
  CONSTRAINT uq_finance_entries_reversal UNIQUE (reverses_id),
  CONSTRAINT ck_finance_entries_not_nan CHECK ('NaN'::numeric NOT IN (amount, original_amount)),
  CONSTRAINT ck_finance_entries_amount CHECK (amount IS NOT NULL OR (kind = 'EXPENSE' AND original_currency = 'INR' AND fx_rate IS NULL)),
  CONSTRAINT ck_finance_entries_zero CHECK (amount <> 0 OR kind = 'COST_ADJUSTMENT'),
  CONSTRAINT ck_finance_entries_cost CHECK (kind <> 'COST_ADJUSTMENT' OR (sale_line_id IS NOT NULL AND cost_status IS NOT NULL)),
  CONSTRAINT ck_finance_entries_original CHECK ((original_amount IS NULL) = (original_currency IS NULL)),
  -- A rate comes with the day it applied and where it was taken from; dollars need none.
  CONSTRAINT ck_finance_entries_fx CHECK ((fx_rate IS NULL) = (fx_date IS NULL) AND (fx_rate IS NULL) = (fx_source IS NULL) AND (fx_rate IS NULL OR original_currency = 'INR')),
  CONSTRAINT ck_finance_entries_dollars CHECK (original_currency IS DISTINCT FROM 'USD' OR amount = original_amount),
  CONSTRAINT ck_finance_entries_sign CHECK (reverses_id IS NOT NULL OR kind NOT IN ('EXPENSE', 'USE_TAX') OR ((amount IS NULL OR amount > 0) AND (original_amount IS NULL OR original_amount > 0)))
);
CREATE INDEX IF NOT EXISTS idx_finance_entries_date ON finance_entries(entry_date);
CREATE UNIQUE INDEX IF NOT EXISTS uq_finance_entries_request ON finance_entries(client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_finance_entries_line ON finance_entries(sale_line_id) WHERE sale_line_id IS NOT NULL;

-- ============================================================
-- POS-12. Money paid to the state for a filed period, and purchases the owner reviewed for use tax
-- ============================================================
-- Neither moves money. A tax payment is not an expense. A wrong entry is reversed with a reason, never edited or removed.
CREATE TABLE IF NOT EXISTS tax_payments (
  id                 SERIAL PRIMARY KEY,
  period_start       DATE NOT NULL,
  period_end         DATE NOT NULL,
  paid_on            DATE NOT NULL,
  amount             NUMERIC(14,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  reference          VARCHAR(100) NOT NULL CHECK (btrim(reference) <> ''),
  note               VARCHAR(500),
  -- POS-13. The whole payment to the state, of which this row is the part for one period. Rows with one confirmation are
  -- one payment: same date, same total, and their parts never add up to more than it.
  total_paid         NUMERIC(14,2) NOT NULL CHECK (total_paid > 0 AND total_paid <> 'NaN'),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  reversed_at        TIMESTAMPTZ,
  reversed_by        VARCHAR(100),
  reversal_reason    VARCHAR(500),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  CONSTRAINT uq_tax_payments_request UNIQUE (client_request_id),
  CONSTRAINT ck_tax_payments_part CHECK (amount <= total_paid),
  CONSTRAINT ck_tax_payments_reversed CHECK ((reversed_at IS NULL) = (reversed_by IS NULL) AND (reversed_at IS NULL) = (btrim(coalesce(reversal_reason, '')) = ''))
);
-- One payment takes one part for a period, however its confirmation is punctuated (pos01_guard_tax_payment holds the rest).
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_payments_reference ON tax_payments(period_start, period_end, upper(regexp_replace(reference, '[^[:alnum:]]', '', 'g'))) WHERE reversed_at IS NULL;

-- POS-13. The owner's confirmation that a statement line set aside as a tax payment is a recorded payment (by its
-- confirmation, date and total). Amounts and dates only suggest it. It creates no money record.
CREATE TABLE IF NOT EXISTS tax_bank_confirmations (
  id                   SERIAL PRIMARY KEY,
  bank_transaction_id  INTEGER NOT NULL REFERENCES bank_transactions(id),
  reference_key        VARCHAR(100) NOT NULL CHECK (btrim(reference_key) <> ''),
  paid_on              DATE NOT NULL,
  total_paid           NUMERIC(14,2) NOT NULL CHECK (total_paid > 0 AND total_paid <> 'NaN'),
  client_request_id    VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash         VARCHAR(64) NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  reversed_at          TIMESTAMPTZ,
  reversed_by          VARCHAR(100),
  reversal_reason      VARCHAR(500),
  CONSTRAINT uq_tax_bank_confirmations_request UNIQUE (client_request_id),
  CONSTRAINT ck_tax_bank_confirmations_reversed CHECK ((reversed_at IS NULL) = (reversed_by IS NULL) AND (reversed_at IS NULL) = (btrim(coalesce(reversal_reason, '')) = ''))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_bank_confirmations_line ON tax_bank_confirmations(bank_transaction_id) WHERE reversed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_bank_confirmations_payment ON tax_bank_confirmations(reference_key) WHERE reversed_at IS NULL;

CREATE TABLE IF NOT EXISTS use_tax_items (
  id                   SERIAL PRIMARY KEY,
  client_request_id    VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash         VARCHAR(64) NOT NULL,
  source               VARCHAR(20) NOT NULL CHECK (source IN ('OUT_OF_STATE', 'GEORGIA_LOWER_RATE', 'INVENTORY_WITHDRAWN')),
  determination        VARCHAR(12) NOT NULL CHECK (determination IN ('TAXABLE', 'NOT_TAXABLE', 'UNDECIDED')),
  determination_note   VARCHAR(500) NOT NULL CHECK (length(btrim(determination_note)) >= 10),
  purchase_date        DATE NOT NULL,
  use_date             DATE NOT NULL, -- first used in Georgia: the date the tax belongs to
  vendor               VARCHAR(255) NOT NULL CHECK (btrim(vendor) <> ''),
  invoice_reference    VARCHAR(100) CHECK (btrim(invoice_reference) <> ''),
  description          VARCHAR(500) NOT NULL CHECK (btrim(description) <> ''),
  duplicate_reason     VARCHAR(500),
  -- The expense that recorded the purchase, when there is one: the cost stays there and is not entered again here.
  finance_entry_id     INTEGER REFERENCES finance_entries(id),
  purchase_amount      NUMERIC(14,2) NOT NULL CHECK (purchase_amount > 0),
  taxable_amount       NUMERIC(14,2) NOT NULL CHECK (taxable_amount >= 0),
  tax_location_id      INTEGER REFERENCES tax_locations(id),
  county_code          VARCHAR(10),
  state_rate           NUMERIC(7,6),
  local_rate           NUMERIC(7,6),
  tax_rate_id          INTEGER REFERENCES tax_rates(id),
  paid_in              VARCHAR(12) NOT NULL DEFAULT 'NONE' CHECK (paid_in IN ('NONE', 'GEORGIA', 'OTHER_STATE', 'FOREIGN')),
  paid_state_tax       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (paid_state_tax >= 0),
  paid_local_tax       NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (paid_local_tax >= 0),
  reciprocity_evidence VARCHAR(500), -- why the other state's tax is credited (Rule 560-12-1-.32)
  state_tax            NUMERIC(14,2), -- due after credit; only for a taxable purchase
  local_tax            NUMERIC(14,2),
  reversed_at          TIMESTAMPTZ,
  reversed_by          VARCHAR(100),
  reversal_reason      VARCHAR(500),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by           VARCHAR(100) NOT NULL,
  CONSTRAINT uq_use_tax_request UNIQUE (client_request_id),
  CONSTRAINT ck_use_tax_not_nan CHECK ('NaN'::numeric NOT IN (purchase_amount, taxable_amount, paid_state_tax, paid_local_tax)),
  CONSTRAINT ck_use_tax_dates CHECK (use_date >= purchase_date),
  CONSTRAINT ck_use_tax_paid CHECK (paid_in <> 'NONE' OR (paid_state_tax = 0 AND paid_local_tax = 0)),
  CONSTRAINT ck_use_tax_taxable CHECK (determination <> 'TAXABLE' OR (taxable_amount > 0 AND tax_location_id IS NOT NULL AND tax_rate_id IS NOT NULL
    AND county_code IS NOT NULL AND state_rate IS NOT NULL AND local_rate IS NOT NULL AND state_tax IS NOT NULL AND local_tax IS NOT NULL)),
  CONSTRAINT ck_use_tax_untaxed CHECK (determination = 'TAXABLE' OR (state_tax IS NULL AND local_tax IS NULL)),
  -- State tax paid to Georgia, or to a state the owner shows gives like credit, is taken off the state part only. Local
  -- tax is credited only when it was paid to Georgia. Tax paid abroad is not credited.
  CONSTRAINT ck_use_tax_sums CHECK (determination <> 'TAXABLE' OR (
    state_tax = greatest(round(taxable_amount * state_rate, 2) - CASE WHEN paid_in = 'GEORGIA' OR (paid_in = 'OTHER_STATE' AND btrim(coalesce(reciprocity_evidence, '')) <> '') THEN paid_state_tax ELSE 0 END, 0)
    AND local_tax = greatest(round(taxable_amount * local_rate, 2) - CASE WHEN paid_in = 'GEORGIA' THEN paid_local_tax ELSE 0 END, 0))),
  CONSTRAINT ck_use_tax_reversed CHECK ((reversed_at IS NULL) = (reversed_by IS NULL) AND (reversed_at IS NULL) = (btrim(coalesce(reversal_reason, '')) = ''))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_use_tax_expense ON use_tax_items(finance_entry_id) WHERE reversed_at IS NULL AND finance_entry_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_use_tax_invoice ON use_tax_items(lower(btrim(vendor)), upper(regexp_replace(invoice_reference, '\s', '', 'g'))) WHERE reversed_at IS NULL AND invoice_reference IS NOT NULL;

-- ============================================================
-- POS-11. Reconciliation: which statement lines stand for which recorded money
-- ============================================================
-- A match moves no money and creates no sale, payment, refund, expense or cost. It is never edited: a wrong one is reversed
-- with a reason and made again.
--   RECORDS: lines to payments, refunds and expenses.  SETTLEMENT: a bank deposit to card processing lines, net.
--   OFFSET: lines that cancel each other.              NO_RECORD: money that is no sale or expense (a transfer, owner money).
CREATE TABLE IF NOT EXISTS bank_matches (
  id                 SERIAL PRIMARY KEY,
  kind               VARCHAR(10) NOT NULL CHECK (kind IN ('RECORDS', 'SETTLEMENT', 'OFFSET', 'NO_RECORD')),
  classification     VARCHAR(20) CHECK (classification IN ('INTERNAL_TRANSFER', 'OWNER_FUNDING', 'OWNER_WITHDRAWAL', 'CASH_NOT_FROM_SALES', 'NOT_BUSINESS', 'TAX_PAYMENT', 'OTHER')),
  note               VARCHAR(500),
  client_request_id  VARCHAR(64) NOT NULL CHECK (btrim(client_request_id) <> ''),
  request_hash       VARCHAR(64) NOT NULL,
  created_txid       BIGINT NOT NULL DEFAULT txid_current(), -- its items are written in the same transaction, then sealed
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by         VARCHAR(100) NOT NULL,
  reversed_at        TIMESTAMPTZ,
  reversed_by        VARCHAR(100),
  reversal_reason    VARCHAR(1000),
  CONSTRAINT uq_bank_matches_request UNIQUE (client_request_id),
  CONSTRAINT ck_bank_matches_class CHECK ((kind = 'NO_RECORD') = (classification IS NOT NULL)),
  CONSTRAINT ck_bank_matches_note CHECK (kind <> 'NO_RECORD' OR btrim(coalesce(note, '')) <> ''),
  CONSTRAINT ck_bank_matches_reversal CHECK ((reversed_at IS NULL) = (reversed_by IS NULL) AND (reversed_at IS NULL) = (btrim(coalesce(reversal_reason, '')) = ''))
);

-- Signed like the thing it takes from: money in is positive. face says which figure of a line is used: its amount (GROSS) or,
-- for a card processing line settled by a deposit, its net. fee is the processing fee this item stands for: on a card
-- processing line, the part of its fee this match takes; on a payment, the part that falls to it.
CREATE TABLE IF NOT EXISTS bank_match_items (
  id                   SERIAL PRIMARY KEY,
  match_id             INTEGER NOT NULL REFERENCES bank_matches(id),
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  face                 VARCHAR(5) CHECK (face IN ('GROSS', 'NET')),
  payment_id           INTEGER REFERENCES payments(id),
  finance_entry_id     INTEGER REFERENCES finance_entries(id),
  amount               NUMERIC(14,2) NOT NULL CHECK (amount <> 0),
  fee                  NUMERIC(14,2),
  CONSTRAINT ck_bank_match_items_one CHECK (num_nonnulls(bank_transaction_id, payment_id, finance_entry_id) = 1),
  CONSTRAINT ck_bank_match_items_face CHECK ((bank_transaction_id IS NULL) = (face IS NULL)),
  CONSTRAINT ck_bank_match_items_fee CHECK (fee IS NULL OR payment_id IS NOT NULL OR face = 'GROSS'),
  CONSTRAINT ck_bank_match_items_not_nan CHECK ('NaN'::numeric NOT IN (amount, fee))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_match_items_line ON bank_match_items(match_id, bank_transaction_id, face) WHERE bank_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_match_items_payment ON bank_match_items(match_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_match_items_entry ON bank_match_items(match_id, finance_entry_id) WHERE finance_entry_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_match_items_line ON bank_match_items(bank_transaction_id) WHERE bank_transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_match_items_payment ON bank_match_items(payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_match_items_entry ON bank_match_items(finance_entry_id) WHERE finance_entry_id IS NOT NULL;

-- The estimated fee replaced by the statement's, and what it replaced. payment_date is the period the fee belongs to;
-- created_at is when it changed, for periods already closed.
CREATE TABLE IF NOT EXISTS bank_fee_adjustments (
  id            SERIAL PRIMARY KEY,
  payment_id    INTEGER NOT NULL REFERENCES payments(id),
  match_id      INTEGER NOT NULL REFERENCES bank_matches(id),
  fee_before    NUMERIC(14,2), -- the actual fee recorded before, if any
  estimate      NUMERIC(14,2), -- the estimate that was counted before
  fee_after     NUMERIC(14,2) NOT NULL,
  payment_date  DATE NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by    VARCHAR(100) NOT NULL,
  reversed_at   TIMESTAMPTZ,
  reversed_by   VARCHAR(100),
  CONSTRAINT ck_bank_fee_adjustments_reversal CHECK ((reversed_at IS NULL) = (reversed_by IS NULL)),
  CONSTRAINT ck_bank_fee_adjustments_not_nan CHECK ('NaN'::numeric NOT IN (fee_before, estimate, fee_after))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_fee_adjustments_live ON bank_fee_adjustments(payment_id) WHERE reversed_at IS NULL;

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
CREATE OR REPLACE TRIGGER trg_pos01_keep_bank_imports BEFORE UPDATE OR DELETE OR TRUNCATE ON bank_imports FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_bank_matches BEFORE DELETE OR TRUNCATE ON bank_matches FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_bank_match_items BEFORE UPDATE OR DELETE OR TRUNCATE ON bank_match_items FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_bank_fee_adjustments BEFORE DELETE OR TRUNCATE ON bank_fee_adjustments FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payments BEFORE DELETE OR TRUNCATE ON payments FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_receipt_counters BEFORE DELETE OR TRUNCATE ON receipt_counters FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_receipts BEFORE DELETE OR TRUNCATE ON receipts FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_filings BEFORE DELETE OR TRUNCATE ON tax_filings FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_finance_entries BEFORE DELETE OR TRUNCATE ON finance_entries FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_payments BEFORE DELETE OR TRUNCATE ON tax_payments FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_use_tax_items BEFORE DELETE OR TRUNCATE ON use_tax_items FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_tax_bank_confirmations BEFORE DELETE OR TRUNCATE ON tax_bank_confirmations FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();

-- A withdrawn filing does not count: its number and its period are free again.
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_filings_period ON tax_filings(period_start, period_end, revision) WHERE withdrawn_at IS NULL;

-- POS-12. Filings are numbered in order and periods never overlap. An amendment keeps the basis of its period; the basis of
-- a new period follows the period filed before it (else after it) unless DOR permission is given. The only change a filing
-- allows is its withdrawal, once, latest revision first, and never while payments would be left without a filing.
CREATE OR REPLACE FUNCTION pos01_guard_tax_filing() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  near_basis text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('pos12-tax-filing'));
  IF TG_OP = 'UPDATE' THEN
    IF OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL OR to_jsonb(NEW) - '{withdrawn_at,withdrawn_by,withdrawal_reason}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{withdrawn_at,withdrawn_by,withdrawal_reason}'::text[] THEN
      RAISE EXCEPTION 'POS01: tax_filings holds permanent records: a filing cannot be changed; amend it, or withdraw a record made by mistake' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM tax_filings WHERE period_start = OLD.period_start AND period_end = OLD.period_end AND revision > OLD.revision AND withdrawn_at IS NULL) THEN
      RAISE EXCEPTION 'POS01: withdraw the later amendment first' USING ERRCODE = '23514';
    END IF;
    IF OLD.revision = 1 AND EXISTS (SELECT 1 FROM tax_payments WHERE period_start = OLD.period_start AND period_end = OLD.period_end AND reversed_at IS NULL) THEN
      RAISE EXCEPTION 'POS01: reverse the tax payments of this period before its filing is withdrawn' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.withdrawn_at IS NOT NULL THEN
    RAISE EXCEPTION 'POS01: a filing is not recorded as already withdrawn' USING ERRCODE = '23514';
  END IF;
  IF NEW.revision <> 1 + coalesce((SELECT max(revision) FROM tax_filings WHERE period_start = NEW.period_start AND period_end = NEW.period_end AND withdrawn_at IS NULL), 0) THEN
    RAISE EXCEPTION 'POS01: the filings of a period are numbered in order' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM tax_filings WHERE withdrawn_at IS NULL AND (period_start, period_end) IS DISTINCT FROM (NEW.period_start, NEW.period_end)
              AND period_start <= NEW.period_end AND period_end >= NEW.period_start) THEN
    RAISE EXCEPTION 'POS01: this period overlaps one already filed' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM tax_filings WHERE withdrawn_at IS NULL AND (period_start, period_end) IS DISTINCT FROM (NEW.period_start, NEW.period_end)
              AND upper(regexp_replace(confirmation_reference, '[^[:alnum:]]', '', 'g')) = upper(regexp_replace(NEW.confirmation_reference, '[^[:alnum:]]', '', 'g'))) THEN
    RAISE EXCEPTION 'POS01: that confirmation is already recorded for another period' USING ERRCODE = '23514';
  END IF;
  IF NEW.revision > 1 THEN
    IF NEW.basis <> (SELECT basis FROM tax_filings WHERE period_start = NEW.period_start AND period_end = NEW.period_end AND withdrawn_at IS NULL ORDER BY revision DESC LIMIT 1) THEN
      RAISE EXCEPTION 'POS01: an amendment keeps the reporting basis of its period' USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT basis INTO near_basis FROM tax_filings WHERE withdrawn_at IS NULL AND revision = 1 AND period_start < NEW.period_start ORDER BY period_start DESC LIMIT 1;
    IF near_basis IS NULL THEN
      SELECT basis INTO near_basis FROM tax_filings WHERE withdrawn_at IS NULL AND revision = 1 AND period_start > NEW.period_start ORDER BY period_start LIMIT 1;
    END IF;
    IF near_basis IS NOT NULL AND near_basis <> NEW.basis AND btrim(coalesce(NEW.basis_change_reference, '')) = '' THEN
      RAISE EXCEPTION 'POS01: the reporting basis changes only with permission from the Department of Revenue' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.filed_on > (now() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'POS01: a filing cannot be dated in the future' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_tax_filing BEFORE INSERT OR UPDATE ON tax_filings FOR EACH ROW EXECUTE FUNCTION pos01_guard_tax_filing();

-- A payment belongs to a filed period. The only later change is its reversal, once.
CREATE OR REPLACE FUNCTION pos01_guard_tax_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reversed_at IS NOT NULL OR to_jsonb(NEW) - '{reversed_at,reversed_by,reversal_reason}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by,reversal_reason}'::text[] THEN
      RAISE EXCEPTION 'POS01: a tax payment cannot be changed; reverse it and record it again' USING ERRCODE = '23514';
    END IF;
    -- With its last part reversed there is no payment left for a statement line to stand for.
    IF NEW.reversed_at IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(hashtext('pos12-tax-filing'));
      IF NOT EXISTS (SELECT 1 FROM tax_payments WHERE reversed_at IS NULL AND id <> OLD.id AND upper(regexp_replace(reference, '[^[:alnum:]]', '', 'g')) = upper(regexp_replace(OLD.reference, '[^[:alnum:]]', '', 'g'))) THEN
        UPDATE tax_bank_confirmations SET reversed_at = now(), reversed_by = NEW.reversed_by, reversal_reason = 'Its payment record was reversed'
         WHERE reversed_at IS NULL AND reference_key = upper(regexp_replace(OLD.reference, '[^[:alnum:]]', '', 'g'));
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- The same lock as a filing and its withdrawal take, so that neither slips past the other.
  PERFORM pg_advisory_xact_lock(hashtext('pos12-tax-filing'));
  IF NOT EXISTS (SELECT 1 FROM tax_filings WHERE period_start = NEW.period_start AND period_end = NEW.period_end AND withdrawn_at IS NULL) THEN
    RAISE EXCEPTION 'POS01: record the filing of this period before the payment of it' USING ERRCODE = '23514';
  END IF;
  IF NEW.paid_on > (now() AT TIME ZONE 'America/New_York')::date THEN
    RAISE EXCEPTION 'POS01: a payment cannot be dated in the future' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM tax_payments WHERE reversed_at IS NULL AND upper(regexp_replace(reference, '[^[:alnum:]]', '', 'g')) = upper(regexp_replace(NEW.reference, '[^[:alnum:]]', '', 'g'))
              AND (total_paid, paid_on) IS DISTINCT FROM (NEW.total_paid, NEW.paid_on)) THEN
    RAISE EXCEPTION 'POS01: that confirmation belongs to a payment of another total or date' USING ERRCODE = '23514';
  END IF;
  IF NEW.amount + coalesce((SELECT sum(amount) FROM tax_payments WHERE reversed_at IS NULL AND upper(regexp_replace(reference, '[^[:alnum:]]', '', 'g')) = upper(regexp_replace(NEW.reference, '[^[:alnum:]]', '', 'g'))), 0) > NEW.total_paid THEN
    RAISE EXCEPTION 'POS01: the periods of one payment cannot take more than was paid' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_tax_payment BEFORE INSERT OR UPDATE ON tax_payments FOR EACH ROW EXECUTE FUNCTION pos01_guard_tax_payment();

-- A confirmation stands for a recorded payment and a statement line set aside as tax paid, of the same amount. The only
-- later change is taking it back, once.
CREATE OR REPLACE FUNCTION pos01_guard_tax_confirmation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  set_aside numeric;
  line_date date;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reversed_at IS NOT NULL OR to_jsonb(NEW) - '{reversed_at,reversed_by,reversal_reason}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by,reversal_reason}'::text[] THEN
      RAISE EXCEPTION 'POS01: a bank confirmation cannot be changed; take it back and confirm again' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('pos12-tax-filing'));
  IF NEW.reversed_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM tax_payments WHERE reversed_at IS NULL AND upper(regexp_replace(reference, '[^[:alnum:]]', '', 'g')) = NEW.reference_key
                                                  AND paid_on = NEW.paid_on AND total_paid = NEW.total_paid) THEN
    RAISE EXCEPTION 'POS01: no recorded tax payment to confirm' USING ERRCODE = '23514';
  END IF;
  -- The line is held so that it cannot be unmatched while it is being confirmed.
  PERFORM 1 FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id
    WHERE i.bank_transaction_id = NEW.bank_transaction_id AND m.kind = 'NO_RECORD' AND m.classification = 'TAX_PAYMENT' AND m.reversed_at IS NULL FOR SHARE OF m;
  SELECT -sum(i.amount), min(b.txn_date) INTO set_aside, line_date
    FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id JOIN bank_transactions b ON b.id = i.bank_transaction_id
   WHERE i.bank_transaction_id = NEW.bank_transaction_id AND m.kind = 'NO_RECORD' AND m.classification = 'TAX_PAYMENT' AND m.reversed_at IS NULL;
  IF set_aside IS DISTINCT FROM NEW.total_paid OR abs(line_date - NEW.paid_on) > 31 THEN
    RAISE EXCEPTION 'POS01: that statement line is not set aside as a tax payment of this amount near this date' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_tax_confirmation BEFORE INSERT OR UPDATE ON tax_bank_confirmations FOR EACH ROW EXECUTE FUNCTION pos01_guard_tax_confirmation();

-- A use-tax item keeps the rate in force at its location on the date of use, and is never rewritten.
CREATE OR REPLACE FUNCTION pos01_guard_use_tax() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reversed_at IS NOT NULL OR to_jsonb(NEW) - '{reversed_at,reversed_by,reversal_reason}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by,reversal_reason}'::text[] THEN
      RAISE EXCEPTION 'POS01: a use tax entry cannot be changed; reverse it and record it again' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.determination = 'TAXABLE' AND NOT EXISTS (
       SELECT 1 FROM tax_rates r JOIN tax_locations t ON t.id = r.tax_location_id
        WHERE r.id = NEW.tax_rate_id AND r.tax_location_id = NEW.tax_location_id AND t.state = 'GA' AND t.county_code = NEW.county_code
          AND r.state_rate = NEW.state_rate AND r.local_rate = NEW.local_rate
          AND r.effective_from <= NEW.use_date AND (r.effective_to IS NULL OR r.effective_to >= NEW.use_date)) THEN
    RAISE EXCEPTION 'POS01: use tax takes the Georgia rate in force where and when the item was first used' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_use_tax BEFORE INSERT OR UPDATE ON use_tax_items FOR EACH ROW EXECUTE FUNCTION pos01_guard_use_tax();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sales_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON sales_audit FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payment_fee_rates BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_fee_rates FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_payment_approvals BEFORE DELETE OR TRUNCATE ON payment_approvals FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_pos_activation BEFORE UPDATE OR DELETE OR TRUNCATE ON pos_activation FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sale_returns BEFORE UPDATE OR DELETE OR TRUNCATE ON sale_returns FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sale_return_lines BEFORE UPDATE OR DELETE OR TRUNCATE ON sale_return_lines FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_deposit_forfeitures BEFORE DELETE OR TRUNCATE ON deposit_forfeitures FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_sale_return_reversals BEFORE UPDATE OR DELETE OR TRUNCATE ON sale_return_reversals FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_deposit_forfeiture_reversals BEFORE UPDATE OR DELETE OR TRUNCATE ON deposit_forfeiture_reversals FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_deposit_reversal_tax_reviews BEFORE UPDATE OR DELETE OR TRUNCATE ON deposit_reversal_tax_reviews FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();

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
  forfeited numeric; -- deposit the owner has kept
  nonreturn numeric; -- refunds of payments, not voided, that are not for goods taken back
  ignored  text[];
  has_money boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('DRAFT', 'OPEN') THEN
      RAISE EXCEPTION 'POS01: a sale starts as a draft or open' USING ERRCODE = '23514';
    END IF;
    IF NEW.reopened_at IS NOT NULL OR NEW.recovery_confirmed_by IS NOT NULL OR NEW.recovery_note IS NOT NULL THEN
      RAISE EXCEPTION 'POS01: a new sale has no reopening or recovery' USING ERRCODE = '23514';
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
  IF NEW.status <> OLD.status AND (OLD.status || '>' || NEW.status) NOT IN ('DRAFT>OPEN', 'DRAFT>CANCELLED', 'OPEN>CANCELLED', 'OPEN>COMPLETED', 'COMPLETED>REFUNDED', 'COMPLETED>OPEN', 'REFUNDED>COMPLETED') THEN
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

  -- POS-9 final. The reopening mark is set only by reopening; a reopened sale keeps the date and the tax figures of the
  -- original sale, so that correcting a payment never moves revenue or tax to another period.
  IF NEW.reopened_at IS DISTINCT FROM OLD.reopened_at
     AND NOT (OLD.status = 'COMPLETED' AND NEW.status = 'OPEN' AND NEW.reopened_at IS NOT NULL) THEN
    RAISE EXCEPTION 'POS01: the record that a sale was reopened is not changed' USING ERRCODE = '23514';
  END IF;
  IF OLD.reopened_at IS NOT NULL
     AND ROW(NEW.sale_date, NEW.tax_location_id, NEW.tax_rate_id, NEW.tax_date, NEW.state_rate, NEW.local_rate, NEW.county_code, NEW.tax_exempt,
             NEW.subtotal, NEW.discount_total, NEW.taxable_total, NEW.state_tax_total, NEW.local_tax_total, NEW.tax_total, NEW.total, NEW.channel)
         IS DISTINCT FROM
         ROW(OLD.sale_date, OLD.tax_location_id, OLD.tax_rate_id, OLD.tax_date, OLD.state_rate, OLD.local_rate, OLD.county_code, OLD.tax_exempt,
             OLD.subtotal, OLD.discount_total, OLD.taxable_total, OLD.state_tax_total, OLD.local_tax_total, OLD.tax_total, OLD.total, OLD.channel) THEN
    RAISE EXCEPTION 'POS01: a reopened sale keeps its original date and figures' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.recovery_confirmed_by, NEW.recovery_note) IS DISTINCT FROM ROW(OLD.recovery_confirmed_by, OLD.recovery_note)
     AND NOT (OLD.status = 'OPEN' AND NEW.status = 'CANCELLED' AND OLD.reopened_at IS NOT NULL) THEN
    RAISE EXCEPTION 'POS01: recovery is recorded when a reopened sale is cancelled' USING ERRCODE = '23514';
  END IF;

  -- Closed sales: only the customer's contact details and the move between statuses may change (a completed sale reopened
  -- because a payment on it was voided also drops its completion).
  ignored := '{status,customer_email,customer_phone,version}';
  IF OLD.status = 'COMPLETED' AND NEW.status = 'OPEN' THEN
    ignored := ignored || '{reopened_at,completed_at,completed_by}'::text[];
  END IF;
  IF OLD.status IN ('COMPLETED', 'REFUNDED', 'CANCELLED')
     AND to_jsonb(NEW) - ignored IS DISTINCT FROM to_jsonb(OLD) - ignored THEN
    RAISE EXCEPTION 'POS01: a closed sale cannot be changed' USING ERRCODE = '23514';
  END IF;

  -- POS-9. What the customer was told about money paid in advance is not changed silently: once recorded, or once money has
  -- been taken, a change carries the customer's documented agreement (the day, and a new note), and is never removed.
  IF OLD.status IN ('DRAFT', 'OPEN') AND NEW.deposit_terms IS DISTINCT FROM OLD.deposit_terms THEN
    IF NEW.deposit_terms IS NULL THEN
      RAISE EXCEPTION 'POS01: recorded deposit terms are not removed' USING ERRCODE = '23514';
    END IF;
    SELECT EXISTS (SELECT 1 FROM payments WHERE sale_id = OLD.id AND kind IN ('PAYMENT', 'OVERPAYMENT') AND status <> 'VOID') INTO has_money;
    IF (OLD.deposit_terms IS NOT NULL OR has_money)
       AND (NEW.deposit_terms_agreed_on IS NULL OR btrim(coalesce(NEW.deposit_terms_note, '')) = ''
            OR NEW.deposit_terms_note IS NOT DISTINCT FROM OLD.deposit_terms_note) THEN
      RAISE EXCEPTION 'POS01: deposit terms that were recorded, or are recorded after money was taken, change only with the customer''s documented agreement' USING ERRCODE = '23514';
    END IF;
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
  SELECT coalesce(sum(amount), 0) INTO forfeited FROM deposit_forfeitures_live WHERE sale_id = OLD.id;
  SELECT coalesce(sum(p.amount), 0) INTO nonreturn
    FROM payments p JOIN payments o ON o.id = p.refunds_payment_id
   WHERE p.sale_id = OLD.id AND p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT' AND NOT p.for_return;

  IF OLD.status IN ('DRAFT', 'OPEN') AND NEW.total <> OLD.total AND paid - returned > NEW.total THEN
    RAISE EXCEPTION 'POS01: the total cannot be less than the money already received' USING ERRCODE = '23514';
  END IF;
  IF OLD.status IN ('DRAFT', 'OPEN') AND NEW.total <> OLD.total AND extra <> 0 THEN
    RAISE EXCEPTION 'POS01: the total cannot change while money beyond it is held' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'CANCELLED' AND OLD.status <> 'CANCELLED' THEN
    IF paid - returned - forfeited <> 0 OR extra <> 0 THEN
      RAISE EXCEPTION 'POS01: refund, void or forfeit the payments before cancelling' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM sale_lines WHERE sale_id = OLD.id AND active) THEN
      RAISE EXCEPTION 'POS01: release the lines before cancelling' USING ERRCODE = '23514';
    END IF;
    IF OLD.reopened_at IS NOT NULL AND EXISTS (SELECT 1 FROM sale_lines WHERE sale_id = OLD.id AND physical_inventory_id IS NOT NULL)
       AND (btrim(coalesce(NEW.recovery_confirmed_by, '')) = '' OR btrim(coalesce(NEW.recovery_note, '')) = '') THEN
      RAISE EXCEPTION 'POS01: a reopened sale is cancelled only once its pieces are confirmed to be back' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.status = 'COMPLETED' AND OLD.status = 'OPEN' THEN
    IF forfeited > 0 THEN
      RAISE EXCEPTION 'POS01: a deposit on this sale was forfeited, so it can only be cancelled' USING ERRCODE = '23514';
    END IF;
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

  -- POS-9 final. A refund entered by mistake was voided: the sale is no longer fully refunded, so it is completed again, with
  -- the refund still owed. It cannot go back while it is in fact still fully refunded.
  -- (A sale that took no money, and whose only return was reversed, has its pieces back on it: it is completed again too.)
  IF OLD.status = 'REFUNDED' AND NEW.status = 'COMPLETED' AND paid - returned <= 0 AND taxback = NEW.tax_total
     AND NOT EXISTS (SELECT 1 FROM sale_lines WHERE sale_id = OLD.id AND active) THEN
    RAISE EXCEPTION 'POS01: the sale is still fully refunded; a refund entered by mistake is voided first' USING ERRCODE = '23514';
  END IF;

  -- POS-9 final. A payment entered by mistake on a completed sale was voided: the sale is not paid, so it is no longer completed.
  -- It is held again with its pieces. Returns, money returned for them and a website request that the sale ended come first.
  IF OLD.status = 'COMPLETED' AND NEW.status = 'OPEN' THEN
    IF OLD.order_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'POS01: a sale that ended a website request is not reopened' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM sale_returns_live WHERE sale_id = OLD.id)
       OR EXISTS (SELECT 1 FROM payments WHERE sale_id = OLD.id AND for_return AND status <> 'VOID') THEN
      RAISE EXCEPTION 'POS01: a sale with returns is not reopened; reverse the returns first' USING ERRCODE = '23514';
    END IF;
    IF verified - nonreturn >= OLD.total THEN
      RAISE EXCEPTION 'POS01: a sale that is fully paid is not reopened' USING ERRCODE = '23514';
    END IF;
    IF NEW.reopened_at IS NULL OR NEW.completed_at IS NOT NULL OR NEW.completed_by IS NOT NULL
       OR NEW.sale_date IS DISTINCT FROM OLD.sale_date THEN
      RAISE EXCEPTION 'POS01: a reopened sale is marked, carries no completion and keeps its date' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_sale BEFORE INSERT OR UPDATE ON sales FOR EACH ROW EXECUTE FUNCTION pos01_guard_sale();

CREATE OR REPLACE FUNCTION pos01_guard_sale_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  sale_status text;
  sale_reopened timestamptz;
BEGIN
  SELECT status, reopened_at INTO sale_status, sale_reopened FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
  IF TG_OP = 'UPDATE' AND ROW(NEW.id, NEW.sale_id, NEW.line_no, NEW.created_at, NEW.created_by) IS DISTINCT FROM ROW(OLD.id, OLD.sale_id, OLD.line_no, OLD.created_at, OLD.created_by) THEN
    RAISE EXCEPTION 'POS01: a sale line cannot be moved or renumbered' USING ERRCODE = '23514';
  END IF;
  -- POS-10. A sale that was completed once keeps the cost captured then: completing it again records none again.
  IF TG_OP = 'UPDATE' AND sale_reopened IS NOT NULL
     AND ROW(NEW.cost_status, NEW.cost_amount, NEW.cost_basis) IS DISTINCT FROM ROW(OLD.cost_status, OLD.cost_amount, OLD.cost_basis) THEN
    RAISE EXCEPTION 'POS01: the cost of a sale completed before is changed only by an adjustment' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.active AND NEW.physical_inventory_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM inventory_write_offs w WHERE w.physical_inventory_id = NEW.physical_inventory_id AND w.reversed_at IS NULL) THEN
    RAISE EXCEPTION 'POS01: that piece is written off; reverse the write-off before selling it' USING ERRCODE = '23514';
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
  -- Closed sale. A returned line comes back to the sale only when its return was reversed (POS-9) and what still stands of
  -- its returns is less than what was sold.
  IF NOT OLD.active AND NEW.active THEN
    IF sale_status NOT IN ('COMPLETED', 'REFUNDED') OR NEW.returned_at IS NOT NULL OR NEW.return_reason IS NOT NULL
       OR to_jsonb(NEW) - '{active,returned_at,return_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{active,returned_at,return_reason}'::text[]
       OR NOT EXISTS (SELECT 1 FROM sale_return_reversals v JOIN sale_return_lines rl ON rl.return_id = v.return_id WHERE rl.sale_line_id = OLD.id)
       OR (SELECT coalesce(sum(quantity), 0) FROM sale_return_lines_live WHERE sale_line_id = OLD.id) >= OLD.quantity THEN
      RAISE EXCEPTION 'POS01: only a line whose return was reversed comes back to the sale' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Otherwise the only change is one return of an active line on a completed or refunded sale.
  IF sale_status = 'CANCELLED' OR NOT OLD.active OR NEW.active OR NEW.returned_at IS NULL
     OR to_jsonb(NEW) - '{active,returned_at,return_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{active,returned_at,return_reason}'::text[] THEN
    RAISE EXCEPTION 'POS01: the lines of a closed sale cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF (SELECT coalesce(sum(quantity), 0) FROM sale_return_lines_live WHERE sale_line_id = OLD.id) <> OLD.quantity THEN
    RAISE EXCEPTION 'POS01: a line is returned only when every piece of it has been returned' USING ERRCODE = '23514';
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
  refunds_all numeric; -- refunds of payments, not voided
  forfeited numeric;
  due      numeric;
  due_tax  numeric;
  sofar    numeric;
BEGIN
  -- One Zelle or Chase reference belongs to one sale, whichever kind of entry it is. The lock makes two sales take turns.
  IF NEW.kind <> 'REFUND' AND NEW.method <> 'CASH' AND NEW.reference IS NOT NULL AND NEW.status <> 'VOID' THEN
    PERFORM pg_advisory_xact_lock(hashtext('pos01-ref:' || NEW.method || ':' || upper(regexp_replace(NEW.reference, '\s', '', 'g'))));
    IF EXISTS (SELECT 1 FROM payments p WHERE p.sale_id <> NEW.sale_id AND p.kind <> 'REFUND' AND p.status <> 'VOID' AND p.method = NEW.method
                AND upper(regexp_replace(p.reference, '\s', '', 'g')) = upper(regexp_replace(NEW.reference, '\s', '', 'g'))) THEN
      RAISE EXCEPTION 'POS01: that payment reference is already recorded on another sale' USING ERRCODE = '23505', CONSTRAINT = 'uq_payments_reference';
    END IF;
  END IF;

  -- POS-9. One Zelle or Chase reference of money sent back is one transfer: it is recorded once against a payment and never on
  -- another sale. A transfer that settles several payments of one sale repeats the reference, once per payment.
  IF NEW.kind = 'REFUND' AND NEW.method <> 'CASH' AND NEW.reference IS NOT NULL AND NEW.status <> 'VOID' THEN
    PERFORM pg_advisory_xact_lock(hashtext('pos01-refund-ref:' || NEW.method || ':' || upper(regexp_replace(NEW.reference, '\s', '', 'g'))));
    IF EXISTS (SELECT 1 FROM payments p WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND p.method = NEW.method AND p.id <> NEW.id
                AND upper(regexp_replace(p.reference, '\s', '', 'g')) = upper(regexp_replace(NEW.reference, '\s', '', 'g'))
                AND (p.sale_id <> NEW.sale_id OR p.refunds_payment_id = NEW.refunds_payment_id)) THEN
      RAISE EXCEPTION 'POS01: that reference is already recorded for money sent back' USING ERRCODE = '23505', CONSTRAINT = 'uq_payments_refund_reference';
    END IF;
  END IF;

  SELECT status, total, tax_total INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;

  IF TG_OP = 'UPDATE' THEN
    IF to_jsonb(NEW) - '{status,reference,verified_by,verified_at,voided_by,voided_at,void_reason,void_evidence,fee_amount,fee_estimated,bank_transaction_id,note}'::text[]
       IS DISTINCT FROM to_jsonb(OLD) - '{status,reference,verified_by,verified_at,voided_by,voided_at,void_reason,void_evidence,fee_amount,fee_estimated,bank_transaction_id,note}'::text[] THEN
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
      -- POS-11. A live bank match says the money moved: it is unmatched first, by the owner, with a reason.
      IF EXISTS (SELECT 1 FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id WHERE i.payment_id = OLD.id AND m.reversed_at IS NULL) THEN
        RAISE EXCEPTION 'POS01: this entry is matched to a bank transaction; unmatch it first' USING ERRCODE = '23514';
      END IF;
      IF NEW.kind <> 'REFUND' THEN
        -- POS-14. A kept deposit rests on verified money: that money is not voided from under it.
        IF NEW.kind = 'PAYMENT' AND OLD.status = 'VERIFIED' AND EXISTS (SELECT 1 FROM deposit_forfeitures_live WHERE sale_id = NEW.sale_id)
           AND (SELECT coalesce(sum(amount), 0) FROM deposit_forfeitures_live WHERE sale_id = NEW.sale_id)
             > (SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status = 'VERIFIED' AND p.id <> NEW.id), 0)
                     - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT'), 0)
                  FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = NEW.sale_id) THEN
          RAISE EXCEPTION 'POS01: a deposit was kept from this money; reverse the kept deposit first' USING ERRCODE = '23514';
        END IF;
        -- POS-14. Verified money held beyond the total is voided only on evidence that none moved.
        IF NEW.kind = 'OVERPAYMENT' AND OLD.status = 'VERIFIED' AND btrim(coalesce(NEW.void_evidence, '')) = '' THEN
          RAISE EXCEPTION 'POS01: verified money held beyond the total is voided only with the evidence that no money moved' USING ERRCODE = '23514';
        END IF;
        IF NEW.kind = 'PAYMENT' AND s.status = 'REFUNDED' THEN
          RAISE EXCEPTION 'POS01: a payment on a fully refunded sale cannot be voided: its money went back' USING ERRCODE = '23514';
        END IF;
        -- POS-9 final. A payment entered by mistake on a completed sale is voided only on evidence that no money moved, never one
        -- the bank has matched; the sale is then reopened in the same transaction (checked at commit).
        IF NEW.kind = 'PAYMENT' AND s.status = 'COMPLETED' THEN
          IF btrim(coalesce(NEW.void_evidence, '')) = '' THEN
            RAISE EXCEPTION 'POS01: a payment on a completed sale is voided only with the evidence that no money moved' USING ERRCODE = '23514';
          END IF;
          IF OLD.bank_transaction_id IS NOT NULL THEN
            RAISE EXCEPTION 'POS01: a payment matched to a bank transaction cannot be voided' USING ERRCODE = '23514';
          END IF;
        END IF;
        IF EXISTS (SELECT 1 FROM payments WHERE refunds_payment_id = NEW.id AND status <> 'VOID') THEN
          RAISE EXCEPTION 'POS01: this payment has a refund; void the refund first' USING ERRCODE = '23514';
        END IF;
      ELSE
        IF OLD.bank_transaction_id IS NOT NULL THEN
          RAISE EXCEPTION 'POS01: a refund matched to a bank transaction cannot be voided' USING ERRCODE = '23514';
        END IF;
        SELECT kind INTO against_kind FROM payments WHERE id = NEW.refunds_payment_id;
        IF against_kind = 'PAYMENT' THEN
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
         coalesce(sum(p.refund_tax_amount) FILTER (WHERE p.status <> 'VOID'), 0),
         coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT'), 0)
    INTO paid, returned, taxback, refunds_all
    FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
   WHERE p.sale_id = NEW.sale_id;
  SELECT coalesce(sum(amount), 0) INTO forfeited FROM deposit_forfeitures_live WHERE sale_id = NEW.sale_id;

  IF NEW.kind IN ('PAYMENT', 'OVERPAYMENT') AND forfeited > 0 THEN
    RAISE EXCEPTION 'POS01: a deposit was kept on this sale, so it takes no more money' USING ERRCODE = '23514';
  END IF;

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
    SELECT sale_id, kind, status, amount, received_at, method INTO source FROM payments WHERE id = NEW.refunds_payment_id;
    IF source.sale_id IS DISTINCT FROM NEW.sale_id OR source.kind = 'REFUND' OR source.status <> 'VERIFIED' THEN
      RAISE EXCEPTION 'POS01: a refund must be against a verified payment of the same sale' USING ERRCODE = '23514';
    END IF;
    -- Money goes back by the method it came by. Another method is an audited exception of the owner, with its reason.
    IF (NEW.method <> source.method) <> (NEW.refund_method_exception IS NOT NULL) THEN
      RAISE EXCEPTION 'POS01: money goes back by the method it came by; another method needs the owner''s recorded exception, and only then' USING ERRCODE = '23514';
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
    IF NEW.received_at < source.received_at THEN
      RAISE EXCEPTION 'POS01: money cannot be returned before it was received' USING ERRCODE = '23514';
    END IF;
    IF NEW.for_return IS DISTINCT FROM (source.kind = 'PAYMENT' AND s.status = 'COMPLETED') THEN
      RAISE EXCEPTION 'POS01: money returned for a completed sale is recorded against its returns, and only then' USING ERRCODE = '23514';
    END IF;
    IF source.kind = 'PAYMENT' THEN
      IF refunds_all + forfeited + NEW.amount > paid THEN
        RAISE EXCEPTION 'POS01: that money is already returned or kept' USING ERRCODE = '23514';
      END IF;
      IF s.status = 'COMPLETED' THEN
        -- Only what the recorded returns owe the customer can go back, and only the tax on those goods.
        SELECT coalesce(sum(refund_due), 0), coalesce(sum(tax_amount), 0) INTO due, due_tax FROM sale_returns_live WHERE sale_id = NEW.sale_id;
        SELECT coalesce(sum(amount), 0) INTO sofar FROM payments WHERE sale_id = NEW.sale_id AND for_return AND status <> 'VOID';
        IF sofar + NEW.amount > due THEN
          RAISE EXCEPTION 'POS01: a refund cannot be more than the returns recorded on the sale owe' USING ERRCODE = '23514';
        END IF;
        IF taxback + NEW.refund_tax_amount > due_tax THEN
          RAISE EXCEPTION 'POS01: refunded tax would exceed the tax on the goods returned' USING ERRCODE = '23514';
        END IF;
      END IF;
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
    IF EXISTS (SELECT 1 FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id WHERE i.finance_entry_id = NEW.reverses_id AND m.reversed_at IS NULL) THEN
      RAISE EXCEPTION 'POS01: this entry is matched to a bank transaction; unmatch it first' USING ERRCODE = '23514';
    END IF;
    SELECT kind, amount, reverses_id, sale_line_id, nature, category, original_amount, original_currency, entry_date
      INTO original FROM finance_entries WHERE id = NEW.reverses_id;
    IF original.reverses_id IS NOT NULL OR NEW.kind IS DISTINCT FROM original.kind OR NEW.amount IS DISTINCT FROM -original.amount
       OR NEW.sale_line_id IS DISTINCT FROM original.sale_line_id
       -- An erroneous expense is cancelled where it was entered: same amount, currency, category and date.
       OR (NEW.kind = 'EXPENSE' AND (NEW.nature IS DISTINCT FROM original.nature OR NEW.category IS DISTINCT FROM original.category
            OR NEW.original_amount IS DISTINCT FROM -original.original_amount OR NEW.original_currency IS DISTINCT FROM original.original_currency
            OR NEW.entry_date IS DISTINCT FROM original.entry_date)) THEN
      RAISE EXCEPTION 'POS01: a reversal must exactly cancel an original entry' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_finance_entry BEFORE INSERT OR UPDATE ON finance_entries FOR EACH ROW EXECUTE FUNCTION pos01_guard_finance_entry();

-- POS-10. Cost records are permanent.
CREATE OR REPLACE TRIGGER trg_pos01_keep_cost_batches BEFORE UPDATE OR DELETE OR TRUNCATE ON cost_batches FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_unit_costs BEFORE UPDATE OR DELETE OR TRUNCATE ON unit_costs FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();
CREATE OR REPLACE TRIGGER trg_pos01_keep_inventory_write_offs BEFORE DELETE OR TRUNCATE ON inventory_write_offs FOR EACH STATEMENT EXECUTE FUNCTION pos01_keep();

-- A write-off is of a damaged or retired piece that is on no sale; the only later change is its reversal, once.
CREATE OR REPLACE FUNCTION pos01_guard_write_off() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  unit_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO unit_status FROM physical_inventory WHERE id = NEW.physical_inventory_id FOR NO KEY UPDATE;
    IF unit_status IS DISTINCT FROM 'DAMAGED' AND unit_status IS DISTINCT FROM 'ARCHIVED' THEN
      RAISE EXCEPTION 'POS01: only a damaged or archived piece is written off' USING ERRCODE = '23514';
    END IF;
    IF NEW.reversed_at IS NOT NULL OR EXISTS (SELECT 1 FROM sale_lines WHERE physical_inventory_id = NEW.physical_inventory_id AND active) THEN
      RAISE EXCEPTION 'POS01: a piece on a sale is not written off' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.reversed_at IS NOT NULL
     OR to_jsonb(NEW) - '{reversed_at,reversed_by,reversal_reason,reversal_kind}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by,reversal_reason,reversal_kind}'::text[] THEN
    RAISE EXCEPTION 'POS01: a write-off is a permanent record; it is only reversed, once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_write_off BEFORE INSERT OR UPDATE ON inventory_write_offs FOR EACH ROW EXECUTE FUNCTION pos01_guard_write_off();

-- An imported bank line is evidence: only its matching state may change.
CREATE OR REPLACE FUNCTION pos01_guard_bank_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(NEW) - '{status,difference_amount,exclude_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{status,difference_amount,exclude_reason}'::text[] THEN
    RAISE EXCEPTION 'POS01: an imported bank line cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'EXCLUDED' AND OLD.status <> 'EXCLUDED'
     AND EXISTS (SELECT 1 FROM bank_match_items i JOIN bank_matches m ON m.id = i.match_id WHERE i.bank_transaction_id = OLD.id AND m.reversed_at IS NULL) THEN
    RAISE EXCEPTION 'POS01: a matched line is unmatched before it is set aside' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_bank_transaction BEFORE UPDATE ON bank_transactions FOR EACH ROW EXECUTE FUNCTION pos01_guard_bank_transaction();

-- POS-11. No line, payment or entry is ever matched for more than it holds. The thing taken from is locked, so two matches
-- are checked one after the other.
CREATE OR REPLACE FUNCTION pos01_guard_match_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m      record;
  x      record;
  total  numeric;
  used   numeric;
BEGIN
  SELECT kind, created_txid, reversed_at INTO m FROM bank_matches WHERE id = NEW.match_id;
  IF m.created_txid IS DISTINCT FROM txid_current() OR m.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'POS01: a match is complete when it is made' USING ERRCODE = '23514';
  END IF;

  IF NEW.bank_transaction_id IS NOT NULL THEN
    SELECT source, amount, fee_amount, status INTO x FROM bank_transactions WHERE id = NEW.bank_transaction_id FOR NO KEY UPDATE;
    IF x.status = 'EXCLUDED' THEN
      RAISE EXCEPTION 'POS01: an excluded line is not matched' USING ERRCODE = '23514';
    END IF;
    IF NEW.face = 'NET' AND (m.kind <> 'SETTLEMENT' OR x.source <> 'CHASE') THEN
      RAISE EXCEPTION 'POS01: only a card processing line is settled net, by a deposit' USING ERRCODE = '23514';
    END IF;
    IF NEW.face = 'GROSS' AND m.kind = 'SETTLEMENT' AND x.source <> 'BANK' THEN
      RAISE EXCEPTION 'POS01: a settlement is a bank deposit' USING ERRCODE = '23514';
    END IF;
    total := CASE WHEN NEW.face = 'NET' THEN x.amount - coalesce(x.fee_amount, 0) ELSE x.amount END;
    SELECT coalesce(sum(i.amount), 0) INTO used FROM bank_match_items i JOIN bank_matches b ON b.id = i.match_id
     WHERE i.bank_transaction_id = NEW.bank_transaction_id AND i.face = NEW.face AND b.reversed_at IS NULL;
  ELSIF NEW.payment_id IS NOT NULL THEN
    SELECT kind, method, amount, status INTO x FROM payments WHERE id = NEW.payment_id FOR NO KEY UPDATE;
    IF m.kind <> 'RECORDS' OR x.status = 'VOID' THEN
      RAISE EXCEPTION 'POS01: only a standing payment or refund is matched' USING ERRCODE = '23514';
    END IF;
    IF NEW.fee IS NOT NULL AND x.method <> 'CHASE' THEN
      RAISE EXCEPTION 'POS01: only a card payment has a processing fee' USING ERRCODE = '23514';
    END IF;
    total := CASE WHEN x.kind = 'REFUND' THEN -x.amount ELSE x.amount END;
    SELECT coalesce(sum(i.amount), 0) INTO used FROM bank_match_items i JOIN bank_matches b ON b.id = i.match_id
     WHERE i.payment_id = NEW.payment_id AND b.reversed_at IS NULL;
  ELSE
    SELECT e.kind, e.nature, e.amount, e.reverses_id, EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS reversed
      INTO x FROM finance_entries e WHERE e.id = NEW.finance_entry_id FOR NO KEY UPDATE;
    IF m.kind <> 'RECORDS' OR x.kind <> 'EXPENSE' OR x.reverses_id IS NOT NULL OR x.reversed OR x.amount IS NULL THEN
      RAISE EXCEPTION 'POS01: only a standing expense with a dollar amount is matched' USING ERRCODE = '23514';
    END IF;
    total := CASE WHEN x.nature = 'OWNER_FUNDING' THEN x.amount ELSE -x.amount END;
    SELECT coalesce(sum(i.amount), 0) INTO used FROM bank_match_items i JOIN bank_matches b ON b.id = i.match_id
     WHERE i.finance_entry_id = NEW.finance_entry_id AND b.reversed_at IS NULL;
  END IF;

  IF sign(NEW.amount) <> sign(total) OR abs(used + NEW.amount) > abs(total) THEN
    RAISE EXCEPTION 'POS01: that is more than is left to match' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_match_item BEFORE INSERT ON bank_match_items FOR EACH ROW EXECUTE FUNCTION pos01_guard_match_item();

-- The only later change of a match is its reversal, once.
CREATE OR REPLACE FUNCTION pos01_guard_match() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.reversed_at IS NOT NULL OR NEW.created_txid <> txid_current() THEN
      RAISE EXCEPTION 'POS01: a match cannot be created reversed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.reversed_at IS NOT NULL
     OR to_jsonb(NEW) - '{reversed_at,reversed_by,reversal_reason}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by,reversal_reason}'::text[] THEN
    RAISE EXCEPTION 'POS01: a match is a permanent record; it is only reversed, once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_match BEFORE INSERT OR UPDATE ON bank_matches FOR EACH ROW EXECUTE FUNCTION pos01_guard_match();

CREATE OR REPLACE FUNCTION pos01_guard_fee_adjustment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reversed_at IS NOT NULL OR to_jsonb(NEW) - '{reversed_at,reversed_by}'::text[] IS DISTINCT FROM to_jsonb(OLD) - '{reversed_at,reversed_by}'::text[] THEN
    RAISE EXCEPTION 'POS01: a fee adjustment is a permanent record; it is only reversed, once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_fee_adjustment BEFORE UPDATE ON bank_fee_adjustments FOR EACH ROW EXECUTE FUNCTION pos01_guard_fee_adjustment();

-- Writes on each line what is still unaccounted for, and on each payment and entry whether a live match holds it.
CREATE OR REPLACE FUNCTION pos01_sync_match(match INTEGER) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE bank_transactions t SET
         status = CASE WHEN u.used = 0 THEN 'UNMATCHED' WHEN u.used = t.amount THEN 'MATCHED' ELSE 'PARTIAL' END,
         difference_amount = t.amount - u.used
    FROM (SELECT l.id, coalesce((SELECT sum(i.amount) FROM bank_match_items i JOIN bank_matches b ON b.id = i.match_id
                                  WHERE i.bank_transaction_id = l.id AND i.face = 'GROSS' AND b.reversed_at IS NULL), 0) AS used
            FROM (SELECT DISTINCT bank_transaction_id AS id FROM bank_match_items WHERE match_id = match AND face = 'GROSS') l) u
   WHERE t.id = u.id AND t.status <> 'EXCLUDED';

  UPDATE payments p SET bank_transaction_id = (
           SELECT min(line.bank_transaction_id) FROM bank_match_items i
             JOIN bank_matches b ON b.id = i.match_id AND b.reversed_at IS NULL
             JOIN bank_match_items line ON line.match_id = b.id AND line.bank_transaction_id IS NOT NULL
            WHERE i.payment_id = p.id)
   WHERE p.id IN (SELECT payment_id FROM bank_match_items WHERE match_id = match AND payment_id IS NOT NULL);

  UPDATE finance_entries e SET bank_transaction_id = (
           SELECT min(line.bank_transaction_id) FROM bank_match_items i
             JOIN bank_matches b ON b.id = i.match_id AND b.reversed_at IS NULL
             JOIN bank_match_items line ON line.match_id = b.id AND line.bank_transaction_id IS NOT NULL
            WHERE i.finance_entry_id = e.id)
   WHERE e.id IN (SELECT finance_entry_id FROM bank_match_items WHERE match_id = match AND finance_entry_id IS NOT NULL);
END $$;

-- One account, one name: a second name for the same digits, or the same name for other digits, would split or mix the books.
CREATE OR REPLACE FUNCTION pos01_guard_bank_import() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bank_imports i WHERE i.source = NEW.source
              AND (i.account_last4 = NEW.account_last4) <> (upper(i.account_ref) = upper(NEW.account_ref))) THEN
    RAISE EXCEPTION 'POS01: an account keeps one name and one set of last four digits' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_bank_import BEFORE INSERT ON bank_imports FOR EACH ROW EXECUTE FUNCTION pos01_guard_bank_import();

CREATE OR REPLACE FUNCTION pos01_guard_imported_line() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.import_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bank_imports i WHERE i.id = NEW.import_id AND i.source = NEW.source
                                                AND i.account_last4 = NEW.account_last4 AND i.account_ref = NEW.account_ref) THEN
    RAISE EXCEPTION 'POS01: a statement line belongs to the account of its file' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_imported_line BEFORE INSERT ON bank_transactions FOR EACH ROW EXECUTE FUNCTION pos01_guard_imported_line();

-- Words for money taken back in a dispute (server/finance/bankStatement.js says the same).
CREATE OR REPLACE FUNCTION pos01_dispute(description text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(description, '') ~* '(charge|chg)[[:space:]_-]*(back|bks?(?![a-z]))|dispute'
$$;

-- What kind of record may explain a statement line (server/finance/lineRules.js says the same). Disputed money, processing
-- fees and other costs are kept apart.
CREATE OR REPLACE FUNCTION pos01_explains(source text, line_type text, description text, line_amount numeric,
                                          payment_kind text, entry_nature text, entry_category text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN source <> 'CHASE' THEN
      CASE WHEN line_amount < 0 AND pos01_dispute(description)
           THEN coalesce(payment_kind = 'REFUND', false) OR coalesce(entry_nature = 'OPERATING' AND entry_category IN ('CHARGEBACK', 'PAYMENT_PROCESSING'), false)
           ELSE true END
    WHEN coalesce(description, '') LIKE 'Fee on: %' OR line_type = 'FEE' THEN coalesce(entry_nature = 'OPERATING' AND entry_category = 'PAYMENT_PROCESSING', false)
    WHEN line_type = 'SALE' THEN coalesce(payment_kind <> 'REFUND', false)
    WHEN line_type = 'REFUND' THEN coalesce(payment_kind = 'REFUND', false)
    WHEN line_type = 'CHARGEBACK' THEN coalesce(payment_kind = 'REFUND', false) OR coalesce(entry_nature = 'OPERATING' AND entry_category = 'CHARGEBACK', false)
    ELSE coalesce(payment_kind = 'REFUND', false) OR coalesce(entry_nature = 'OPERATING', false)
  END
$$;

-- The fee of a payment that a live match took from the card statement is not typed over.
CREATE OR REPLACE FUNCTION pos01_guard_statement_fee() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bank_fee_adjustments a WHERE a.payment_id = NEW.id AND a.reversed_at IS NULL AND a.fee_after IS DISTINCT FROM NEW.fee_amount) THEN
    RAISE EXCEPTION 'POS01: the fee of this payment comes from the card statement; unmatch it first' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_statement_fee BEFORE UPDATE OF fee_amount ON payments FOR EACH ROW
  WHEN (OLD.fee_amount IS DISTINCT FROM NEW.fee_amount) EXECUTE FUNCTION pos01_guard_statement_fee();

-- At commit: every match balances exactly. What a line or a record is not used for stays visibly unmatched on it.
CREATE OR REPLACE FUNCTION pos01_check_match() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t    record;
  mid  integer;
  what text;
BEGIN
  -- Run for the match and for every item: an item added after the match was checked is checked too.
  IF TG_TABLE_NAME = 'bank_matches' THEN
    mid := NEW.id;
  ELSE
    mid := NEW.match_id;
  END IF;
  SELECT kind INTO what FROM bank_matches WHERE id = mid;
  SELECT count(*) FILTER (WHERE i.bank_transaction_id IS NOT NULL) AS lines,
         count(*) FILTER (WHERE i.bank_transaction_id IS NULL) AS records,
         count(DISTINCT x.source) AS sources, min(x.source) AS source,
         count(*) FILTER (WHERE i.face = 'GROSS') AS gross_lines, count(*) FILTER (WHERE i.face = 'NET') AS net_lines,
         coalesce(sum(i.amount) FILTER (WHERE i.bank_transaction_id IS NOT NULL), 0) AS line_total,
         coalesce(sum(i.amount) FILTER (WHERE i.face = 'GROSS'), 0) AS gross_total,
         coalesce(sum(i.amount) FILTER (WHERE i.face = 'NET'), 0) AS net_total,
         coalesce(sum(i.amount) FILTER (WHERE i.bank_transaction_id IS NULL), 0) AS record_total,
         coalesce(sum(i.fee) FILTER (WHERE i.payment_id IS NOT NULL), 0) AS fees,
         count(*) FILTER (WHERE p.method IS NOT NULL AND x2.source = 'CHASE' AND p.method <> 'CHASE') AS wrong_method,
         -- Card sales, refunds and fees are never cancelled against each other; only a deduction and what undoes it.
         count(*) FILTER (WHERE x.source = 'CHASE' AND (x.line_type NOT IN ('CHARGEBACK', 'ADJUSTMENT') OR (i.amount > 0 AND x.line_type <> 'ADJUSTMENT'))) AS not_offsettable
    INTO t
    FROM bank_match_items i
    LEFT JOIN bank_transactions x ON x.id = i.bank_transaction_id
    LEFT JOIN payments p ON p.id = i.payment_id
    LEFT JOIN LATERAL (SELECT y.source FROM bank_match_items j JOIN bank_transactions y ON y.id = j.bank_transaction_id
                        WHERE j.match_id = i.match_id LIMIT 1) x2 ON true
   WHERE i.match_id = mid;

  IF what = 'RECORDS' AND NOT (t.lines > 0 AND t.records > 0 AND t.sources = 1 AND t.wrong_method = 0
       -- A card processing line shows the gross, so its fee does not reduce it; a bank deposit of card money arrives net.
       AND t.line_total = t.record_total - CASE WHEN t.source = 'BANK' THEN t.fees ELSE 0 END) THEN
    RAISE EXCEPTION 'POS01: the statement lines and the records of a match must balance' USING ERRCODE = '23514';
  ELSIF what = 'SETTLEMENT' AND NOT (t.records = 0 AND t.gross_lines > 0 AND t.net_lines > 0 AND t.gross_total = t.net_total) THEN
    RAISE EXCEPTION 'POS01: a deposit must equal the net of the card lines it settles' USING ERRCODE = '23514';
  ELSIF what = 'OFFSET' AND NOT (t.records = 0 AND t.gross_lines >= 2 AND t.net_lines = 0 AND t.line_total = 0 AND t.not_offsettable = 0) THEN
    RAISE EXCEPTION 'POS01: lines that offset each other add up to nothing' USING ERRCODE = '23514';
  ELSIF what = 'NO_RECORD' AND NOT (t.records = 0 AND t.gross_lines > 0 AND t.net_lines = 0) THEN
    RAISE EXCEPTION 'POS01: setting money aside takes statement lines only' USING ERRCODE = '23514';
  END IF;

  -- Each record is of a kind that can explain each line beside it.
  IF what = 'RECORDS' AND EXISTS (
       SELECT 1 FROM bank_match_items i
         JOIN bank_transactions x ON x.id = i.bank_transaction_id
         JOIN bank_match_items j ON j.match_id = i.match_id AND j.bank_transaction_id IS NULL
         LEFT JOIN payments p ON p.id = j.payment_id
         LEFT JOIN finance_entries e ON e.id = j.finance_entry_id
        WHERE i.match_id = mid AND NOT pos01_explains(x.source, x.line_type, x.description, i.amount, p.kind, e.nature, e.category)) THEN
    RAISE EXCEPTION 'POS01: that record cannot explain that statement line' USING ERRCODE = '23514';
  END IF;

  -- Card money and disputed money are never set aside as a transfer or as nothing to do with the business; money out that is
  -- called no cost carries a fuller note.
  IF what = 'NO_RECORD' AND EXISTS (
       SELECT 1 FROM bank_match_items i JOIN bank_transactions x ON x.id = i.bank_transaction_id JOIN bank_matches m ON m.id = i.match_id
        WHERE i.match_id = mid AND (
              (x.source = 'CHASE' AND NOT coalesce(x.line_type = 'ADJUSTMENT' AND i.amount > 0 AND m.classification = 'OTHER', false))
           OR (x.source = 'BANK' AND i.amount < 0 AND pos01_dispute(x.description))
           OR (i.amount < 0 AND length(btrim(coalesce(m.note, ''))) < 20))) THEN
    RAISE EXCEPTION 'POS01: that money cannot be set aside like that' USING ERRCODE = '23514';
  END IF;
  IF what = 'OFFSET' AND EXISTS (SELECT 1 FROM bank_matches m WHERE m.id = mid AND length(btrim(coalesce(m.note, ''))) < 20) THEN
    RAISE EXCEPTION 'POS01: lines that cancel each other carry a note of why' USING ERRCODE = '23514';
  END IF;
  IF what = 'OFFSET' AND EXISTS (
       SELECT 1 FROM bank_match_items i JOIN bank_transactions x ON x.id = i.bank_transaction_id
        WHERE i.match_id = mid AND x.source = 'BANK' AND i.amount < 0 AND pos01_dispute(x.description))
     AND EXISTS (
       SELECT 1 FROM bank_match_items i JOIN bank_transactions x ON x.id = i.bank_transaction_id
        WHERE i.match_id = mid AND NOT pos01_dispute(x.description)) THEN
    RAISE EXCEPTION 'POS01: disputed money is cancelled only by the line that gives it back' USING ERRCODE = '23514';
  END IF;

  -- Fees. Only a match of records takes a fee. A card line gives out no more than its fee, and exactly its fee once all of it
  -- is used; the payments of the match take what its card lines give. A deposit fee is stated for a whole payment.
  IF EXISTS (SELECT 1 FROM bank_match_items i LEFT JOIN bank_transactions x ON x.id = i.bank_transaction_id
              WHERE i.match_id = mid AND i.fee IS NOT NULL AND (what <> 'RECORDS' OR (x.id IS NOT NULL AND (x.source <> 'CHASE' OR x.fee_amount IS NULL)))) THEN
    RAISE EXCEPTION 'POS01: that item has no processing fee' USING ERRCODE = '23514';
  END IF;
  IF what = 'RECORDS' AND EXISTS (
       SELECT 1 FROM bank_transactions x
         JOIN (SELECT j.bank_transaction_id AS id, sum(j.amount) AS amount, coalesce(sum(j.fee), 0) AS fee
                 FROM bank_match_items j JOIN bank_matches b ON b.id = j.match_id AND b.reversed_at IS NULL
                WHERE j.face = 'GROSS' AND j.bank_transaction_id IN (SELECT k.bank_transaction_id FROM bank_match_items k WHERE k.match_id = mid)
                GROUP BY j.bank_transaction_id) u ON u.id = x.id
        WHERE x.source = 'CHASE' AND x.fee_amount IS NOT NULL
          AND (u.fee * x.fee_amount < 0 OR abs(u.fee) > abs(x.fee_amount) OR (u.amount = x.amount AND u.fee <> x.fee_amount))) THEN
    RAISE EXCEPTION 'POS01: the fee taken from a card line must add to its fee' USING ERRCODE = '23514';
  END IF;
  IF what = 'RECORDS' AND t.source = 'CHASE' AND EXISTS (
       SELECT 1 FROM (
         SELECT bool_and(x.fee_amount IS NOT NULL) FILTER (WHERE i.bank_transaction_id IS NOT NULL) AS known,
                bool_and(i.fee IS NOT NULL) FILTER (WHERE i.bank_transaction_id IS NOT NULL) AS taken,
                coalesce(sum(i.fee) FILTER (WHERE i.bank_transaction_id IS NOT NULL), 0) AS from_lines,
                coalesce(sum(i.fee) FILTER (WHERE i.payment_id IS NOT NULL), 0) AS to_payments,
                count(i.fee) FILTER (WHERE i.payment_id IS NOT NULL) AS payments_with_fee,
                count(*) FILTER (WHERE i.payment_id IS NOT NULL AND sign(i.amount) = sign(t.line_total)) AS along
           FROM bank_match_items i LEFT JOIN bank_transactions x ON x.id = i.bank_transaction_id
          WHERE i.match_id = mid) f
        WHERE (f.known AND NOT f.taken)
           OR (f.known AND f.along > 0 AND (f.payments_with_fee = 0 OR f.to_payments <> f.from_lines))
           OR ((NOT f.known OR f.along = 0) AND f.payments_with_fee > 0)) THEN
    RAISE EXCEPTION 'POS01: the payments must take exactly the fee of their card lines' USING ERRCODE = '23514';
  END IF;
  IF what = 'RECORDS' AND t.source = 'BANK' AND EXISTS (
       SELECT 1 FROM bank_match_items i JOIN payments p ON p.id = i.payment_id
        WHERE i.match_id = mid AND i.fee IS NOT NULL
          AND (i.amount <> CASE WHEN p.kind = 'REFUND' THEN -p.amount ELSE p.amount END OR abs(i.fee) > p.amount OR (p.kind <> 'REFUND' AND i.fee < 0))) THEN
    RAISE EXCEPTION 'POS01: a deposit fee is stated only for a whole payment, and is no more than it' USING ERRCODE = '23514';
  END IF;
  PERFORM pos01_sync_match(mid);
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_pos01_check_match ON bank_matches;
-- A statement fee stands only on live matches: unmatching takes it off in the same transaction, and a fee adjustment that is
-- withdrawn without another puts the earlier figure back.
CREATE OR REPLACE FUNCTION pos01_check_fee_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'bank_matches' THEN
    IF NEW.reversed_at IS NOT NULL AND EXISTS (SELECT 1 FROM bank_fee_adjustments a JOIN bank_match_items i ON i.payment_id = a.payment_id
                                                WHERE i.match_id = NEW.id AND a.reversed_at IS NULL) THEN
      RAISE EXCEPTION 'POS01: unmatching takes the statement fee off the payment' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.reversed_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM bank_fee_adjustments a WHERE a.payment_id = NEW.payment_id AND a.reversed_at IS NULL)
        AND EXISTS (SELECT 1 FROM payments p WHERE p.id = NEW.payment_id AND p.fee_amount IS DISTINCT FROM NEW.fee_before) THEN
    RAISE EXCEPTION 'POS01: withdrawing a statement fee puts the earlier fee back' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_pos01_fee_on_unmatch ON bank_matches;
CREATE CONSTRAINT TRIGGER trg_pos01_fee_on_unmatch AFTER UPDATE ON bank_matches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION pos01_check_fee_reversal();
DROP TRIGGER IF EXISTS trg_pos01_fee_withdrawn ON bank_fee_adjustments;
CREATE CONSTRAINT TRIGGER trg_pos01_fee_withdrawn AFTER UPDATE ON bank_fee_adjustments DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION pos01_check_fee_reversal();

CREATE CONSTRAINT TRIGGER trg_pos01_check_match AFTER INSERT ON bank_matches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION pos01_check_match();
DROP TRIGGER IF EXISTS trg_pos01_check_match_item ON bank_match_items;
CREATE CONSTRAINT TRIGGER trg_pos01_check_match_item AFTER INSERT ON bank_match_items DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION pos01_check_match();

CREATE OR REPLACE FUNCTION pos01_after_unmatch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pos01_sync_match(NEW.id);
  IF NEW.reversed_at IS NOT NULL THEN
    UPDATE tax_bank_confirmations SET reversed_at = now(), reversed_by = NEW.reversed_by, reversal_reason = 'The statement line was unmatched'
     WHERE reversed_at IS NULL AND bank_transaction_id IN (SELECT bank_transaction_id FROM bank_match_items WHERE match_id = NEW.id AND bank_transaction_id IS NOT NULL);
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_after_unmatch AFTER UPDATE OF reversed_at ON bank_matches FOR EACH ROW EXECUTE FUNCTION pos01_after_unmatch();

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

-- POS-9. A return is recorded only on a completed sale, no earlier than the sale. Its lines are checked as they are
-- written and its totals once they all are (at commit).
CREATE OR REPLACE FUNCTION pos01_guard_return() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s record;
BEGIN
  SELECT status, sale_date INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
  IF s.status IS DISTINCT FROM 'COMPLETED' THEN
    RAISE EXCEPTION 'POS01: only a completed sale can take a return' USING ERRCODE = '23514';
  END IF;
  IF NEW.returned_on < s.sale_date THEN
    RAISE EXCEPTION 'POS01: a return cannot be dated before the sale' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_return BEFORE INSERT ON sale_returns FOR EACH ROW EXECUTE FUNCTION pos01_guard_return();

CREATE OR REPLACE FUNCTION pos01_guard_return_line() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  l record;
  r record;
  q numeric;
  g numeric;
  t numeric;
BEGIN
  SELECT sale_id, kind, created_txid INTO r FROM sale_returns WHERE id = NEW.return_id;
  -- POS-9 final. The lines of a return are written in the transaction that writes the return, and never afterwards. Matching
  -- money alone does not protect a committed return: a line worth nothing would still add up.
  IF r.created_txid IS DISTINCT FROM pg_current_xact_id() THEN
    RAISE EXCEPTION 'POS01: the lines of a return are written with the return and cannot be added afterwards' USING ERRCODE = '23514';
  END IF;
  SELECT sale_id, quantity, line_total, tax_amount, active, returned_at, line_type INTO l FROM sale_lines WHERE id = NEW.sale_line_id FOR NO KEY UPDATE;
  IF l.sale_id IS DISTINCT FROM r.sale_id THEN
    RAISE EXCEPTION 'POS01: a return takes lines of its own sale only' USING ERRCODE = '23514';
  END IF;
  IF NOT l.active THEN
    RAISE EXCEPTION 'POS01: that line is not on the sale any more' USING ERRCODE = '23514';
  END IF;
  IF (r.kind = 'ALLOWANCE') <> (NEW.quantity = 0) THEN
    RAISE EXCEPTION 'POS01: an allowance takes no pieces back, and a return takes at least one' USING ERRCODE = '23514';
  END IF;
  SELECT coalesce(sum(quantity), 0), coalesce(sum(goods_amount), 0), coalesce(sum(tax_amount), 0) INTO q, g, t
    FROM sale_return_lines_live WHERE sale_line_id = NEW.sale_line_id;
  IF q + NEW.quantity > l.quantity OR g + NEW.goods_amount > l.line_total OR t + NEW.tax_amount > l.tax_amount THEN
    RAISE EXCEPTION 'POS01: that is more than was sold on the line' USING ERRCODE = '23514';
  END IF;
  -- The last piece takes the rest of the price and of the tax, so a fully returned line returns exactly what was charged.
  IF q + NEW.quantity = l.quantity AND (g + NEW.goods_amount <> l.line_total OR t + NEW.tax_amount <> l.tax_amount) THEN
    RAISE EXCEPTION 'POS01: returning the last piece returns the rest of the price and tax of the line' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_return_line BEFORE INSERT ON sale_return_lines FOR EACH ROW EXECUTE FUNCTION pos01_guard_return_line();

-- Run for a new return and for every line written, at commit: a line added to a return later, in another transaction or by
-- direct SQL, no longer adds up to its header and is refused.
CREATE OR REPLACE FUNCTION pos01_check_return() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  h   record;
  rid integer;
  n   numeric;
  g   numeric;
  t   numeric;
BEGIN
  IF TG_TABLE_NAME = 'sale_returns' THEN
    rid := NEW.id;
  ELSE
    rid := NEW.return_id;
  END IF;
  SELECT id, goods_amount, tax_amount INTO h FROM sale_returns WHERE id = rid;
  SELECT count(*), coalesce(sum(goods_amount), 0), coalesce(sum(tax_amount), 0) INTO n, g, t FROM sale_return_lines WHERE return_id = h.id;
  IF n = 0 OR g <> h.goods_amount OR t <> h.tax_amount THEN
    RAISE EXCEPTION 'POS01: the return does not match its lines' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_pos01_check_return ON sale_returns;
CREATE CONSTRAINT TRIGGER trg_pos01_check_return AFTER INSERT ON sale_returns DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pos01_check_return();
DROP TRIGGER IF EXISTS trg_pos01_check_return_line ON sale_return_lines;
CREATE CONSTRAINT TRIGGER trg_pos01_check_return_line AFTER INSERT ON sale_return_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pos01_check_return();

-- POS-9 final. A return is reversed only on a completed sale, on its own sale, and only when no money has been returned since it
-- was recorded: money that really went back is not undone here (a refund entered by mistake is voided first, with evidence).
CREATE OR REPLACE FUNCTION pos01_guard_return_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s    record;
  r    record;
  due  numeric;
  back numeric;
BEGIN
  SELECT status INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
  SELECT sale_id, created_at INTO r FROM sale_returns WHERE id = NEW.return_id;
  IF r.sale_id IS DISTINCT FROM NEW.sale_id THEN
    RAISE EXCEPTION 'POS01: a return is reversed on its own sale' USING ERRCODE = '23514';
  END IF;
  IF s.status NOT IN ('COMPLETED', 'REFUNDED') THEN
    RAISE EXCEPTION 'POS01: a return is reversed while its sale is completed' USING ERRCODE = '23514';
  END IF;
  -- A sale refunded in full is reversed only when it took no money (nothing went back for the return).
  IF s.status = 'REFUNDED' AND EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = NEW.sale_id AND p.for_return AND p.status <> 'VOID') THEN
    RAISE EXCEPTION 'POS01: money went back for this refunded sale; a refund entered by mistake is voided first' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = NEW.sale_id AND p.for_return AND p.status <> 'VOID' AND p.created_at >= r.created_at) THEN
    RAISE EXCEPTION 'POS01: money was returned after this return was recorded; that money is not reversed here' USING ERRCODE = '23514';
  END IF;
  SELECT coalesce(sum(refund_due), 0) INTO due FROM sale_returns_live WHERE sale_id = NEW.sale_id AND id <> NEW.return_id;
  SELECT coalesce(sum(amount), 0) INTO back FROM payments WHERE sale_id = NEW.sale_id AND for_return AND status <> 'VOID';
  IF back > due THEN
    RAISE EXCEPTION 'POS01: more money was returned than the remaining returns owe' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_return_reversal BEFORE INSERT ON sale_return_reversals FOR EACH ROW EXECUTE FUNCTION pos01_guard_return_reversal();

-- POS-9 final. When a payment or a refund is voided, the sale it belongs to must be put in the state that is now true before the
-- work is committed: a completed sale stays fully paid (otherwise it is reopened) and a refunded sale stays fully refunded
-- (otherwise it is completed again). Checked at commit, so the sale can be changed after the entry in the same transaction.
CREATE OR REPLACE FUNCTION pos01_check_paid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s        record;
  seen     numeric;
  paid     numeric;
  returned numeric;
  taxback  numeric;
BEGIN
  SELECT status, total, tax_total INTO s FROM sales WHERE id = NEW.sale_id;
  IF s.status = 'COMPLETED' THEN
    SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status = 'VERIFIED'), 0)
           - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT' AND NOT p.for_return), 0)
      INTO seen
      FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = NEW.sale_id;
    IF seen < s.total THEN
      RAISE EXCEPTION 'POS01: a completed sale stays fully paid; when a payment is voided the sale is reopened' USING ERRCODE = '23514';
    END IF;
  ELSIF s.status = 'REFUNDED' THEN
    SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0),
           coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT'), 0),
           coalesce(sum(p.refund_tax_amount) FILTER (WHERE p.status = 'VERIFIED'), 0)
      INTO paid, returned, taxback
      FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = NEW.sale_id;
    IF paid - returned > 0 OR taxback <> s.tax_total THEN
      RAISE EXCEPTION 'POS01: a refunded sale stays fully refunded; when a refund is voided the sale is completed again' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_pos01_check_paid ON payments;
CREATE CONSTRAINT TRIGGER trg_pos01_check_paid AFTER UPDATE OF status ON payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'VOID' AND OLD.status IS DISTINCT FROM 'VOID') EXECUTE FUNCTION pos01_check_paid();

-- POS-9 final. When a reopened sale is cancelled its pieces have come back from the customer: they wait for inspection and
-- are never put straight back into stock.
CREATE OR REPLACE FUNCTION pos01_check_recovered() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM sale_lines l JOIN physical_inventory u ON u.id = l.physical_inventory_id
              WHERE l.sale_id = NEW.id AND u.status <> 'INSPECTION_REQUIRED') THEN
    RAISE EXCEPTION 'POS01: pieces recovered from a reopened sale wait for inspection' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_pos01_check_recovered ON sales;
CREATE CONSTRAINT TRIGGER trg_pos01_check_recovered AFTER UPDATE OF status ON sales DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'CANCELLED' AND OLD.status IS DISTINCT FROM 'CANCELLED' AND NEW.reopened_at IS NOT NULL) EXECUTE FUNCTION pos01_check_recovered();

-- A kept deposit is reversed from an open sale, or from a cancelled one (the money is then owed back to the customer).
CREATE OR REPLACE FUNCTION pos01_guard_forfeiture_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s record;
  f record;
BEGIN
  SELECT status INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
  SELECT sale_id, tax_review INTO f FROM deposit_forfeitures WHERE id = NEW.forfeiture_id;
  IF f.sale_id IS DISTINCT FROM NEW.sale_id THEN
    RAISE EXCEPTION 'POS01: a kept deposit is reversed on its own sale' USING ERRCODE = '23514';
  END IF;
  IF s.status NOT IN ('OPEN', 'CANCELLED') THEN
    RAISE EXCEPTION 'POS01: a kept deposit is reversed from a held or cancelled sale' USING ERRCODE = '23514';
  END IF;
  IF NEW.tax_review_at_reversal IS DISTINCT FROM f.tax_review THEN
    RAISE EXCEPTION 'POS01: the reversal states the tax review as it stands' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_forfeiture_reversal BEFORE INSERT ON deposit_forfeiture_reversals FOR EACH ROW EXECUTE FUNCTION pos01_guard_forfeiture_reversal();

-- The review of the tax after a reversal is recorded once, and only for a reversal of a deposit whose tax had been reviewed.
CREATE OR REPLACE FUNCTION pos01_guard_reversal_tax_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v record;
BEGIN
  SELECT sale_id, tax_review_at_reversal INTO v FROM deposit_forfeiture_reversals WHERE id = NEW.reversal_id;
  IF v.sale_id IS DISTINCT FROM NEW.sale_id THEN
    RAISE EXCEPTION 'POS01: the review belongs to the reversal''s own sale' USING ERRCODE = '23514';
  END IF;
  IF v.tax_review_at_reversal IS DISTINCT FROM 'REVIEWED' THEN
    RAISE EXCEPTION 'POS01: only a reversed deposit whose tax had been reviewed needs this review' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_reversal_tax_review BEFORE INSERT ON deposit_reversal_tax_reviews FOR EACH ROW EXECUTE FUNCTION pos01_guard_reversal_tax_review();

-- POS-9. A deposit is kept only from an open sale, and only money that was seen and has not gone back. Once written, a
-- forfeiture changes in one way only: the owner's review of its tax, recorded once.
CREATE OR REPLACE FUNCTION pos01_guard_forfeiture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  s record;
  available numeric;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT status INTO s FROM sales WHERE id = NEW.sale_id FOR NO KEY UPDATE;
    IF s.status IS DISTINCT FROM 'OPEN' THEN
      RAISE EXCEPTION 'POS01: a deposit is kept only from a held sale' USING ERRCODE = '23514';
    END IF;
    IF NEW.terms IS DISTINCT FROM 'NON_REFUNDABLE' AND NOT NEW.overrides_terms THEN
      RAISE EXCEPTION 'POS01: a deposit not recorded as non-refundable is kept only as the owner''s own decision' USING ERRCODE = '23514';
    END IF;
    IF NEW.tax_review <> 'PENDING' THEN
      RAISE EXCEPTION 'POS01: a forfeiture starts with its tax review pending' USING ERRCODE = '23514';
    END IF;
    SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status = 'VERIFIED'), 0)
           - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT'), 0)
      INTO available
      FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id WHERE p.sale_id = NEW.sale_id;
    available := available - (SELECT coalesce(sum(amount), 0) FROM deposit_forfeitures_live WHERE sale_id = NEW.sale_id);
    IF NEW.amount > available THEN
      RAISE EXCEPTION 'POS01: only verified money that has not gone back can be kept' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.tax_review <> 'PENDING'
     OR to_jsonb(NEW) - '{tax_review,tax_review_note,tax_adjustment,tax_reviewed_by,tax_reviewed_at}'::text[]
        IS DISTINCT FROM to_jsonb(OLD) - '{tax_review,tax_review_note,tax_adjustment,tax_reviewed_by,tax_reviewed_at}'::text[] THEN
    RAISE EXCEPTION 'POS01: a forfeiture is a permanent record; only its tax review is added, once' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_forfeiture BEFORE INSERT OR UPDATE ON deposit_forfeitures FOR EACH ROW EXECUTE FUNCTION pos01_guard_forfeiture();

-- POS-9. A refund receipt is for a verified refund of its own sale; a correction replaces a receipt of the same sale and
-- kind, once.
CREATE OR REPLACE FUNCTION pos01_guard_receipt_new() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  p record;
  o record;
BEGIN
  IF NEW.payment_id IS NOT NULL THEN
    SELECT sale_id, kind, status INTO p FROM payments WHERE id = NEW.payment_id;
    IF p.sale_id IS DISTINCT FROM NEW.sale_id OR p.kind <> 'REFUND' OR p.status <> 'VERIFIED' THEN
      RAISE EXCEPTION 'POS01: a refund receipt is for a refund of its own sale' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.corrects_receipt_id IS NOT NULL THEN
    SELECT sale_id, kind, payment_id INTO o FROM receipts WHERE id = NEW.corrects_receipt_id;
    IF o.sale_id IS DISTINCT FROM NEW.sale_id OR o.kind <> NEW.kind OR o.payment_id IS DISTINCT FROM NEW.payment_id THEN
      RAISE EXCEPTION 'POS01: a corrected receipt replaces a receipt of the same sale and kind' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_receipt_new BEFORE INSERT ON receipts FOR EACH ROW EXECUTE FUNCTION pos01_guard_receipt_new();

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

-- A written-off piece is a booked loss: it does not go back into stock while the write-off stands.
CREATE OR REPLACE FUNCTION pos01_guard_written_off() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM inventory_write_offs WHERE physical_inventory_id = OLD.id AND reversed_at IS NULL) THEN
    RAISE EXCEPTION 'POS01: unit % is written off; the owner reverses the write-off first', OLD.id USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER trg_pos01_guard_written_off BEFORE UPDATE OF status ON physical_inventory FOR EACH ROW
  WHEN (OLD.status IN ('DAMAGED', 'ARCHIVED') AND NEW.status NOT IN ('DAMAGED', 'ARCHIVED'))
  EXECUTE FUNCTION pos01_guard_written_off();

COMMIT;
