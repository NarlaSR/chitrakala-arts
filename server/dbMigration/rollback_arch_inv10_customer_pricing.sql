-- Rollback for migrate_arch_inv10_customer_pricing.sql
-- WARNING: this DROPS the new columns. Any persisted size USD prices, order quotes and inquiry types
-- captured after the migration are lost. Take a verified backup first. Historical rows that existed before the
-- migration are unaffected (they never had values in these columns).
-- After a rollback the application falls back to its legacy behaviour automatically (it feature-detects the columns).

BEGIN;

ALTER TABLE order_request_items DROP CONSTRAINT IF EXISTS ck_ori_quote_basis;
ALTER TABLE order_request_items DROP CONSTRAINT IF EXISTS ck_ori_quoted_currency;
ALTER TABLE order_request_items DROP CONSTRAINT IF EXISTS ck_ori_inquiry_type;
ALTER TABLE order_requests      DROP CONSTRAINT IF EXISTS ck_or_quote_currency;

ALTER TABLE order_request_items
  DROP COLUMN IF EXISTS quoted_currency,
  DROP COLUMN IF EXISTS quoted_unit_price,
  DROP COLUMN IF EXISTS quoted_line_total,
  DROP COLUMN IF EXISTS quote_country_code,
  DROP COLUMN IF EXISTS quote_basis,
  DROP COLUMN IF EXISTS inquiry_type;

ALTER TABLE order_requests
  DROP COLUMN IF EXISTS quote_country_code,
  DROP COLUMN IF EXISTS quote_currency,
  DROP COLUMN IF EXISTS quote_total;

ALTER TABLE artwork_sizes DROP COLUMN IF EXISTS price_usd;

COMMIT;
