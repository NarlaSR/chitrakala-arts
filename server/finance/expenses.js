'use strict';
// ARCH-POS-01 (POS-10): money spent, as the owner records it. Nothing here pays anyone. An entry is never changed: a
// mistake is cancelled by a reversing entry on the same date, and the right entry is made again.
const crypto = require('node:crypto');
const { InvError } = require('../invoicing/validate');
const { stable } = require('./capture');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');

const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const first = async (q, sql, params) => (await rowsOf(q, sql, params))[0];
const fingerprint = (value) => crypto.createHash('sha256').update(stable(value)).digest('hex');
const spaced = (column) => `upper(regexp_replace(coalesce(${column}, ''), '\\s', '', 'g'))`;

// Operating expenses that look like a cost already recorded on a shipment, whichever of the two was entered first. A
// reason given for a repeat means the owner has said it is a different payment.
async function shipmentTwins(q, from, to) {
  const [present] = (await q.query("SELECT to_regclass('public.shipment_expenses') IS NOT NULL AS present")).rows;
  if (!present.present) return [];
  return (await q.query(
    `SELECT DISTINCT ON (e.id) e.id, e.entry_date::text AS expense_date, e.description, e.original_amount, e.original_currency, x.shipment_id
       FROM finance_entries e JOIN shipment_expenses x ON x.status = 'ACTIVE' AND x.currency = e.original_currency AND x.amount = e.original_amount
        AND ((${spaced('e.reference')} <> '' AND ${spaced('x.reference')} = ${spaced('e.reference')}) OR x.payment_date = e.entry_date)
      WHERE e.kind = 'EXPENSE' AND e.nature = 'OPERATING' AND e.reverses_id IS NULL AND e.duplicate_reason IS NULL
        AND e.entry_date BETWEEN $1 AND $2 AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
      ORDER BY e.id, x.id`, [from, to])).rows;
}

// The sale whose payment already carries this processing fee: the same amount with the same reference or on the same day,
// or, for a processing charge, the total of the fees of that month or the one before (a statement total), or of one batch
// or day of an imported card report whose sales are matched to payments (POS-11).
const PAID_DAY = `(p.received_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')`;
const feeOf = (usd, day, reference, category) => `
  SELECT sale_id FROM (
    SELECT p.sale_id, 0 AS rank FROM payments p WHERE p.status <> 'VOID' AND coalesce(p.fee_amount, p.fee_estimated) = ${usd}
       AND ((${spaced(reference)} <> '' AND ${spaced('p.reference')} = ${spaced(reference)}) OR ${PAID_DAY}::date = ${day})
    UNION ALL
    SELECT max(p.sale_id), 1 FROM payments p WHERE ${category} = 'PAYMENT_PROCESSING' AND p.status <> 'VOID'
       AND date_trunc('month', ${PAID_DAY}) IN (date_trunc('month', ${day}::timestamp), date_trunc('month', ${day}::timestamp) - interval '1 month')
     GROUP BY date_trunc('month', ${PAID_DAY}) HAVING sum(coalesce(p.fee_amount, p.fee_estimated)) = ${usd}
    UNION ALL
    SELECT matched.sale_id, 2 FROM (
      SELECT coalesce(b.batch_ref, b.txn_date::text) AS batch, p.sale_id FROM bank_transactions b
        JOIN bank_match_items i ON i.bank_transaction_id = b.id AND i.face = 'GROSS'
        JOIN bank_matches m ON m.id = i.match_id AND m.reversed_at IS NULL AND m.kind = 'RECORDS'
        JOIN bank_match_items r ON r.match_id = m.id AND r.payment_id IS NOT NULL
        JOIN payments p ON p.id = r.payment_id
       WHERE ${category} = 'PAYMENT_PROCESSING' AND b.source = 'CHASE' AND b.line_type IN ('SALE', 'REFUND')
         AND b.txn_date BETWEEN ${day} - 40 AND ${day} + 5) matched
     WHERE (SELECT sum(x.fee_amount) FROM bank_transactions x WHERE x.source = 'CHASE' AND x.line_type IN ('SALE', 'REFUND') AND x.status <> 'EXCLUDED'
               AND coalesce(x.batch_ref, x.txn_date::text) = matched.batch) = ${usd}
  ) fees ORDER BY rank LIMIT 1`;

