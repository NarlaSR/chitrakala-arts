-- Rollback for migrate_arch_pos01_sales.sql
--
-- NON-DESTRUCTIVE: it REFUSES to run, changing nothing, when any POS table holds a row. Once a sale, payment, tax setup
-- or any other record exists, the schema stays and problems are fixed forward. On empty tables it removes exactly what the
-- migration created. It never touches artworks, units, movements, shipments or order requests. Safe to run twice.
-- Do NOT run it merely to roll back application code: older code ignores these tables.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  t     text;
  found boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['tax_locations', 'tax_rates', 'sales', 'sale_lines', 'bank_transactions', 'payments', 'receipt_counters', 'receipts', 'tax_filings', 'tax_payments', 'tax_bank_confirmations', 'use_tax_items', 'finance_entries', 'sales_audit', 'payment_fee_rates', 'payment_approvals', 'pos_activation', 'sale_returns', 'sale_return_lines', 'deposit_forfeitures', 'sale_return_reversals', 'deposit_forfeiture_reversals', 'deposit_reversal_tax_reviews', 'cost_batches', 'unit_costs', 'inventory_write_offs', 'bank_imports', 'bank_matches', 'bank_match_items', 'bank_fee_adjustments'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %I IN ACCESS EXCLUSIVE MODE', t); -- nothing can be added between this check and the drop
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I)', t) INTO found;
      IF found THEN
        RAISE EXCEPTION 'POS01 rollback refused: % holds records. Nothing was changed.', t;
      END IF;
    END IF;
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS trg_pos01_guard_unit ON physical_inventory;
DROP TRIGGER IF EXISTS trg_pos01_guard_written_off ON physical_inventory;
DROP TRIGGER IF EXISTS trg_pos01_guard_order_request ON order_requests;

DROP TABLE IF EXISTS pos_activation;
DROP VIEW IF EXISTS deposit_forfeitures_live;
DROP VIEW IF EXISTS sale_return_lines_live;
DROP VIEW IF EXISTS sale_returns_live;
DROP TABLE IF EXISTS deposit_reversal_tax_reviews;
DROP TABLE IF EXISTS deposit_forfeiture_reversals;
DROP TABLE IF EXISTS sale_return_reversals;
DROP TABLE IF EXISTS deposit_forfeitures;
DROP TABLE IF EXISTS sale_return_lines;
DROP TABLE IF EXISTS sale_returns;
DROP TABLE IF EXISTS bank_fee_adjustments;
DROP TABLE IF EXISTS bank_match_items;
DROP TABLE IF EXISTS bank_matches;
DROP TABLE IF EXISTS sales_audit;
DROP TABLE IF EXISTS tax_bank_confirmations;
DROP TABLE IF EXISTS tax_payments;
DROP TABLE IF EXISTS use_tax_items;
DROP TABLE IF EXISTS finance_entries;
DROP TABLE IF EXISTS inventory_write_offs;
DROP TABLE IF EXISTS unit_costs;
DROP TABLE IF EXISTS cost_batches;
DROP TABLE IF EXISTS tax_filings;
DROP TABLE IF EXISTS receipts;
DROP TABLE IF EXISTS receipt_counters;
DROP TABLE IF EXISTS payment_approvals;
DROP TABLE IF EXISTS payment_fee_rates;
DROP TABLE IF EXISTS payments;
DROP TABLE IF EXISTS bank_transactions;
DROP TABLE IF EXISTS bank_imports;
DROP TABLE IF EXISTS sale_lines;
DROP FUNCTION IF EXISTS pos01_check_tax_basis(sales); -- takes a sales row, so it goes before the table
DROP TABLE IF EXISTS sales;
DROP TABLE IF EXISTS tax_rates;
DROP TABLE IF EXISTS tax_locations;

DROP FUNCTION IF EXISTS pos01_guard_unit();
DROP FUNCTION IF EXISTS pos01_guard_written_off();
DROP FUNCTION IF EXISTS pos01_guard_order_request();
DROP FUNCTION IF EXISTS pos01_request_is_us(INTEGER);
DROP FUNCTION IF EXISTS pos01_guard_bank_transaction();
DROP FUNCTION IF EXISTS pos01_guard_match_item();
DROP FUNCTION IF EXISTS pos01_guard_match();
DROP FUNCTION IF EXISTS pos01_guard_fee_adjustment();
DROP FUNCTION IF EXISTS pos01_check_match();
DROP FUNCTION IF EXISTS pos01_check_fee_reversal();
DROP FUNCTION IF EXISTS pos01_dispute(text);
DROP FUNCTION IF EXISTS pos01_explains(text, text, text, numeric, text, text, text);
DROP FUNCTION IF EXISTS pos01_guard_bank_import();
DROP FUNCTION IF EXISTS pos01_guard_imported_line();
DROP FUNCTION IF EXISTS pos01_guard_statement_fee();
DROP FUNCTION IF EXISTS pos01_after_unmatch();
DROP FUNCTION IF EXISTS pos01_sync_match(INTEGER);
DROP FUNCTION IF EXISTS pos01_guard_finance_entry();
DROP FUNCTION IF EXISTS pos01_guard_receipt_counter();
DROP FUNCTION IF EXISTS pos01_guard_receipt();
DROP FUNCTION IF EXISTS pos01_guard_receipt_new();
DROP FUNCTION IF EXISTS pos01_guard_reversal_tax_review();
DROP FUNCTION IF EXISTS pos01_guard_forfeiture_reversal();
DROP FUNCTION IF EXISTS pos01_guard_return_reversal();
DROP FUNCTION IF EXISTS pos01_guard_forfeiture();
DROP FUNCTION IF EXISTS pos01_check_paid();
DROP FUNCTION IF EXISTS pos01_check_recovered();
DROP FUNCTION IF EXISTS pos01_check_return();
DROP FUNCTION IF EXISTS pos01_guard_return_line();
DROP FUNCTION IF EXISTS pos01_guard_return();
DROP FUNCTION IF EXISTS pos01_guard_payment_approval();
DROP FUNCTION IF EXISTS pos01_guard_payment();
DROP FUNCTION IF EXISTS pos01_guard_sale_line();
DROP FUNCTION IF EXISTS pos01_guard_sale();
DROP FUNCTION IF EXISTS pos01_guard_tax_location();
DROP FUNCTION IF EXISTS pos01_guard_tax_rate();
DROP FUNCTION IF EXISTS pos01_guard_write_off();
DROP FUNCTION IF EXISTS pos01_guard_tax_filing();
DROP FUNCTION IF EXISTS pos01_guard_tax_payment();
DROP FUNCTION IF EXISTS pos01_guard_tax_confirmation();
DROP FUNCTION IF EXISTS pos01_guard_use_tax();
DROP FUNCTION IF EXISTS pos01_keep();

COMMIT;
