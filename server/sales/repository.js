'use strict';
// ARCH-POS-01 (POS-3): the sales core. One database transaction per action; rows are locked in the order
// sales -> order_requests (website sales only) -> physical_inventory (ascending id). Repeating a request returns the first result.
// The database guards (migrate_arch_pos01_sales.sql) enforce the same rules; the checks here give readable answers.
const crypto = require('node:crypto');
const { InvError } = require('../invoicing/validate');
const { toMinor, fromMinor } = require('../invoicing/money');
const { totals, taxedByRate, net } = require('./totals');
const { MAX_PERCENT, toPercent } = require('./tax');
const { captureCosts, refuseWrittenOff } = require('../finance/capture');
const { statusWords } = require('../statusWords');

const BUSINESS_TIME_ZONE = 'America/New_York';
// Why the accountant has to look at a finished sale. `s` needs channel, tax_location_id, county_code and rate_accepted.
const RATE_ACCEPTED = "EXISTS (SELECT 1 FROM sales_audit a WHERE a.sale_id = s.id AND a.action = 'TAX_RATE_CHANGE_ACCEPTED')";
const { estimateFee } = require('./fees');
const { commit } = require('../dbCommit');
const RATE_APPLIED = "EXISTS (SELECT 1 FROM sales_audit a WHERE a.sale_id = s.id AND a.action = 'SALE_REPRICED')";
const taxFlags = (s) => [
  s.channel === 'HISTORICAL' && !s.tax_location_id && 'MISSING_LOCATION',
  s.channel === 'HISTORICAL' && s.tax_location_id && !s.county_code && 'MISSING_COUNTY',
  s.rate_accepted && 'RATE_CHANGED_ACCEPTED',
  s.rate_applied && 'RATE_CHANGE_APPLIED',
].filter(Boolean);
const refuse = (status, code, message, extra) => { throw new InvError(status, code, message, extra); };
// Discounts, price changes and exemptions are the owner's alone. The role is the one in the users table, not the request.
const isOwner = (actor) => actor.role === 'admin';
const saleIs = (status) => ({ CANCELLED: 'has been cancelled', COMPLETED: 'is already completed', OPEN: 'is held', DRAFT: 'is not held yet' }[status] || `is ${statusWords(status)}`);
// The lines a sale shows: those on it, those returned, and for a cancelled sale those it had when it was cancelled. A
// cancelled line stays inactive, so it holds no piece; lines replaced by an edit of the draft are older and stay hidden.
// (All lines written together carry the same time.) `l` is the line and `s` its sale.
const SHOWN_LINES = `(l.active OR l.returned_at IS NOT NULL OR (s.status = 'CANCELLED'
  AND l.created_at = (SELECT max(x.created_at) FROM sale_lines x WHERE x.sale_id = l.sale_id)))`;

// A stored line carrying a price or wording only the owner could have given it.
const ownerPriced = (l) => toMinor(l.discount_amount) > 0 || (l.list_price !== null && l.unit_price !== l.list_price)
  || l.line_type === 'CUSTOM' || (l.line_type === 'DELIVERY' && l.title !== 'Delivery')
  || ((l.line_type === 'UNIT' || l.line_type === 'MADE_TO_ORDER') && l.list_price === null);

// What the audit history keeps of each discount. A draft's lines are rewritten on every change, so the line itself does
// not show what was given before.
const givenDiscounts = (lines) => lines.filter((l) => l.discountMinor > 0).map((l) => ({ line: l.title, amount: fromMinor(l.discountMinor), reason: l.discountReason }));