async function paymentFeeTwins(q, from, to) {
  return (await q.query(
    `SELECT e.id, e.entry_date::text AS expense_date, e.description, e.original_amount, e.original_currency, f.sale_id
       FROM finance_entries e
       JOIN LATERAL (${feeOf('e.amount', 'e.entry_date', 'e.reference', 'e.category')}) f ON true
      WHERE e.kind = 'EXPENSE' AND e.nature = 'OPERATING' AND e.reverses_id IS NULL AND e.duplicate_reason IS NULL
        AND e.entry_date BETWEEN $1 AND $2 AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
      ORDER BY e.id`, [from, to])).rows;
}

// POS-12: money paid to the state for a filed period is no expense. Typed as one, it would reduce the profit.
const TAX_PAID_TWIN = (amount, day, reference) => `SELECT t.id FROM tax_payments t WHERE t.reversed_at IS NULL AND (t.amount = ${amount} OR t.total_paid = ${amount})
    AND (t.paid_on = ${day} OR (${spaced(reference)} <> '' AND ${spaced('t.reference')} = ${spaced(reference)})) LIMIT 1`;

async function taxPaymentTwins(q, from, to) {
  return (await q.query(
    `SELECT e.id, e.entry_date::text AS expense_date, e.description, e.original_amount, e.original_currency
       FROM finance_entries e
      WHERE e.kind = 'EXPENSE' AND e.nature = 'OPERATING' AND e.reverses_id IS NULL AND e.duplicate_reason IS NULL
        AND e.entry_date BETWEEN $1 AND $2 AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
        AND EXISTS (${TAX_PAID_TWIN('e.amount', 'e.entry_date', 'e.reference')}) ORDER BY e.id`, [from, to])).rows;
}

// Operating expenses that may already be counted somewhere else: on a shipment, on a payment or as tax paid.
async function doubleCounts(q, from, to) {
  const found = new Map();
  for (const e of await shipmentTwins(q, from, to)) found.set(e.id, { ...e, kind: 'SHIPMENT' });
  for (const e of await taxPaymentTwins(q, from, to)) if (!found.has(e.id)) found.set(e.id, { ...e, kind: 'TAX_PAYMENT' });
  for (const e of await paymentFeeTwins(q, from, to)) if (!found.has(e.id)) found.set(e.id, { ...e, kind: 'PAYMENT_FEE' });
  return [...found.values()].sort((a, b) => a.id - b.id);
}

const COLUMNS = `e.id, e.entry_date::text AS expense_date, e.nature, e.category, e.description, e.vendor, e.reference, e.paid_from,
  e.original_amount, e.original_currency, e.amount AS usd, e.fx_rate, e.fx_date::text AS fx_date, e.fx_source, e.duplicate_reason,
  e.reverses_id, e.created_at, e.created_by, e.bank_transaction_id IS NOT NULL AS bank_matched,
  r.id AS reversed_by_id, r.description AS reversal_reason`;

