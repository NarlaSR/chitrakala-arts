-- Migration: ARCH-INV-10 customer pricing and quotes (decisions D2-M, D1-Q, D6-R)
-- Date: 2026-11-28
-- STATUS: written and tested on a scratch database only. NOT applied to staging or production.
--
-- ADDITIVE and BACKWARD COMPATIBLE:
--   * only adds nullable columns and CHECK constraints that accept NULL; nothing is dropped, rewritten or backfilled
--   * existing rows keep NULL in every new column, which the application reads as "legacy / no quote / ORDER"
--   * the application feature-detects these columns, so code can be deployed before or after this migration
--   * idempotent: re-running it is a no-op
--
-- PREREQUISITES (production): a verified database backup taken immediately before running this file, and
-- explicit owner approval. Run it inside the transaction below (it is already wrapped). Rollback: see
-- rollback_arch_inv10_customer_pricing.sql (drops the new columns; any quote data captured since is lost,
-- so take a backup first).
--
-- NO historical price, quote or order row is changed by this migration.

BEGIN;

-- D2-M: persisted base USD price per artwork size. NULL = "legacy": the application keeps deriving the
-- published price exactly as before (whole-dollar rule) until a size's INR price is explicitly edited,
-- or until an owner-approved reconciliation fills the column.
ALTER TABLE artwork_sizes
  ADD COLUMN IF NOT EXISTS price_usd NUMERIC(10,2);

-- D1-Q: exact quote shown to the customer, per request line and per request.
ALTER TABLE order_request_items
  ADD COLUMN IF NOT EXISTS quoted_currency   VARCHAR(3),
  ADD COLUMN IF NOT EXISTS quoted_unit_price NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS quoted_line_total NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS quote_country_code VARCHAR(2),
  ADD COLUMN IF NOT EXISTS quote_basis       VARCHAR(20),
  -- D6-R: what kind of inquiry this line is. NULL (historical rows) is treated as ORDER.
  ADD COLUMN IF NOT EXISTS inquiry_type      VARCHAR(20);

ALTER TABLE order_requests
  ADD COLUMN IF NOT EXISTS quote_country_code VARCHAR(2),
  ADD COLUMN IF NOT EXISTS quote_currency     VARCHAR(3),
  ADD COLUMN IF NOT EXISTS quote_total        NUMERIC(12,2);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_ori_quote_basis') THEN
    ALTER TABLE order_request_items
      ADD CONSTRAINT ck_ori_quote_basis
      CHECK (quote_basis IS NULL OR quote_basis IN ('INR_BASE', 'USD_BASE', 'USD_INTL_15'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_ori_quoted_currency') THEN
    ALTER TABLE order_request_items
      ADD CONSTRAINT ck_ori_quoted_currency
      CHECK (quoted_currency IS NULL OR quoted_currency IN ('INR', 'USD'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_ori_inquiry_type') THEN
    ALTER TABLE order_request_items
      ADD CONSTRAINT ck_ori_inquiry_type
      CHECK (inquiry_type IS NULL OR inquiry_type IN ('ORDER', 'AVAILABILITY'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_or_quote_currency') THEN
    ALTER TABLE order_requests
      ADD CONSTRAINT ck_or_quote_currency
      CHECK (quote_currency IS NULL OR quote_currency IN ('INR', 'USD'));
  END IF;
END $$;

COMMIT;