function createRepository(pool, db) {
  async function transaction(work) {
    const client = await pool.connect();
    // A connection lost mid-transaction must fail this request, not the server process.
    const lost = () => {};
    client.on('error', lost);
    let broken;
    try {
      await client.query('BEGIN');
      const out = await work(client);
      await commit(client);
      return out;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (rollbackError) { broken = rollbackError; }
      throw error;
    } finally {
      client.removeListener('error', lost);
      client.release(broken);
    }
  }

  const rows = async (executor, sql, params) => (await executor.query(sql, params)).rows;
  const first = async (executor, sql, params) => (await rows(executor, sql, params))[0];
  const audit = (executor, action, saleId, actor, details) => executor.query(
    'INSERT INTO sales_audit (action, sale_id, entity, entity_id, details, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [action, saleId, 'sale', String(saleId), details ? JSON.stringify(details) : null, actor.username]);
  const businessDate = async (executor) => (await first(executor, `SELECT (now() AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text AS d`)).d;

  // ─── reading ───────────────────────────────────────────────────────────
  // Money received for the sale, and money received beyond it that is still owed back.
  async function money(executor, saleId) {
    const m = await first(executor,
      `SELECT coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0) AS recorded,
              coalesce(sum(p.amount) FILTER (WHERE p.kind = 'PAYMENT' AND p.status = 'VERIFIED'), 0) AS verified,
              coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status <> 'VOID' AND o.kind = 'PAYMENT'), 0) AS refunded,
              coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'PAYMENT'), 0) AS returned,
              coalesce(sum(p.amount) FILTER (WHERE p.kind = 'OVERPAYMENT' AND p.status <> 'VOID'), 0)
                - coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND o.kind = 'OVERPAYMENT'), 0) AS extra,
              -- POS-9: money returned for goods taken back (back), what the returns owe (due, and the tax inside it), the tax
              -- already refunded, and deposit kept by the owner.
              coalesce(sum(p.amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED' AND p.for_return), 0) AS back,
              coalesce(sum(p.refund_tax_amount) FILTER (WHERE p.kind = 'REFUND' AND p.status = 'VERIFIED'), 0) AS tax_back,
              (SELECT coalesce(sum(r.refund_due), 0) FROM sale_returns_live r WHERE r.sale_id = $1) AS due,
              (SELECT coalesce(sum(r.tax_amount), 0) FROM sale_returns_live r WHERE r.sale_id = $1) AS tax_due,
              (SELECT coalesce(sum(f.amount), 0) FROM deposit_forfeitures_live f WHERE f.sale_id = $1) AS forfeited
         FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
        WHERE p.sale_id = $1`, [saleId]);
    return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, toMinor(v)]));
  }

  // POS-9: whether the customer's money ever covered the whole sale, read in the order it was entered. An entry voided as a
  // mistake never happened; money given back afterwards does not take the fact away. A held sale can take a new tax rate,
  // so the money is measured against the total that was in force while it was there.
  async function paidInFullOnce(executor, saleId, totalMinor) {
    const earlier = await rows(executor,
      `SELECT a.details->'before'->>'total' AS total,
              coalesce((a.details->>'last_payment_id')::int, (SELECT max(p.id) FROM payments p WHERE p.sale_id = a.sale_id AND p.created_at <= a.created_at), 0) AS upto
         FROM sales_audit a WHERE a.sale_id = $1 AND a.action = 'SALE_REPRICED' ORDER BY a.id`, [saleId]);
    const history = await rows(executor,
      `SELECT p.id, sum(CASE WHEN p.kind = 'PAYMENT' AND p.status = 'VERIFIED' THEN p.amount
                             WHEN p.kind = 'REFUND' AND o.kind = 'PAYMENT' THEN -p.amount ELSE 0 END) OVER (ORDER BY p.id) AS held
         FROM payments p LEFT JOIN payments o ON o.id = p.refunds_payment_id
        WHERE p.sale_id = $1 AND p.status <> 'VOID' ORDER BY p.id`, [saleId]);
    let from = 0;
    for (const period of [...earlier.map((e) => ({ upto: e.upto, total: toMinor(e.total) })), { upto: Infinity, total: totalMinor }]) {
      // The money held at a rate change counts against the old total and the new one, so the boundary is in both periods.
      const atStart = history.filter((h) => h.id <= from).pop();
      const within = history.filter((h) => h.id > from && h.id <= period.upto);
      if (period.total > 0 && [atStart, ...within].some((h) => h && Math.round(Number(h.held) * 100) >= period.total)) return true;
      from = period.upto;
    }
    return false;
  }

  // POS-9: whether money was ever entered on a sale, and from when. An entry voided with only a reason still counts: only
  // one shown never to have arrived (the confirmation and evidence on the void) is as if it was never there. Otherwise terms
  // could be written down "before payment" by voiding the payment and entering it again.
  async function enteredMoney(executor, saleId) {
    return (await rows(executor,
      `SELECT count(*) > 0 AS any, min((p.received_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date)::text AS day, min(p.created_at) AS entered
         FROM payments p
        WHERE p.sale_id = $1 AND p.kind IN ('PAYMENT', 'OVERPAYMENT') AND (p.status <> 'VOID' OR NOT EXISTS (
              SELECT 1 FROM sales_audit a WHERE a.sale_id = p.sale_id AND a.action = 'PAYMENT_VOIDED'
                 AND a.details->>'confirmed_no_money_moved' = 'true' AND a.details->'payment_ids' @> to_jsonb(p.id)))`, [saleId]))[0];
  }

  // True when the terms were agreed after the first money was taken, or written down after it (or not dated at all): they then
  // do not stand as terms agreed before payment. An earlier "agreed on" day typed afterwards does not change that. "Written
  // down after it" covers both money entered before the terms and money entered later as received on an earlier day.
  async function agreedAfterPayment(executor, s) {
    if (!s.deposit_terms_agreed_on) return true;
    const money = await enteredMoney(executor, s.id);
    if (!money.any) return false;
    const r = await first(executor, `SELECT deposit_terms_agreed_on::text AS agreed, deposit_terms_at AS recorded, (deposit_terms_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date::text AS recorded_day FROM sales WHERE id = $1`, [s.id]);
    return r.agreed > money.day || r.recorded_day > money.day || new Date(r.recorded) > new Date(money.entered);
  }

  const activeLines = (executor, saleId) => rows(executor, 'SELECT * FROM sale_lines WHERE sale_id = $1 AND active ORDER BY line_no', [saleId]);

  // Whether the tax shown is final, an estimate, or missing because nothing is set up (then 0.00 does not mean "no tax").
  async function taxStatus(executor, s) {
    if (s.channel === 'HISTORICAL') return 'AS_COLLECTED';
    if (s.tax_rate_id) return 'FIXED';
    if (s.status !== 'DRAFT') return null;
    const place = s.tax_location_id ? await first(executor, 'SELECT active FROM tax_locations WHERE id = $1', [s.tax_location_id]) : null;
    return place && place.active && await rateOn(executor, s.tax_location_id, await businessDate(executor)) ? 'ESTIMATE' : 'NOT_CONFIGURED';
  }

  // The rate in force today differs from the one a held sale was fixed at (or none is). Nothing is recalculated:
  // which day's rate is legally due is not yet confirmed by the accountant, so the owner decides before completion.
  async function rateChange(executor, s) {
    if (!s.tax_rate_id || toMinor(s.taxable_total) === 0) return null;
    const now = await rateOn(executor, s.tax_location_id, await businessDate(executor));
    if (now && now.state_rate === s.state_rate && now.local_rate === s.local_rate) return null;
    const percents = (r) => ({ state_rate_percent: toPercent(r.state_rate), local_rate_percent: toPercent(r.local_rate) });
    return { held: percents(s), current: now ? percents(now) : null };
  }

  // Finished sales the accountant has to look at before they can be reported.
  async function reconciliation() {
    const found = await rows(pool,
      `SELECT * FROM (SELECT s.id, s.channel, s.sale_date::text AS sale_date, s.total, s.tax_total, s.tax_location_id, s.county_code,
                              ${RATE_ACCEPTED} AS rate_accepted, ${RATE_APPLIED} AS rate_applied
                         FROM sales s WHERE s.status IN ('COMPLETED', 'REFUNDED')) f
        WHERE rate_accepted OR rate_applied OR (channel = 'HISTORICAL' AND (tax_location_id IS NULL OR county_code IS NULL))
        ORDER BY sale_date DESC, id DESC`);
    return found.map((s) => ({ id: s.id, channel: s.channel, sale_date: s.sale_date, total: s.total, tax_total: s.tax_total, reasons: taxFlags(s) }));
  }

  // What a screen is given. Cost fields are never included.
  // A website sale is completed only when someone says the artwork was handed over: made to order or delivered.
  const fulfilmentNeeded = (s, lines) => {
    if (!s.order_request_id) return null;
    const madeToOrder = lines.some((l) => l.line_type === 'MADE_TO_ORDER');
    const delivered = lines.some((l) => l.line_type === 'DELIVERY') || !!s.ship_to_state;
    return madeToOrder || delivered ? { made_to_order: madeToOrder, delivered } : null;
  };
  // What was left out of the request and why, and what became of the pieces it held: read from the audit, which only grows.
  async function requestRecord(executor, s) {
    const conv = await first(executor, "SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'REQUEST_CONVERTED' ORDER BY id LIMIT 1", [s.id]);
    const end = await first(executor,
      "SELECT action, details, created_by FROM sales_audit WHERE sale_id = $1 AND action IN ('REQUEST_FULFILLED', 'REQUEST_PART_FULFILLED', 'REQUEST_REMAINDER_CLOSED') ORDER BY id DESC LIMIT 1", [s.id]);
    const request = await first(executor, 'SELECT status FROM order_requests WHERE id = $1', [s.order_request_id]);
    const details = (conv && conv.details) || {};
    // A sale that kept a piece may have a follow-on sale for it; a follow-on points back at the sale it continues.
    const followOns = await rows(executor,
      `SELECT a.sale_id AS id, s.status FROM sales_audit a JOIN sales s ON s.id = a.sale_id
        WHERE a.action = 'REQUEST_CONVERTED' AND (a.details->>'follow_on_of')::bigint = $1 AND s.status <> 'CANCELLED' ORDER BY a.sale_id`, [s.id]);
    return {
      request_status: request ? request.status : null,
      follow_on_of: details.follow_on_of || null,
      follow_on_sales: followOns,
      exclusions: details.exclusions || [],
      reserved_decisions: details.reserved_decisions || [],
      outcome: !end ? null : end.action === 'REQUEST_FULFILLED' ? 'FULFILLED' : end.action === 'REQUEST_PART_FULFILLED' ? 'PART_SOLD' : 'CLOSED',
      kept: end && end.action === 'REQUEST_PART_FULFILLED' ? end.details.kept : [],
      closed_note: end && end.action === 'REQUEST_REMAINDER_CLOSED' ? end.details.note : null,
    };
  }

  async function view(executor, saleId) {
    const s = await first(executor, `SELECT *, sale_date::text AS sale_day, tax_date::text AS tax_day, ${RATE_ACCEPTED} AS rate_accepted, ${RATE_APPLIED} AS rate_applied FROM sales s WHERE id = $1`, [saleId]);
    if (!s) refuse(404, 'SALE_NOT_FOUND', 'Sale not found.');
    const lines = await rows(executor,
      `SELECT l.id, l.line_no, l.line_type, l.physical_inventory_id, l.artwork_id, l.artwork_size_id, l.sku, l.title, l.size_label, l.quantity,
              l.list_price, l.unit_price, l.discount_amount, l.discount_reason, l.taxable, l.tax_amount, l.line_total, l.returned_at,
              l.order_request_item_id, l.was_reserved_by_request, l.return_reason,
              coalesce((SELECT sum(r.quantity) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0)::int AS returned_quantity,
              coalesce((SELECT sum(r.goods_amount) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0) AS returned_goods,
              coalesce((SELECT sum(r.tax_amount) FROM sale_return_lines_live r WHERE r.sale_line_id = l.id), 0) AS returned_tax,
              (SELECT u.status FROM physical_inventory u WHERE u.id = l.physical_inventory_id) AS unit_status
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE l.sale_id = $1 AND ${SHOWN_LINES} ORDER BY l.line_no`, [saleId]);
    const paymentRows = (await rows(executor,
      `SELECT coalesce(verified_at <> created_at, false) AS verified_later, id, kind, method, chase_channel, amount, status, reference, received_at, note, created_by, verified_by, verified_at, voided_by, voided_at,
              void_reason, void_evidence, refunds_payment_id, fee_estimated, fee_amount AS fee_actual, change_given, refund_reason, refund_method_exception,
              for_return, refund_tax_amount, bank_transaction_id IS NOT NULL AS bank_matched
         FROM payments WHERE sale_id = $1 ORDER BY id`, [saleId]));
    // Confirmations and voids made after a payment was recorded change what is held without adding a record.
    const paymentChanges = paymentRows.filter((p) => p.verified_later).length + paymentRows.filter((p) => p.voided_at).length;
    const payments = paymentRows.map(({ verified_later: _, ...p }) => ({ ...p, self_verified: p.kind !== 'REFUND' && p.status === 'VERIFIED' && p.verified_by === p.created_by }));
    const m = await money(executor, saleId);
    const pendingApprovals = await rows(executor,
      `SELECT id, method, amount, request->>'reference' AS reference, evidence, requested_by, requested_at
         FROM payment_approvals WHERE sale_id = $1 AND status = 'PENDING' ORDER BY id`, [saleId]);
    // Every entry ever made on the sale, voided and decided ones included, so it only grows. A payment says what it was
    // entered against, and one that arrives after another entry is refused.
    const { entries } = await first(executor, 'SELECT count(*)::int AS entries FROM payment_approvals WHERE sale_id = $1', [saleId]);
    const returns = await rows(executor,
      `SELECT r.id, r.kind, r.returned_on::text AS returned_on, r.reason, r.goods_amount, r.tax_amount, r.refund_due, r.created_by, r.created_at,
              v.id AS reversal_id, v.reason AS reversal_reason, v.evidence AS reversal_evidence, v.created_by AS reversed_by, v.created_at AS reversed_at,
              v.units_restored, v.units_not_restored
         FROM sale_returns r LEFT JOIN sale_return_reversals v ON v.return_id = r.id WHERE r.sale_id = $1 ORDER BY r.id`, [saleId]);
    const returnLines = returns.length ? await rows(executor,
      `SELECT rl.return_id, rl.sale_line_id, rl.quantity, rl.goods_amount, rl.tax_amount, l.title, l.size_label, l.line_type, l.physical_inventory_id,
              (SELECT u.status FROM physical_inventory u WHERE u.id = l.physical_inventory_id) AS unit_status
         FROM sale_return_lines rl JOIN sale_lines l ON l.id = rl.sale_line_id WHERE rl.return_id = ANY($1) ORDER BY rl.id`, [returns.map((r) => r.id)]) : [];
    const forfeitures = (await rows(executor,
      `SELECT f.id, f.amount, f.forfeited_on::text AS forfeited_on, f.reason, f.terms, f.overrides_terms, f.approved_by, f.approved_at, f.tax_review, f.tax_review_note,
              f.tax_adjustment, f.tax_reviewed_by, f.tax_reviewed_at,
              v.id AS reversal_id, v.reason AS reversal_reason, v.evidence AS reversal_evidence, v.created_by AS reversed_by, v.created_at AS reversed_at,
              v.tax_review_at_reversal, t.id AS reversal_tax_review_id, t.note AS reversal_tax_note, t.tax_adjustment AS reversal_tax_adjustment,
              t.reviewed_by AS reversal_tax_reviewed_by, t.reviewed_at AS reversal_tax_reviewed_at,
              (SELECT a.details->'customer_agreement' FROM sales_audit a WHERE a.sale_id = f.sale_id AND a.action = 'DEPOSIT_KEPT' AND a.entity_id = f.id::text ORDER BY a.id LIMIT 1) AS customer_agreement
         FROM deposit_forfeitures f LEFT JOIN deposit_forfeiture_reversals v ON v.forfeiture_id = f.id
              LEFT JOIN deposit_reversal_tax_reviews t ON t.reversal_id = v.id WHERE f.sale_id = $1 ORDER BY f.id`, [saleId]))
      // After a reversal of a deposit whose tax had been reviewed, the owner reviews the tax again (PENDING until recorded).
      .map((f) => ({ ...f, tax_adjustment_review: !f.reversal_id || f.tax_review_at_reversal !== 'REVIEWED' ? null : f.reversal_tax_review_id ? 'REVIEWED' : 'PENDING' }));
    // What the customer was told, each time it was recorded: the audit only grows.
    const termsHistory = await rows(executor,
      `SELECT details->>'before' AS before, details->>'after' AS after, details->>'note' AS note, details->>'agreed_on' AS agreed_on, details->>'evidence' AS evidence, details->>'customer_agreed_confirmed' AS confirmed,
              details->>'money_held' AS money_held, created_by AS by, created_at AS at
         FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_TERMS_SET' ORDER BY id`, [saleId]);
    const reversals = (await first(executor, 'SELECT (SELECT count(*) FROM sale_return_reversals WHERE sale_id = $1) + (SELECT count(*) FROM deposit_forfeiture_reversals WHERE sale_id = $1) AS n', [saleId])).n;
    const total = toMinor(s.total);
    const everPaidInFull = s.status !== 'COMPLETED' && s.status !== 'REFUNDED' && await paidInFullOnce(executor, saleId, total);
    // Money returned for goods taken back from a completed sale does not make the sale less paid: it is shown as refunds.
    const net = m.recorded - (m.returned - m.back);
    const seen = m.verified - (m.refunded - m.back);
    let paymentState = null;
    if (s.status === 'OPEN' || s.status === 'COMPLETED') {
      paymentState = seen >= total ? 'PAID' : net >= total ? 'AWAITING_VERIFICATION' : net > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
    }
    const { sale_day, sale_date, tax_day, tax_date, rate_accepted, rate_applied, ...sale } = s;
    return {
      ...sale,
      fulfilment_needed: s.status === 'OPEN' ? fulfilmentNeeded(s, lines) : null,
      request_record: s.order_request_id ? await requestRecord(executor, s) : null,
      sale_date: sale_day,
      tax_date: tax_day,
      tax_status: await taxStatus(executor, s),
      tax_rate_changed: s.status === 'OPEN' && !s.reopened_at && !!await rateChange(executor, s),
      tax_flags: taxFlags(s),
      lines,
      payments,
      returns: returns.map((r) => ({ ...r, lines: returnLines.filter((l) => l.return_id === r.id) })),
      forfeitures,
      deposit_terms_history: termsHistory,
      // D-1: whether retaining money on this held sale needs the customer's recorded agreement to the amount.
      keep_needs_agreement: s.status === 'OPEN' && (s.deposit_terms !== 'NON_REFUNDABLE' || await agreedAfterPayment(executor, s)),
      payment_state: paymentState,
      // L5: when it was first completed. Reopening clears completed_at and completing again writes a new one, so the
      // original time comes from the audit. A past sale has none: only its date is known, even if it is completed again.
      first_completed_at: s.channel === 'HISTORICAL' ? null
        : (await first(executor, "SELECT min(created_at) AS at FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_COMPLETED'", [saleId])).at,
      pending_approvals: pendingApprovals,
      entry_count: payments.length + paymentChanges + entries + returns.length + forfeitures.length + Number(reversals) + termsHistory.length,
      // recorded: entered and not voided; verified: seen; to_collect: still to take; balance_due: not yet verified.
      money: {
        recorded: fromMinor(net), verified: fromMinor(seen), unverified: fromMinor(net - seen),
        // A sale with a deposit kept takes no more money: nothing is left to collect, and it can only be cancelled.
        to_collect: fromMinor(s.status === 'OPEN' && !m.forfeited ? Math.max(total - net, 0) : 0),
        balance_due: fromMinor((s.status === 'DRAFT' || s.status === 'OPEN') && !m.forfeited ? Math.max(total - seen, 0) : 0),
        owed_back: fromMinor(m.extra + (s.status === 'CANCELLED' ? net - m.forfeited : 0) + Math.max(m.due - m.back, 0)),
        // POS-9: what the returns on a completed sale owe, what has gone back for them (and the tax in it), and deposit kept.
        refund_due: fromMinor(m.due),
        refund_tax_due: fromMinor(m.tax_due),
        refunded_for_returns: fromMinor(m.back),
        tax_refunded: fromMinor(m.tax_back),
        refund_still_owed: fromMinor(Math.max(m.due - m.back, 0)),
        forfeited: fromMinor(m.forfeited),
        // A held sale whose money covered the total at some time: what is kept of it needs the non-refundable disclosure.
        paid_in_full_once: everPaidInFull,
        money_entered: (await enteredMoney(executor, saleId)).any,
        // A held sale whose deposit was kept: what was kept, what is still to go back to the customer before it is cancelled.
        kept_to_return: fromMinor(s.status === 'OPEN' && m.forfeited ? Math.max(net - m.forfeited, 0) : 0),
      },
    };
  }

  // Newest first. A search matches the sale or piece number, the customer, what was sold or a payment reference.
  async function list({ status, limit, q = null }) {
    const number = q && /^#?\d{1,9}$/.test(q) ? Number(q.replace('#', '')) : null;
    const like = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;
    return rows(pool,
      `SELECT s.id, s.status, s.channel, coalesce(s.sale_date, (s.created_at AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date)::text AS sale_date,
              s.customer_name, s.total, s.created_by, s.created_at,
              (SELECT count(*)::int FROM sale_lines l WHERE l.sale_id = s.id AND ${SHOWN_LINES}) AS line_count,
              (SELECT string_agg(l.title, ', ' ORDER BY l.line_no) FROM sale_lines l WHERE l.sale_id = s.id AND ${SHOWN_LINES}) AS items
         FROM sales s
        WHERE ($1::text IS NULL OR s.status = $1)
          AND ($3::text IS NULL OR s.id = $4::int
               OR s.customer_name ILIKE $3 OR s.customer_email ILIKE $3 OR s.customer_phone ILIKE $3
               OR EXISTS (SELECT 1 FROM sale_lines l WHERE l.sale_id = s.id AND ${SHOWN_LINES}
                            AND (l.title ILIKE $3 OR l.sku ILIKE $3 OR l.physical_inventory_id = $4::int))
               OR EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id AND regexp_replace(p.reference, '\\s', '', 'g') ILIKE regexp_replace($3, '\\s', '', 'g')))
        ORDER BY s.id DESC LIMIT $2`, [status, limit, like, number]);
  }

  // ─── what can be sold ──────────────────────────────────────────────────
  // For the sales screen: pieces in stock and made-to-order artworks, at catalogue prices. No cost field is read.
  async function offerings(q, limit = 40) {
    const number = q && /^#?\d{1,9}$/.test(q) ? Number(q.replace('#', '')) : null;
    const like = q ? `%${q.replace(/[\\%_]/g, '\\$&')}%` : null;
    const found = await rows(pool,
      `SELECT a.id, a.status, EXISTS (SELECT 1 FROM physical_inventory u WHERE u.artwork_id = a.id AND u.status = 'AVAILABLE') AS in_stock
         FROM artworks a
        WHERE (a.status = 'MADE_TO_ORDER' OR EXISTS (SELECT 1 FROM physical_inventory u WHERE u.artwork_id = a.id AND u.status = 'AVAILABLE'))
          AND ($1::text IS NULL OR a.title ILIKE $1 OR a.sku ILIKE $1 OR a.category ILIKE $1
               OR EXISTS (SELECT 1 FROM physical_inventory u WHERE u.artwork_id = a.id AND u.id = $2::int AND u.status = 'AVAILABLE'))
        ORDER BY in_stock DESC, a.title, a.id LIMIT $3`, [like, number, limit + 1]);
    const shown = found.slice(0, limit);
    const units = await rows(pool,
      `SELECT u.id, u.artwork_id, u.artwork_size_id, l.sale_id AS on_sale_id
         FROM physical_inventory u LEFT JOIN sale_lines l ON l.physical_inventory_id = u.id AND l.active
        WHERE u.status = 'AVAILABLE' AND u.artwork_id = ANY($1) ORDER BY u.id`, [shown.map((a) => a.id)]);
    const price = (artwork, sizeId) => { const cents = listCents(artwork, sizeId); return cents === null ? null : fromMinor(cents); };
    const artworks = [];
    for (const row of shown) {
      const a = await db.getArtworkById(row.id);
      const sizes = (a.sizes || []).map((z) => ({ id: z.id, label: z.size_label, price: price(a, z.id) }));
      artworks.push({
        artwork_id: a.id, title: a.title, sku: a.sku || null, image: a.image || null, made_to_order: row.status === 'MADE_TO_ORDER',
        price: sizes.length ? null : price(a, null), sizes,
        units: units.filter((u) => u.artwork_id === a.id).map((u) => ({
          id: u.id, size_id: u.artwork_size_id, on_sale_id: u.on_sale_id,
          size_label: (sizes.find((z) => z.id === u.artwork_size_id) || {}).label || null,
          price: price(a, u.artwork_size_id), size_missing: sizes.length > 0 && u.artwork_size_id === null,
        })),
      });
    }
    return { artworks, more: found.length > limit };
  }

  // ─── lines ─────────────────────────────────────────────────────────────
  // Catalogue prices are read before the transaction starts (the catalogue code takes its own connection).
  async function catalogue(lines) {
    const units = lines.filter((l) => l.physical_inventory_id).map((l) => l.physical_inventory_id);
    const found = units.length ? await rows(pool, 'SELECT artwork_id FROM physical_inventory WHERE id = ANY($1)', [units]) : [];
    const ids = [...new Set([...found.map((r) => r.artwork_id), ...lines.map((l) => l.artwork_id).filter(Boolean)])];
    const out = new Map();
    for (const id of ids) out.set(id, await db.getArtworkById(id));
    return out;
  }

  const listCents = (artwork, sizeId) => {
    const size = sizeId ? (artwork.sizes || []).find((z) => z.id === sizeId) : null;
    const price = size ? size.price_usd : (artwork.sizes || []).length ? null : artwork.price_usd;
    return price === null || price === undefined || !(Number(price) > 0) ? null : Math.round(Number(price) * 100);
  };

  // Turns a requested line into what is stored. `historical` sales record the price actually charged.
  async function resolveLine(executor, requested, prices, { actor, saleId, historical }) {
    const line = { ...requested, sku: null, size_label: null, listMinor: null };
    if (!isOwner(actor)) {
      if (line.discountMinor > 0) refuse(403, 'DISCOUNT_OWNER_ONLY', 'Only the owner account can give a discount.');
      // A custom line is any wording at any price: it could sell a catalogue piece cheaply under another description.
      if (line.line_type === 'CUSTOM') refuse(403, 'PRICE_OVERRIDE_OWNER_ONLY', 'Only the owner account can add a custom item with its own price.');
      // For the same reason a seller's delivery charge is only ever called "Delivery".
      if (line.line_type === 'DELIVERY') line.title = 'Delivery';
    }
    let artwork = null;
    if (line.line_type === 'UNIT') {
      const unit = await first(executor, 'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE id = $1', [line.physical_inventory_id]);
      if (!unit) refuse(404, 'UNIT_NOT_FOUND', `Piece #${line.physical_inventory_id} does not exist.`);
      const other = await first(executor, 'SELECT sale_id FROM sale_lines WHERE physical_inventory_id = $1 AND active AND sale_id <> $2', [unit.id, saleId]);
      if (other) refuse(409, 'UNIT_IN_ANOTHER_SALE', `Piece #${unit.id} is already on sale #${other.sale_id}.`, { sale_id: other.sale_id, physical_inventory_id: unit.id });
      // The piece a website request holds is already set aside, for this sale.
      const expected = line.reserved_for_request ? 'RESERVED' : 'AVAILABLE';
      if (unit.status !== expected) refuse(409, 'UNIT_NOT_AVAILABLE', `Piece #${unit.id} is not ${statusWords(expected)}: it is ${statusWords(unit.status)}.`, { physical_inventory_id: unit.id });
      if (unit.artwork_size_id === null && await db.artworkHasDefinedSizes(executor, unit.artwork_id)) {
        refuse(409, 'SIZE_AMBIGUOUS', `Piece #${unit.id} has no size recorded, but the artwork comes in sizes. Record its size first.`, { physical_inventory_id: unit.id });
      }
      line.artwork_id = unit.artwork_id;
      line.artwork_size_id = unit.artwork_size_id;
    }
    if (line.artwork_id) {
      artwork = prices.get(line.artwork_id) || await first(executor, 'SELECT id, title, sku FROM artworks WHERE id = $1', [line.artwork_id]);
      if (!artwork) refuse(404, 'ARTWORK_NOT_FOUND', 'The artwork does not exist.');
      line.sku = artwork.sku || null;
      line.title = line.title || artwork.title;
      const sizes = artwork.sizes || [];
      if (line.line_type === 'MADE_TO_ORDER' && sizes.length && !line.artwork_size_id) refuse(400, 'SIZE_REQUIRED', 'Choose a size for the made-to-order artwork.');
      if (line.artwork_size_id) {
        const size = sizes.find((z) => z.id === line.artwork_size_id);
        if (!size && line.line_type === 'MADE_TO_ORDER') refuse(400, 'UNKNOWN_SIZE', 'That size does not belong to the artwork.');
        line.size_label = size ? size.size_label : null;
      }
      // Made to order is how the catalogue offers an artwork, not a seller's way round stock: on one that is sold from
      // stock it would take no piece and could name any size. A website quote carries its own authority.
      if (line.line_type === 'MADE_TO_ORDER' && !line.quoted && !isOwner(actor) && artwork.status !== 'MADE_TO_ORDER') {
        refuse(403, 'MADE_TO_ORDER_OWNER_ONLY', `"${artwork.title}" is not offered as made to order. Sell a piece in stock; only the owner account can take a made-to-order sale of it.`);
      }
      if (line.line_type !== 'CUSTOM') line.listMinor = listCents(artwork, line.artwork_size_id);
    }

    // Without a catalogue price there is nothing to hold a seller to, so only the owner sells it. A price quoted to a
    // website customer (`quoted`) is its own authority: it is charged as quoted, whatever the catalogue says now.
    if (!isOwner(actor) && !line.quoted && (line.line_type === 'UNIT' || line.line_type === 'MADE_TO_ORDER') && line.listMinor === null) {
      refuse(403, 'PRICE_OVERRIDE_OWNER_ONLY', `"${line.title}" has no catalogue price. Only the owner account can sell it.`);
    }

    if (line.unitMinor === null) {
      if (line.listMinor === null) refuse(400, 'PRICE_REQUIRED', `Enter a price for "${line.title}".`);
      line.unitMinor = line.listMinor;
    } else if (!historical && !line.quoted && line.listMinor !== null && line.unitMinor !== line.listMinor && !isOwner(actor)) {
      refuse(403, 'PRICE_OVERRIDE_OWNER_ONLY', `Only the owner account can change the price of "${line.title}".`);
    }
    if (line.discountMinor > line.quantity * line.unitMinor) refuse(400, 'DISCOUNT_TOO_LARGE', `The discount on "${line.title}" is more than its price.`);
    return line;
  }

  // Inserts the lines (pieces in ascending order, so two sales never wait for each other in a circle).
  async function writeLines(executor, saleId, computed, firstNumber, actor) {
    const numbered = computed.map((l, i) => ({ ...l, line_no: firstNumber + i }));
    for (const l of [...numbered].sort((a, b) => (a.physical_inventory_id || 0) - (b.physical_inventory_id || 0))) {
      await executor.query(
        `INSERT INTO sale_lines (sale_id, line_no, line_type, physical_inventory_id, artwork_id, artwork_size_id, sku, title, size_label,
                                 quantity, list_price, unit_price, discount_amount, discount_reason, taxable, tax_amount, line_total,
                                 cost_status, created_by, order_request_item_id, was_reserved_by_request)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
        [saleId, l.line_no, l.line_type, l.physical_inventory_id, l.artwork_id, l.artwork_size_id, l.sku, l.title, l.size_label,
          l.quantity, l.listMinor === null ? null : fromMinor(l.listMinor), fromMinor(l.unitMinor), fromMinor(l.discountMinor), l.discountReason,
          l.taxable, fromMinor(l.taxMinor), fromMinor(l.netMinor),
          l.line_type === 'DELIVERY' ? 'NOT_APPLICABLE' : 'INCOMPLETE', actor.username, l.order_request_item_id || null, !!l.reserved_for_request]);
    }
  }

  const totalsValues = (t) => [t.subtotal, t.discount, t.taxable, t.stateTax, t.localTax, t.tax, t.total].map(fromMinor);
  const setTotals = (executor, saleId, t) => executor.query(
    `UPDATE sales SET subtotal=$2, discount_total=$3, taxable_total=$4, state_tax_total=$5, local_tax_total=$6, tax_total=$7, total=$8 WHERE id=$1`,
    [saleId, ...totalsValues(t)]);

  // `lock`: the location and its rates cannot change until this transaction ends.
  async function location(executor, id, { retired = false, lock = false } = {}) {
    if (!id) return null;
    const l = await first(executor, `SELECT * FROM tax_locations WHERE id = $1 AND (active OR $2)${lock ? ' FOR SHARE' : ''}`, [id, retired]);
    if (!l) refuse(400, 'UNKNOWN_TAX_LOCATION', 'That tax location does not exist or is no longer used.');
    return l;
  }
  const rateOn = (executor, locationId, date) => first(executor,
    'SELECT id, state_rate, local_rate FROM tax_rates WHERE tax_location_id = $1 AND effective_from <= $2 AND (effective_to IS NULL OR effective_to >= $2)',
    [locationId, date]);

  // Delivery is taxed where the location says so; everything else is taxable (an exempt sale is exempt as a whole).
  const withTaxable = (lines, place) => lines.map((l) => ({ ...l, taxable: l.line_type === 'DELIVERY' ? !!(place && place.delivery_taxable) : true }));

  // Writes a draft's lines and estimated totals. The rates are fixed only when the sale is held.
  async function writeCart(executor, saleId, input, prices, firstNumber, actor) {
    if (input.exemption.exempt && !isOwner(actor)) refuse(403, 'OWNER_ONLY', 'Only the owner account can make a sale tax exempt.');
    const place = await location(executor, input.tax_location_id);
    const rate = place ? await rateOn(executor, place.id, await businessDate(executor)) : null;
    const resolved = [];
    for (const l of input.lines) resolved.push(await resolveLine(executor, l, prices, { actor, saleId }));
    if (!isOwner(actor) && input.lines.every((l) => l.line_type === 'DELIVERY')) {
      refuse(403, 'PRICE_OVERRIDE_OWNER_ONLY', 'A delivery charge goes with a piece. Add the piece first.');
    }
    const priced = withTaxable(resolved, place);
    const t = rate
      ? taxedByRate(priced, { stateRate: rate.state_rate, localRate: rate.local_rate, exempt: input.exemption.exempt })
      : totals(priced, { taxMinor: 0, stateTaxMinor: 0, exempt: input.exemption.exempt });
    await writeLines(executor, saleId, t.lines, firstNumber, actor);
    await executor.query(
      `UPDATE sales SET tax_location_id=$2, customer_name=$3, customer_email=$4, customer_phone=$5, ship_to_state=$6, ship_to_postal=$7,
                        tax_exempt=$8, exempt_reference=$9, exempt_document_ref=$10 WHERE id=$1`,
      [saleId, input.tax_location_id, input.customer.name, input.customer.email, input.customer.phone, input.ship_to.state, input.ship_to.postal,
        input.exemption.exempt, input.exemption.reference, input.exemption.document]);
    await setTotals(executor, saleId, t);
    return { total: fromMinor(t.total), price_changes: t.lines.filter((l) => l.listMinor !== null && l.unitMinor !== l.listMinor).map((l) => ({ line: l.title, list: fromMinor(l.listMinor), charged: fromMinor(l.unitMinor) })), discounts: givenDiscounts(t.lines) };
  }

  // ─── repeating a request ───────────────────────────────────────────────
  const fingerprint = (input) => crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
  async function replay(clientRequestId, hash) {
    const s = await first(pool, 'SELECT id FROM sales WHERE client_request_id = $1', [clientRequestId]);
    if (!s) return null;
    const made = await first(pool, "SELECT details->>'request_hash' AS hash FROM sales_audit WHERE sale_id = $1 AND action IN ('SALE_CREATED', 'HISTORICAL_SALE') ORDER BY id LIMIT 1", [s.id]);
    if (!made || made.hash !== hash) refuse(409, 'IDEMPOTENCY_CONFLICT', 'That request id was already used for a different sale.', { sale_id: s.id });
    return { created: false, sale: await view(pool, s.id) };
  }
  async function once(input, make) {
    const hash = fingerprint(input);
    const earlier = await replay(input.client_request_id, hash);
    if (earlier) return earlier;
    try {
      return { created: true, sale: await make(hash) };
    } catch (error) {
      // Two identical submissions at the same moment: the second waits on the request id, then gets the first result.
      if (error.code === '23505' && error.constraint === 'uq_sales_client_request') return replay(input.client_request_id, hash);
      throw error;
    }
  }

  // ─── inventory ─────────────────────────────────────────────────────────
  const unitIds = (lines) => lines.filter((l) => l.physical_inventory_id).map((l) => l.physical_inventory_id);
  async function lockUnits(executor, ids, wanted) {
    const units = ids.length ? await rows(executor, 'SELECT id, artwork_id, status FROM physical_inventory WHERE id = ANY($1) ORDER BY id FOR UPDATE', [ids]) : [];
    for (const u of units) {
      const expected = typeof wanted === 'function' ? wanted(u) : wanted;
      if (u.status !== expected) refuse(409, 'UNIT_NOT_AVAILABLE', `Piece #${u.id} is ${statusWords(u.status)}, not ${statusWords(expected)}.`, { physical_inventory_id: u.id });
    }
    if (units.length !== ids.length) refuse(409, 'UNIT_NOT_AVAILABLE', 'A piece on this sale no longer exists.');
    return units;
  }
  // Only the sales code may move a unit that is on a sale; the mark lasts for this transaction.
  async function moveUnits(executor, units, status, movement, saleId, note, actor) {
    await executor.query("SET LOCAL pos.write = 'on'");
    for (const u of units) {
      await executor.query('UPDATE physical_inventory SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [status, u.id]);
      await db.recordMovement(executor, { physicalInventoryId: u.id, artworkId: u.artwork_id, type: movement, referenceType: 'sale', referenceId: saleId, notes: note, createdBy: actor.username });
    }
  }

  async function lockSale(executor, id, version) {
    const s = await first(executor, 'SELECT * FROM sales WHERE id = $1 FOR UPDATE', [id]);
    if (!s) refuse(404, 'SALE_NOT_FOUND', 'Sale not found.');
    if (version !== null && version !== undefined && s.status === 'DRAFT' && s.version !== version) {
      refuse(409, 'STALE_SALE', 'This sale was changed somewhere else. Reload it.', { version: s.version });
    }
    return s;
  }
  const bump = (executor, id) => executor.query('UPDATE sales SET version = version + 1 WHERE id = $1', [id]);

  // ─── actions ───────────────────────────────────────────────────────────
  async function createDraft(input, actor) {
    const prices = await catalogue(input.lines);
    return once(input, (hash) => transaction(async (c) => {
      const { id } = await first(c, 'INSERT INTO sales (client_request_id, channel, created_by) VALUES ($1, $2, $3) RETURNING id',
        [input.client_request_id, input.channel, actor.username]);
      const made = await writeCart(c, id, input, prices, 1, actor);
      await audit(c, 'SALE_CREATED', id, actor, { request_hash: hash, ...made });
      return view(c, id);
    }));
  }

  async function updateDraft(id, version, input, actor) {
    const prices = await catalogue(input.lines);
    return transaction(async (c) => {
      const s = await lockSale(c, id, version);
      if (s.status !== 'DRAFT') refuse(409, 'NOT_A_DRAFT', 'Only a draft can be changed. Cancel a held sale and start again.');
      // Replacing the lines would silently drop or alter what the owner decided.
      if (!isOwner(actor) && (s.tax_exempt || (await activeLines(c, id)).some(ownerPriced))) {
        refuse(403, 'OWNER_PRICED_DRAFT', 'This draft has a price or exemption set by the owner. Only the owner account can change it.');
      }
      await c.query('UPDATE sale_lines SET active = false WHERE sale_id = $1 AND active', [id]);
      const { n } = await first(c, 'SELECT coalesce(max(line_no), 0) AS n FROM sale_lines WHERE sale_id = $1', [id]);
      // Totals go to zero first: the new exemption setting and the old figures could contradict each other.
      await c.query('UPDATE sales SET subtotal=0, discount_total=0, taxable_total=0, state_tax_total=0, local_tax_total=0, tax_total=0, total=0 WHERE id=$1', [id]);
      const made = await writeCart(c, id, input, prices, n + 1, actor);
      await bump(c, id);
      await audit(c, 'SALE_UPDATED', id, actor, made);
      return view(c, id);
    });
  }

  // Delivered goods are taxed where they are delivered, so the chosen location has to be the destination.
  function checkDestination(sale, lines, place) {
    const delivery = lines.some((l) => l.line_type === 'DELIVERY');
    if (delivery && !sale.ship_to_state) refuse(409, 'DELIVERY_DESTINATION_REQUIRED', 'Enter the state the delivery goes to.');
    if (delivery && sale.ship_to_state !== place.state) {
      refuse(409, 'DELIVERY_STATE_MISMATCH', `The delivery goes to ${sale.ship_to_state}, but ${place.name} is in ${place.state}. Choose the tax location of the destination.`);
    }
    if (!delivery && place.kind === 'DELIVERY') {
      refuse(409, 'DELIVERY_LOCATION_WITHOUT_DELIVERY', `${place.name} is a delivery destination, but nothing on this sale is delivered.`);
    }
  }

  // A draft keeps the price of the day it was written, and a made-to-order one sets no piece aside, so it could be kept
  // until the price rose. A seller therefore holds what a seller wrote only at today's catalogue. Lines the owner priced or
  // wrote, and website quotes, carry their own authority.
  async function stillCatalogue(executor, saleId, prices) {
    const lines = (await activeLines(executor, saleId)).filter((l) => (l.line_type === 'UNIT' || l.line_type === 'MADE_TO_ORDER')
      && !ownerPriced(l) && !l.order_request_item_id);
    if (!lines.length) return;
    const owners = new Set((await rows(executor, "SELECT username FROM users WHERE role = 'admin'", [])).map((r) => r.username));
    for (const l of lines.filter((x) => !owners.has(x.created_by))) {
      const artwork = prices.get(l.artwork_id);
      const changed = !artwork || listCents(artwork, l.artwork_size_id) !== toMinor(l.unit_price)
        || (l.line_type === 'MADE_TO_ORDER' && artwork.status !== 'MADE_TO_ORDER');
      if (changed) {
        refuse(409, 'CATALOGUE_CHANGED', `The catalogue has changed for "${l.title}" since this draft was made. Choose “Change the cart” and save it again to sell at today's price.`);
      }
    }
  }

  // DRAFT -> OPEN: the pieces are set aside and the tax rates are fixed.
  async function hold(id, { version, taxLocationId }, actor) {
    // Read before the transaction, as for new lines: the catalogue code takes its own connection.
    const prices = isOwner(actor) ? null : await catalogue((await activeLines(pool, id)).map((l) => ({ artwork_id: l.artwork_id })));
    return transaction(async (c) => {
      const s = await lockSale(c, id, version);
      if (s.status === 'OPEN') return view(c, id);
      if (s.status !== 'DRAFT') refuse(409, 'SALE_CLOSED', `This sale ${saleIs(s.status)}.`);
      if (prices) await stillCatalogue(c, id, prices);
      await holdIn(c, s, taxLocationId, actor);
      return view(c, id);
    });
  }

  // The hold itself, inside the caller's transaction; `s` is the locked draft.
  async function holdIn(c, s, taxLocationId, actor) {
    const { id } = s;
    const place = await location(c, taxLocationId || s.tax_location_id, { lock: true });
    if (!place) refuse(400, 'TAX_LOCATION_REQUIRED', 'Choose where the sale takes place.');
    const today = await businessDate(c);
    const rate = await rateOn(c, place.id, today);
    if (!rate) refuse(409, 'NO_TAX_RATE', `No tax rate is set up for ${place.name} today.`);
    const lines = await activeLines(c, id);
    if (!lines.length) refuse(409, 'EMPTY_SALE', 'The sale has no lines.');
    checkDestination(s, lines, place);
    // A piece a website request already holds stays reserved: it is neither released nor reserved again.
    const transferred = new Set(unitIds(lines.filter((l) => l.was_reserved_by_request)));
    const units = await lockUnits(c, unitIds(lines), (u) => (transferred.has(u.id) ? 'RESERVED' : 'AVAILABLE'));
    await refuseWrittenOff(c, unitIds(lines));
    for (const l of lines.filter((x) => x.line_type === 'UNIT' && x.artwork_size_id === null)) {
      if (await db.artworkHasDefinedSizes(c, l.artwork_id)) {
        refuse(409, 'SIZE_AMBIGUOUS', `Piece #${l.physical_inventory_id} has no size recorded, but the artwork comes in sizes. Record its size first.`);
      }
    }
    const priced = withTaxable(lines.map((l) => ({
      id: l.id, line_type: l.line_type, quantity: l.quantity, unitMinor: toMinor(l.unit_price), discountMinor: toMinor(l.discount_amount),
    })), place);
    const t = taxedByRate(priced, { stateRate: rate.state_rate, localRate: rate.local_rate, exempt: s.tax_exempt });
    for (const l of t.lines) await c.query('UPDATE sale_lines SET taxable = $2, tax_amount = $3 WHERE id = $1', [l.id, l.taxable, fromMinor(l.taxMinor)]);
    await setTotals(c, id, t);
    await c.query(`UPDATE sales SET status = 'OPEN', tax_location_id = $2, state_rate = $3, local_rate = $4, county_code = $5,
                          tax_rate_id = $6, tax_date = $7, version = version + 1 WHERE id = $1`,
      [id, place.id, rate.state_rate, rate.local_rate, place.county_code, rate.id, today]);
    await moveUnits(c, units.filter((u) => !transferred.has(u.id)), 'RESERVED', 'RESERVED', id, `Held for sale #${id}`, actor);
    await audit(c, 'SALE_HELD', id, actor, { total: fromMinor(t.total), units: units.map((u) => u.id) });
  }

  async function cancel(id, reason, actor, { recoveryConfirmed, recoveryNote } = {}) {
    return transaction(async (c) => {
      const s = await lockSale(c, id);
      if (s.status === 'CANCELLED') return view(c, id);
      if (await first(c, "SELECT 1 FROM payment_approvals WHERE sale_id = $1 AND status = 'PENDING' LIMIT 1", [id])) {
        refuse(409, 'PAYMENTS_HELD', 'A payment on this sale is waiting for the owner to decide. It cannot be cancelled yet.');
      }
      if (s.status !== 'DRAFT' && s.status !== 'OPEN') refuse(409, 'SALE_CLOSED', `This sale ${saleIs(s.status)}. A completed sale is reversed with a refund.`);
      const m = await money(c, id);
      if (m.recorded - m.returned - m.forfeited !== 0 || m.extra !== 0) refuse(409, 'PAYMENTS_HELD', 'Money is recorded on this sale. Before it can be cancelled, the owner returns money that was given back to the customer, records the money retained as a deposit, or voids an entry that was made by mistake.');
      const lines = await activeLines(c, id);
      // A draft never moved a piece; a piece reserved by a website request stays reserved for that request.
      const units = s.status === 'OPEN' ? await lockUnits(c, unitIds(lines.filter((l) => !l.was_reserved_by_request)), 'RESERVED') : [];
      // A reopened sale was completed once, so the customer may still have the pieces. They are released only when someone
      // with the authority says they are physically back, and then they wait for inspection.
      const recovering = !!s.reopened_at && units.length > 0;
      if (recovering) {
        if (!isOwner(actor)) refuse(403, 'OWNER_ONLY', 'This sale was completed before, so only the owner can cancel it, once the pieces are back.');
        if (!recoveryConfirmed) refuse(400, 'CONFIRM_PIECES_RECOVERED', 'Confirm that the pieces are physically back. While the customer may still have them, the sale stays held.');
        if (!recoveryNote || recoveryNote.length < 10) refuse(400, 'RECOVERY_NOTE_REQUIRED', 'Enter how and when the pieces came back (or what shows they never left).');
      }
      await c.query('UPDATE sale_lines SET active = false WHERE sale_id = $1 AND active', [id]);
      await moveUnits(c, units, recovering ? 'INSPECTION_REQUIRED' : 'AVAILABLE', recovering ? 'RETURNED' : 'RESERVATION_RELEASED', id,
        recovering ? `Sale #${id} cancelled: piece confirmed back (${recoveryNote}); to be inspected` : `Sale #${id} cancelled`, actor);
      await c.query(`UPDATE sales SET status = 'CANCELLED', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3,
                     recovery_confirmed_by = $4, recovery_note = $5, version = version + 1 WHERE id = $1`,
        [id, actor.username, reason, recovering ? actor.username : null, recovering ? recoveryNote : null]);
      await audit(c, 'SALE_CANCELLED', id, actor, { reason, released: recovering ? [] : units.map((u) => u.id),
        ...(recovering ? { recovered_for_inspection: units.map((u) => u.id), recovery_note: recoveryNote } : {}), ...(m.forfeited ? { deposit_kept: fromMinor(m.forfeited) } : {}) });
      return view(c, id);
    });
  }

  // OPEN -> COMPLETED: only with verified payments equal to the total. Cost, receipt and e-mail never block it.
  async function complete(id, { acceptHeldRate, reason, fulfilmentConfirmed }, actor) {
    return transaction(async (c) => {
      const s = await lockSale(c, id);
      if (s.status === 'COMPLETED') return view(c, id);
      if (s.status !== 'OPEN') refuse(409, 'NOT_OPEN', s.status === 'DRAFT' ? 'Hold the sale before completing it.' : `This sale ${saleIs(s.status)}.`);
      // A payment the owner has not yet decided on may be money in hand.
      if (await first(c, "SELECT 1 FROM payment_approvals WHERE sale_id = $1 AND status = 'PENDING' LIMIT 1", [id])) {
        refuse(409, 'APPROVAL_PENDING', 'A payment on this sale is waiting for the owner to decide. It cannot be completed yet.');
      }
      const m = await money(c, id);
      if (m.verified - m.refunded !== toMinor(s.total)) {
        refuse(409, 'PAYMENT_INCOMPLETE', 'Verified payments must equal the total before the sale can be completed.',
          { total: s.total, verified: fromMinor(m.verified - m.refunded) });
      }
      // Completing a website sale ends its request: for made-to-order work or a delivery, someone says it was handed over.
      const lines = await activeLines(c, id);
      const needed = fulfilmentNeeded(s, lines);
      if (needed && !fulfilmentConfirmed) {
        refuse(409, 'FULFILMENT_NOT_CONFIRMED',
          needed.made_to_order && needed.delivered ? 'Confirm that the made-to-order artwork is finished and the order has been delivered to the customer.'
            : needed.made_to_order ? 'Confirm that the made-to-order artwork is finished and the customer has it.'
              : 'Confirm that the order has been delivered to the customer.', { needed });
      }
      // Rates cannot change under this sale while the location is locked.
      if (s.tax_location_id) await c.query('SELECT 1 FROM tax_locations WHERE id = $1 FOR SHARE', [s.tax_location_id]);
      // A reopened sale is the same transaction: it keeps the rate and the date it was first completed with.
      const change = s.reopened_at ? null : await rateChange(c, s);
      if (change) {
        if (!acceptHeldRate) {
          refuse(409, 'TAX_RATE_CHANGED', 'The tax rate has changed since this sale was held. Nothing has been changed. The owner must apply the current rate or accept the held figures.',
            { ...change, total: s.total });
        }
        if (!isOwner(actor)) refuse(403, 'OWNER_ONLY', 'Only the owner account can complete a sale after its tax rate changed.');
        await audit(c, 'TAX_RATE_CHANGE_ACCEPTED', id, actor, { ...change, reason, total: s.total, tax_total: s.tax_total });
      }
      // The request is locked before the pieces, the same order the older order actions use.
      const request = s.order_request_id ? await first(c, 'SELECT id, status FROM order_requests WHERE id = $1 FOR UPDATE', [s.order_request_id]) : null;
      if (request && request.status !== 'CONFIRMED') {
        refuse(409, 'REQUEST_NOT_CONFIRMED', `Website request #${request.id} is ${statusWords(request.status)}, so this sale cannot complete it. Ask the owner to check the request.`);
      }
      const units = await lockUnits(c, unitIds(lines), 'RESERVED');
      await moveUnits(c, units, 'SOLD', 'SOLD', id, `Sold on sale #${id}`, actor);
      // POS-10: what each piece cost, copied once. A reopened sale keeps what was captured the first time.
      if (!s.reopened_at) await captureCosts(c, id);
      if (request) await finishRequest(c, request.id, lines, id, actor, await decisionsOf(c, id));
      await c.query(`UPDATE sales SET status = 'COMPLETED', sale_date = CASE WHEN reopened_at IS NULL THEN (now() AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date ELSE sale_date END,
                     completed_by = $2, completed_at = now(), version = version + 1 WHERE id = $1`, [id, actor.username]);
      await audit(c, 'SALE_COMPLETED', id, actor, { total: s.total, units: units.map((u) => u.id), ...(needed ? { fulfilment_confirmed: needed } : {}) });
      return view(c, id);
    });
  }

  // What was decided, when the request became a sale, about each reserved piece that was not taken: item id -> RELEASE | KEEP.
  async function decisionsOf(c, saleId) {
    const conv = await first(c, "SELECT details FROM sales_audit WHERE sale_id = $1 AND action = 'REQUEST_CONVERTED' ORDER BY id LIMIT 1", [saleId]);
    return new Map(((conv && conv.details && conv.details.reserved_decisions) || []).map((d) => [d.item_id, d.decision]));
  }

  // A website request ends with its sale. A reserved piece that was not bought goes back on sale when the decision was to
  // release it, and is listed. When it was to keep it, the piece stays reserved for the customer and the request stays
  // open (part sold): the owner closes it, with a note, when the piece is let go.
  async function finishRequest(c, requestId, lines, saleId, actor, decisions = new Map()) {
    const items = await rows(c, 'SELECT id, physical_inventory_id FROM order_request_items WHERE order_request_id = $1 ORDER BY id FOR UPDATE', [requestId]);
    const sold = new Set(unitIds(lines));
    // Only a piece still reserved is "left": one an earlier sale of this request already sold stays linked to its item.
    const reserved = new Set((await rows(c, "SELECT id FROM physical_inventory WHERE id = ANY($1) AND status = 'RESERVED'",
      [items.map((i) => i.physical_inventory_id).filter(Boolean)])).map((u) => u.id));
    const left = items.filter((i) => i.physical_inventory_id && !sold.has(i.physical_inventory_id) && reserved.has(i.physical_inventory_id));
    const kept = left.filter((i) => decisions.get(i.id) === 'KEEP');
    const unbought = left.filter((i) => decisions.get(i.id) !== 'KEEP');
    const released = unbought.length
      ? await rows(c, "SELECT id, artwork_id FROM physical_inventory WHERE id = ANY($1) AND status = 'RESERVED' ORDER BY id FOR UPDATE", [unbought.map((i) => i.physical_inventory_id)])
      : [];
    for (const u of released) {
      await c.query("UPDATE physical_inventory SET status = 'AVAILABLE', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [u.id]);
      await db.recordMovement(c, { physicalInventoryId: u.id, artworkId: u.artwork_id, type: 'RESERVATION_RELEASED', referenceType: 'order_request',
        referenceId: requestId, notes: `Not bought on sale #${saleId}`, createdBy: actor.username });
    }
    if (unbought.length) await c.query('UPDATE order_request_items SET physical_inventory_id = NULL WHERE id = ANY($1)', [unbought.map((i) => i.id)]);
    if (kept.length) {
      await audit(c, 'REQUEST_PART_FULFILLED', saleId, actor, { order_request_id: requestId, released: released.map((u) => u.id), kept: kept.map((i) => i.physical_inventory_id) });
      return;
    }
    await c.query("UPDATE order_requests SET status = 'FULFILLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [requestId]);
    await audit(c, 'REQUEST_FULFILLED', saleId, actor, { order_request_id: requestId, released: released.map((u) => u.id) });
  }

  // Owner only: the rate in force today replaces the held one on an unfinished sale. Money already received is not
  // touched; only what is still to be collected changes. Which rate is legally due is the accountant's question.
  async function reprice(id, reason, actor, { preview = false } = {}) {
    return transaction(async (c) => {
      const s = await lockSale(c, id);
      if (s.status !== 'OPEN') refuse(409, 'NOT_OPEN', 'Only a held sale can take the current rate.');
      await location(c, s.tax_location_id, { lock: true });
      if (s.reopened_at) refuse(409, 'REOPENED_SALE', 'This sale was completed before and keeps the rate it was completed with.');
      const change = await rateChange(c, s);
      if (!change) refuse(409, 'RATE_UNCHANGED', 'The rate of this sale is the rate in force today.');
      if (!change.current) refuse(409, 'NO_TAX_RATE', 'No tax rate is set up for this location today.');
      const m = await money(c, id);
      if (m.extra !== 0) refuse(409, 'OVERPAYMENT_HELD', 'Return or void the money held beyond the total first.');
      const today = await businessDate(c);
      const rate = await rateOn(c, s.tax_location_id, today);
      const lines = (await activeLines(c, id)).map((l) => ({
        id: l.id, taxable: l.taxable, quantity: l.quantity, unitMinor: toMinor(l.unit_price), discountMinor: toMinor(l.discount_amount),
      }));
      const t = taxedByRate(lines, { stateRate: rate.state_rate, localRate: rate.local_rate, exempt: s.tax_exempt });
      if (preview) {
        const collected = m.recorded - m.returned;
        const figures = (state, local, tax, total) => ({
          state_rate_percent: toPercent(state), local_rate_percent: toPercent(local), tax_total: tax, total,
          to_collect: fromMinor(Math.max(toMinor(total) - collected, 0)),
        });
        return {
          held: figures(s.state_rate, s.local_rate, s.tax_total, s.total),
          current: figures(rate.state_rate, rate.local_rate, fromMinor(t.tax), fromMinor(t.total)),
          collected: fromMinor(collected), below_collected: t.total < collected,
        };
      }
      if (t.total < m.recorded - m.returned) {
        refuse(409, 'TOTAL_BELOW_COLLECTED', 'At the current rate the total would be less than the money already received. Return the difference first, or keep the held figures.',
          { total_at_current_rate: fromMinor(t.total), collected: fromMinor(m.recorded - m.returned) });
      }
      await c.query("SET LOCAL pos.reprice = 'on'");
      for (const l of t.lines) await c.query('UPDATE sale_lines SET tax_amount = $2 WHERE id = $1', [l.id, fromMinor(l.taxMinor)]);
      await setTotals(c, id, t);
      await c.query('UPDATE sales SET state_rate = $2, local_rate = $3, tax_rate_id = $4, tax_date = $5, version = version + 1 WHERE id = $1',
        [id, rate.state_rate, rate.local_rate, rate.id, today]);
      await audit(c, 'SALE_REPRICED', id, actor, {
        reason,
        last_payment_id: (await first(c, 'SELECT coalesce(max(id), 0) AS n FROM payments WHERE sale_id = $1', [id])).n,
        before: { state_rate: s.state_rate, local_rate: s.local_rate, tax_total: s.tax_total, total: s.total, to_collect: fromMinor(Math.max(toMinor(s.total) - (m.recorded - m.returned), 0)) },
        after: { state_rate: rate.state_rate, local_rate: rate.local_rate, tax_total: fromMinor(t.tax), total: fromMinor(t.total), to_collect: fromMinor(t.total - (m.recorded - m.returned)) },
        collected: fromMinor(m.recorded - m.returned),
      });
      return view(c, id);
    });
  }

  // Owner only: a sale that already happened, entered in one step with what was actually charged and collected.
  async function createHistorical(input, actor) {
    const prices = await catalogue(input.lines);
    return once(input, (hash) => transaction((c) => historicalIn(c, input, actor, hash, prices)));
  }

  // The past sale itself, inside the caller's transaction. A website request (POS-8) passes `requestId`: its reserved
  // pieces are sold from RESERVED instead of AVAILABLE, and the request ends with the sale, once.
  async function historicalIn(c, input, actor, hash, prices, { requestId = null, converted = null } = {}) {
    const today = await businessDate(c);
    if (input.sale_date > today) refuse(400, 'FUTURE_DATE', 'A past sale cannot be dated in the future.');
    if (input.payments.some((p) => p.received_date > today)) refuse(400, 'FUTURE_DATE', 'A payment cannot be dated in the future.');
    const place = await location(c, input.tax_location_id, { retired: true, lock: true });
    const { id } = await first(c,
      `INSERT INTO sales (client_request_id, status, channel, sale_date, tax_location_id, county_code, customer_name, customer_email,
                          customer_phone, ship_to_state, ship_to_postal, tax_exempt, exempt_reference, already_reported, created_by, exempt_document_ref, order_request_id)
       VALUES ($1, 'OPEN', 'HISTORICAL', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
      [input.client_request_id, input.sale_date, input.tax_location_id, place ? place.county_code : null, input.customer.name,
        input.customer.email, input.customer.phone, input.ship_to.state, input.ship_to.postal, input.exemption.exempt,
        input.exemption.reference, input.already_reported, actor.username, input.exemption.document, requestId]);
    const resolved = [];
    for (const l of input.lines) resolved.push(await resolveLine(c, l, prices, { actor, saleId: id, historical: true }));
    const priced = withTaxable(resolved, place);
    const taxMinor = input.stateTaxMinor + input.localTaxMinor;
    if (taxMinor > 0 && (input.exemption.exempt || !priced.some((l) => l.taxable && net(l) > 0))) {
      refuse(400, 'TAX_WITHOUT_TAXABLE_LINE', 'Tax was entered, but nothing on this sale is taxable.');
    }
    if (taxMinor > 0 && !place) refuse(400, 'TAX_LOCATION_REQUIRED', 'Choose where the sale took place: tax was collected on it.');
    const taxableMinor = priced.reduce((a, l) => a + (l.taxable ? net(l) : 0), 0);
    if (Math.max(input.stateTaxMinor, input.localTaxMinor) > Math.round(taxableMinor * MAX_PERCENT / 100)) {
      refuse(400, 'TAX_TOO_HIGH', `The state or local tax entered is more than ${MAX_PERCENT}% of the taxable amount. Check the figures.`);
    }
    const t = totals(priced, { taxMinor, stateTaxMinor: input.stateTaxMinor, exempt: input.exemption.exempt });
    const received = input.payments.reduce((a, p) => a + p.amountMinor, 0);
    if (received !== t.total) {
      refuse(409, 'PAYMENT_INCOMPLETE', 'The payments must add up to the total of the past sale.', { total: fromMinor(t.total), verified: fromMinor(received) });
    }
    const transferred = new Set(unitIds(t.lines.filter((l) => l.reserved_for_request)));
    const units = await lockUnits(c, unitIds(t.lines), (u) => (transferred.has(u.id) ? 'RESERVED' : 'AVAILABLE'));
    await writeLines(c, id, t.lines, 1, actor);
    await setTotals(c, id, t);
    let n = 0;
    for (const p of input.payments) {
      n += 1;
      await c.query(
        `INSERT INTO payments (sale_id, kind, method, amount, status, reference, client_request_id, received_at, verified_by, verified_at, note, created_by, fee_estimated, chase_channel)
         VALUES ($1, 'PAYMENT', $2, $3, 'VERIFIED', $4, $5, ($6::date + time '12:00') AT TIME ZONE '${BUSINESS_TIME_ZONE}', $7, now(), 'Entered with a past sale', $7, $8, $9)`,
        [id, p.method, fromMinor(p.amountMinor), p.reference, `history.${id}.${n}`, p.received_date || input.sale_date, actor.username,
          await estimateFee(c, p.method, p.chase_channel, p.amountMinor, p.received_date || input.sale_date), p.chase_channel]);
    }
    await moveUnits(c, units, 'SOLD', 'SOLD', id, `Past sale #${id} dated ${input.sale_date}`, actor);
    await captureCosts(c, id);
    await c.query("UPDATE sales SET status = 'COMPLETED', completed_by = $2, completed_at = now() WHERE id = $1", [id, actor.username]);
    await audit(c, 'HISTORICAL_SALE', id, actor, { request_hash: hash, total: fromMinor(t.total), discounts: givenDiscounts(t.lines), sale_date: input.sale_date, units: units.map((u) => u.id), ...(requestId ? { order_request_id: requestId } : {}) });
    if (requestId) {
      await audit(c, 'REQUEST_CONVERTED', id, actor, { ...converted, order_request_id: requestId, past_sale: true, sale_date: input.sale_date });
      await finishRequest(c, requestId, t.lines, id, actor, new Map(((converted && converted.reserved_decisions) || []).map((d) => [d.item_id, d.decision])));
    }
    return view(c, id);
  }

  return { list, get: (id) => view(pool, id), createDraft, updateDraft, hold, cancel, complete, createHistorical, reconciliation, reprice, offerings, transaction, businessDate,
    core: { pool, transaction, view, lockSale, money, paidInFullOnce, enteredMoney, agreedAfterPayment, businessDate, isOwner, shownLines: SHOWN_LINES, timeZone: BUSINESS_TIME_ZONE },
    // What a website request needs to become a sale (server/sales/requests.js).
    cart: { rows, first, audit, catalogue, listCents, writeCart, holdIn, once, historicalIn, moveUnits, lockUnits } };
}

module.exports = { createRepository, BUSINESS_TIME_ZONE };
