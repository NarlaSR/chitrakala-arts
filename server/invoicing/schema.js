'use strict';
// ARCH-INV-11: the code must work before and after migrate_arch_inv11_invoicing.sql has been applied (CLAUDE.md rule 4).
// The migration is one transaction, so its last table stands for the whole of it. "Present" is remembered; "absent" is
// checked again after a short while, so applying the migration to a running server needs no restart.
const RECHECK_MS = 20000;

function createSchemaProbe(pool) {
  let present = false;
  let checkedAt = 0;
  return async function invoicingAvailable() {
    if (present) return true;
    if (checkedAt && Date.now() - checkedAt < RECHECK_MS) return false;
    const r = await pool.query("SELECT to_regclass('public.shipment_invoicing_audit') IS NOT NULL AS present");
    checkedAt = Date.now();
    present = r.rows[0].present === true;
    return present;
  };
}

module.exports = { createSchemaProbe };
