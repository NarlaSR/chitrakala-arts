'use strict';
// ARCH-POS-01: the code must work before and after migrate_arch_pos01_sales.sql has been applied (CLAUDE.md rule 4).
// The migration is one transaction, so one of its tables stands for the whole of it. "Present" is remembered; "absent" is
// checked again after a short while, so applying the migration to a running server needs no restart.
const RECHECK_MS = 20000;

function createSalesProbe(pool) {
  let present = false;
  let checkedAt = 0;
  return async function salesAvailable() {
    if (present) return true;
    if (checkedAt && Date.now() - checkedAt < RECHECK_MS) return false;
    const r = await pool.query("SELECT to_regclass('public.sales_audit') IS NOT NULL AS present");
    checkedAt = Date.now();
    present = r.rows[0].present === true;
    return present;
  };
}

module.exports = { createSalesProbe };
