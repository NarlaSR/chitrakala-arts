-- Rollback for migrate_arch_inv11_invoicing.sql
-- WARNING: this DROPS every ARCH-INV-11 table. All invoices, issued PDFs, attached documents, shipment expenses,
-- allocations, packing details, costing settings and their audit history are permanently lost. Take a verified backup
-- first. Do NOT run it merely to roll back application code: older code ignores these tables.
-- Shipments, physical inventory, movements, orders, artworks and prices are not touched.

BEGIN;

DROP TABLE IF EXISTS shipment_invoicing_audit;
DROP TABLE IF EXISTS shipment_documents;
DROP TABLE IF EXISTS shipment_invoice_numbers;
DROP TABLE IF EXISTS shipment_invoice_lines;
DROP TABLE IF EXISTS shipment_invoices;
DROP TABLE IF EXISTS expense_allocation_lines;
DROP TABLE IF EXISTS expense_allocation_runs;
DROP TABLE IF EXISTS shipment_expenses;
DROP TABLE IF EXISTS shipment_line_details;
DROP TABLE IF EXISTS shipment_costing;
DROP TABLE IF EXISTS invoicing_settings;

DROP FUNCTION IF EXISTS inv11_guard_invoice();
DROP FUNCTION IF EXISTS inv11_guard_invoice_line();
DROP FUNCTION IF EXISTS inv11_append_only();

COMMIT;
