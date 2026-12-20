'use strict';
// ARCH-POS-01 (POS-8): the owner's explicit decision that sales are recorded here. Until then the older order screens
// work as they always did. From then on a US website request is fulfilled only through a sale, so nothing is handed over
// without its money being written down. Requests quoted for another country are not recorded here and keep the older way.
// The decision is permanent: the row cannot be changed or removed (database guard), so it never "switches back".
const { InvError } = require('../invoicing/validate');

// Requests that will need a sale once POS is active: confirmed, US (or unknown), and not on a sale yet.
const OPEN_US_REQUESTS_SQL = `
  SELECT count(*)::int AS n FROM order_requests o
   WHERE o.status = 'CONFIRMED'
     AND NOT EXISTS (SELECT 1 FROM sales s WHERE s.order_request_id = o.id AND s.status <> 'CANCELLED')
     AND pos01_request_is_us(o.id)`;

function createActivation(repo) {
  const { pool, transaction } = repo.core;
  const one = async (executor, sql, params = []) => (await executor.query(sql, params)).rows[0];

  async function status(executor = pool) {
    const row = await one(executor, 'SELECT activated_at, activated_by, note FROM pos_activation WHERE id = 1');
    const today = await repo.businessDate(executor);
    const ready = await one(executor,
      `SELECT EXISTS (SELECT 1 FROM tax_locations l JOIN tax_rates r ON r.tax_location_id = l.id
                       WHERE l.active AND r.effective_from <= $1 AND (r.effective_to IS NULL OR r.effective_to >= $1)) AS ok`, [today]);
    const open = await one(executor, OPEN_US_REQUESTS_SQL);
    return { active: !!row, ...(row || {}), tax_ready: ready.ok, open_us_requests: open.n };
  }

  // Owner only. Asking again once active changes nothing.
  async function activate({ note }, actor) {
    return transaction(async (c) => {
      // Fulfilments of requests take this lock shared (database guard); activation takes it first and holds it to the commit.
      await c.query("SELECT pg_advisory_xact_lock(hashtext('pos01_activation'))");
      const now = await status(c);
      if (now.active) return { created: false, ...now };
      if (!now.tax_ready) {
        throw new InvError(409, 'SETUP_INCOMPLETE', 'Set up a sales location with a tax rate in force today first. Sales cannot be recorded without one.');
      }
      // Two owners asking at once: the second finds the row already there and changes nothing.
      const made = await c.query('INSERT INTO pos_activation (id, activated_by, note) VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING RETURNING id', [actor.username, note]);
      if (!made.rowCount) return { created: false, ...(await status(c)) };
      await c.query(
        "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ('POS_ACTIVATED', NULL, 'pos', '1', $1, $2)",
        [JSON.stringify({ note, open_us_requests: now.open_us_requests }), actor.username]);
      return { created: true, ...(await status(c)) };
    });
  }

  return { status, activate };
}

module.exports = { createActivation };
