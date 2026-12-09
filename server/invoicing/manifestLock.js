'use strict';
// ARCH-INV-11 B6: while a customs invoice is issued for a shipment, the shipment's manifest cannot change under it.
//
// An issued customs invoice states exactly the shipment's items, quantities and verified piece records. The shipment screens
// can still add an item (Draft, Ready to ship) or remove one (Draft) and the packing record can still be edited, so the
// server refuses those changes while the customs invoice is issued. Voiding the invoice (which keeps its number and PDF in
// the history) releases the lock; a corrected invoice is then issued as a revision of the same series.
//
// The check runs in the same transaction as the change, after the shipment's advisory lock that invoice issuing also takes,
// so an item cannot be added between an invoice's checks and its issue. It needs no migration: until the invoicing tables
// exist there is nothing to protect.
const LOCK_CLASS = 1111;

const lockShipment = (q, shipmentId) => q.query('SELECT pg_advisory_xact_lock($1, $2)', [LOCK_CLASS, shipmentId]);

// The issued customs invoice of a shipment, or null.
async function issuedCustomsInvoice(q, shipmentId) {
  const there = await q.query("SELECT to_regclass('public.shipment_invoices') IS NOT NULL AS present");
  if (!there.rows[0].present) return null;
  const r = await q.query(
    "SELECT id, invoice_number, revision FROM shipment_invoices WHERE shipment_id = $1 AND status = 'ISSUED' AND intended_use = 'CUSTOMS' ORDER BY id LIMIT 1",
    [shipmentId]
  );
  return r.rows[0] || null;
}

const lockedMessage = (invoice, change) => `This shipment has an issued customs invoice (number ${invoice.invoice_number}). `
  + `Its items, quantities and verified piece records are protected, so ${change} is refused. `
  + 'To change the shipment, void that customs invoice first (its number and PDF stay in the history), then issue the corrected invoice as a revision of it.';

module.exports = { LOCK_CLASS, lockShipment, issuedCustomsInvoice, lockedMessage };