function createExpenseRepository(core, pool) {
  const { transaction } = core;
  const audit = (q, action, id, actor, details) => q.query(
    "INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, NULL, 'expense', $2, $3, $4)",
    [action, String(id), JSON.stringify(details), actor.username]);
  const one = (q, id) => first(q, `SELECT ${COLUMNS} FROM finance_entries e LEFT JOIN finance_entries r ON r.reverses_id = e.id WHERE e.id = $1 AND e.kind = 'EXPENSE'`, [id]);

  async function repeated(q, clientRequestId, hash) {
    const found = await first(q, 'SELECT id, request_hash FROM finance_entries WHERE client_request_id = $1', [clientRequestId]);
    if (!found) return null;
    if (found.request_hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for something different.');
    return { created: false, expense: await one(q, found.id) };
  }

  // Two different requests for the same real payment, at the same moment or days apart, are caught here. They are
  // serialised on the amount, so the second sees the first.
  async function checkDuplicates(q, x, { except = null } = {}) {
    await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`pos10-expense:${x.currency}:${x.original}`]);
    if (x.duplicate_reason) return;
    const same = await first(q,
      `SELECT e.id FROM finance_entries e
        WHERE e.kind = 'EXPENSE' AND e.reverses_id IS NULL AND e.original_currency = $1 AND e.original_amount = $2 AND e.id <> $6
          AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id)
          AND ((${spaced('$3::text')} <> '' AND ${spaced('e.reference')} = ${spaced('$3::text')})
               OR (e.entry_date = $4 AND lower(btrim(coalesce(e.vendor, ''))) = lower(btrim(coalesce($5::text, '')))))
        LIMIT 1`, [x.currency, x.original, x.reference, x.entry_date, x.vendor, except || 0]);
    if (same) {
      refuse(409, 'DUPLICATE_EXPENSE', 'An expense with this amount and the same reference, or the same date and payee, is already recorded. If it really was paid twice, say why.', { existing_id: same.id });
    }
    if (x.nature !== 'OPERATING') return;
    if (x.usd !== null && await first(q, TAX_PAID_TWIN('$1::numeric', '$2::date', '$3::text'), [x.usd, x.entry_date, x.reference])) {
      refuse(409, 'ALREADY_TAX_PAYMENT', 'This looks like tax paid to the state that is already recorded with its filing. It is not an expense. If it is a different payment, say why.');
    }
    // A fee recorded on a payment is counted with the payment.
    const fee = x.usd === null ? null : await first(q, feeOf('$1::numeric', '$2::date', '$3::text', '$4::text'), [x.usd, x.entry_date, x.reference, x.category]);
    if (fee) {
      refuse(409, 'ALREADY_PAYMENT_FEE', 'This looks like a processing fee already recorded on a payment, which is counted with the payment. Recording it here as well would count it twice. If it is a different charge, say why.',
        { sale_id: fee.sale_id });
    }
    // Freight, customs and the like of a shipment are already in the cost of its pieces, or, for a cancelled shipment,
    // counted as its loss.
    const present = await first(q, "SELECT to_regclass('public.shipment_expenses') IS NOT NULL AS present", []);
    if (!present.present) return;
    const shipment = await first(q,
      `SELECT x.shipment_id, x.category, s.status = 'CANCELLED' AS cancelled FROM shipment_expenses x JOIN shipments s ON s.id = x.shipment_id
        WHERE x.status = 'ACTIVE' AND x.currency = $1 AND x.amount = $2
          AND ((${spaced('$3::text')} <> '' AND ${spaced('x.reference')} = ${spaced('$3::text')}) OR x.payment_date = $4) LIMIT 1`,
      [x.currency, x.original, x.reference, x.entry_date]);
    if (shipment) {
      refuse(409, 'ALREADY_SHIPMENT_COST', `This looks like a cost already recorded on a shipment, which ${shipment.cancelled ? 'is counted as a cost of that cancelled shipment' : 'reaches profit through the cost of its pieces'}. Recording it here as well would count it twice. If it is a different payment, say why.`,
        { shipment_id: shipment.shipment_id, category: shipment.category });
    }
  }

  const insert = async (q, x, { requestId, hash, actor }) => (await first(q,
    `INSERT INTO finance_entries (kind, entry_date, amount, nature, category, original_amount, original_currency, fx_rate, fx_date, fx_source,
                                  description, vendor, reference, paid_from, duplicate_reason, client_request_id, request_hash, created_by)
     VALUES ('EXPENSE', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
    [x.entry_date, x.usd, x.nature, x.category, x.original, x.currency, x.fx.rate, x.fx.date, x.fx.source, x.description, x.vendor,
      x.reference, x.paid_from, x.duplicate_reason, requestId, hash, actor.username])).id;

  async function add(x, actor) {
    const hash = fingerprint({ ...x, client_request_id: null });
    const earlier = await repeated(pool, x.client_request_id, hash);
    if (earlier) return earlier;
    try {
      return await transaction(async (c) => {
        await checkDuplicates(c, x).catch(async (error) => {
          // The same request, sent twice at once, finds what the first one made rather than calling it a duplicate.
          const made = await repeated(c, x.client_request_id, hash);
          if (made) throw Object.assign(error, { made });
          throw error;
        });
        const again = await repeated(c, x.client_request_id, hash);
        if (again) return again;
        const id = await insert(c, x, { requestId: x.client_request_id, hash, actor });
        await audit(c, 'EXPENSE_RECORDED', id, actor, { nature: x.nature, category: x.category, amount: x.original, currency: x.currency, usd: x.usd,
          ...(x.duplicate_reason ? { duplicate_reason: x.duplicate_reason } : {}) });
        return { created: true, expense: await one(c, id) };
      });
    } catch (error) {
      if (error.made) return error.made;
      if (error.code === '23505' && error.constraint === 'uq_finance_entries_request') return repeated(pool, x.client_request_id, hash);
      throw error;
    }
  }

  // The reversing entry: the same money with the opposite sign, on the same date.
  async function reverseIn(c, original, { requestId, hash, reason, actor }) {
    if (original.reverses_id) refuse(409, 'IS_REVERSAL', 'A reversing entry is not itself reversed. Record the expense again.');
    if (original.reversed_by_id) refuse(409, 'ALREADY_REVERSED', 'This entry is already reversed.');
    if (original.bank_matched) refuse(409, 'EXPENSE_RECONCILED', 'This expense is matched to a bank transaction. Undo the match before correcting it.');
    const { id } = await first(c,
      `INSERT INTO finance_entries (kind, entry_date, amount, nature, category, original_amount, original_currency, fx_rate, fx_date, fx_source,
                                    description, vendor, reference, paid_from, reverses_id, client_request_id, request_hash, created_by)
       SELECT kind, entry_date, -amount, nature, category, -original_amount, original_currency, fx_rate, fx_date, fx_source,
              $2, vendor, reference, paid_from, id, $3, $4, $5 FROM finance_entries WHERE id = $1 RETURNING id`,
      [original.id, reason.slice(0, 500), requestId, hash, actor.username]);
    await audit(c, 'EXPENSE_REVERSED', original.id, actor, { reversal_id: id, reason });
    return id;
  }

  async function lockEntry(c, id) {
    await c.query("SELECT id FROM finance_entries WHERE id = $1 AND kind = 'EXPENSE' FOR UPDATE", [id]);
    const found = await one(c, id);
    if (!found) refuse(404, 'EXPENSE_NOT_FOUND', 'Expense not found.');
    return found;
  }

  async function reverse(id, input, actor) {
    const hash = fingerprint({ reverse: id, reason: input.reason });
    return transaction(async (c) => {
      const original = await lockEntry(c, id);
      const again = await repeated(c, input.client_request_id, hash);
      if (again) return again;
      const made = await reverseIn(c, original, { requestId: input.client_request_id, hash, reason: input.reason, actor });
      return { created: true, expense: await one(c, made) };
    });
  }

  // A correction: the wrong entry reversed and the right one recorded, together or not at all.
  async function correct(id, x, reason, actor) {
    const hash = fingerprint({ correct: id, reason, ...x, client_request_id: null });
    const undoId = `undo.${crypto.createHash('sha256').update(x.client_request_id).digest('hex').slice(0, 40)}`;
    return transaction(async (c) => {
      const original = await lockEntry(c, id);
      const again = await repeated(c, x.client_request_id, hash);
      if (again) return again;
      await reverseIn(c, original, { requestId: undoId, hash, reason, actor });
      await checkDuplicates(c, x, { except: id });
      const made = await insert(c, x, { requestId: x.client_request_id, hash, actor });
      await audit(c, 'EXPENSE_CORRECTED', id, actor, { replaced_by: made, reason, usd: x.usd });
      return { created: true, expense: await one(c, made) };
    });
  }

  const list = ({ from, to }) => rowsOf(pool,
    `SELECT ${COLUMNS} FROM finance_entries e LEFT JOIN finance_entries r ON r.reverses_id = e.id
      WHERE e.kind = 'EXPENSE' AND e.reverses_id IS NULL AND e.entry_date BETWEEN $1 AND $2 ORDER BY e.entry_date DESC, e.id DESC LIMIT 1000`, [from, to]);

  return { add, reverse, correct, list };
}

module.exports = { doubleCounts, createExpenseRepository };
