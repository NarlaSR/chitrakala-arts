'use strict';
// ARCH-POS-01 (POS-12): one period's books, side by side, from one picture of the database: profit, sales tax, money and
// the differences between them. Read only. A figure that is not known keeps the whole statement PROVISIONAL; nothing
// unknown is shown as zero without saying so.
const reportModule = require('./report');
const { plural, named } = require('./sharedReasons');
const tax = require('./taxReport');
const { standingFilings, unfiledMonths, electedBasis, bankCheck } = require('./taxRecords');
const { signed, out, sum } = require('./amounts');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const LOCAL_DAY = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date`;

// Why the sales tax worksheet's total sales differ from the profit report's net sales, line by line. What is left after
// these is a discrepancy and is shown as one.
function bridge(profit, figures, data, x) {
  const net = (i) => i.exempt + i.taxable;
  const within = tax.compute(data, { from: x.from, to: x.to, basis: 'ACCRUAL' });
  const own = within.items.filter((i) => i.type === 'SALE' || i.type === 'CORRECTION');
  const value = (i) => signed(i.exempt) + signed(i.taxable);
  const outside = sum(own.filter((i) => i.scope === 'OUTSIDE'), value);
  const reported = sum(within.left_out.already_reported.filter((i) => i.type !== 'REFUND'), value);
  const returnsByDate = signed(profit.sales.returns_and_allowances);
  const refunded = signed(within.summary.returned_exempt) + signed(within.summary.returned_taxable);
  const expected = signed(profit.sales.net_sales) + returnsByDate - refunded - reported - outside;
  const actual = signed(within.summary.total_sales);
  return {
    profit_net_sales: profit.sales.net_sales,
    add_returns_by_return_date: out(returnsByDate),
    less_returns_refunded_in_period: out(-refunded),
    less_already_reported: out(-reported),
    less_outside_georgia: out(-outside),
    worksheet_total_sales: within.summary.total_sales,
    unexplained: out(actual - expected),
  };
}

// The same tie for sales tax, on the sale-date basis, with the other side read straight from the sales, reversals and
// refunds: the worksheet's net tax against what the records charged, took back and refunded for Georgia.
async function taxBridge(q, data, x) {
  const [r] = await rowsOf(q,
    `WITH georgia AS (SELECT s.id, s.tax_total, s.sale_date, s.already_reported FROM sales s LEFT JOIN tax_locations t ON t.id = s.tax_location_id
                       WHERE s.status IN ('COMPLETED', 'REFUNDED') AND coalesce(t.state, 'GA') = 'GA')
     SELECT coalesce((SELECT sum(tax_total) FROM georgia WHERE sale_date BETWEEN $1 AND $2 AND NOT already_reported), 0) AS charged,
            coalesce((SELECT sum(v.tax_amount) FROM sale_returns_live v JOIN georgia g ON g.id = v.sale_id
                       WHERE v.kind = 'CORRECTION' AND NOT g.already_reported AND g.sale_date BETWEEN $1 AND $2), 0) AS reversed,
            coalesce((SELECT sum(p.refund_tax_amount) FROM payments p JOIN georgia g ON g.id = p.sale_id
                       WHERE p.kind = 'REFUND' AND p.for_return AND p.status <> 'VOID' AND ${LOCAL_DAY('p.received_at')} BETWEEN $1 AND $2), 0) AS refunded,
            coalesce((SELECT sum(round(v.tax_amount * least(coalesce((SELECT sum(p.amount) FROM payments p WHERE p.sale_id = s.id AND p.kind = 'PAYMENT' AND p.status <> 'VOID'), 0), s.total)
                                       / nullif(s.total, 0), 2))
                        FROM sale_returns_live v JOIN georgia g ON g.id = v.sale_id JOIN sales s ON s.id = v.sale_id
                       WHERE v.kind = 'CORRECTION' AND NOT g.already_reported AND g.sale_date BETWEEN $1 AND $2), 0) AS kept`, [x.from, x.to]);
  const within = tax.compute(data, { from: x.from, to: x.to, basis: 'ACCRUAL' });
  const ofGeorgia = (list) => sum(list.filter((i) => i.scope !== 'OUTSIDE'), (i) => -signed(i.tax));
  const late = ofGeorgia(within.left_out.late_refunds);
  const actual = signed(within.summary.tax_collected);
  const expected = signed(r.charged) - signed(r.reversed) + signed(r.kept) - signed(r.refunded) + late;
  return {
    charged_in_records: out(signed(r.charged)),
    less_reversed_sales: out(-signed(r.reversed)),
    add_tax_collected_on_reversed_sales: out(signed(r.kept)),
    less_refunded_in_period: out(-signed(r.refunded)),
    add_refunds_not_deducted_late: out(late),
    worksheet_tax_collected: within.summary.tax_collected,
    unexplained: out(actual - expected),
  };
}

// What happened in the period that a total alone does not show.
function events(profit, data, x, chargebackRows) {
  const past = data.sales.filter((s) => s.channel === 'HISTORICAL' && (s.status === 'COMPLETED' || s.status === 'REFUNDED') && s.sale_date >= x.from && s.sale_date <= x.to);
  const lost = chargebackRows.filter((c) => c.day >= x.from && c.day <= x.to);
  return {
    past_sales: { count: past.length, total: out(sum(past, (s) => signed(s.total))) },
    reopened_sales: profit.open_items.reopened_sales.map((s) => ({ sale_id: s.sale_id, status: s.status, total: s.total })),
    returns_and_allowances: profit.sales.returns_and_allowances,
    reversed_sales: profit.sales.corrections,
    chargebacks_recorded: { count: lost.length, total: out(sum(lost, (c) => signed(c.amount))) },
    chargebacks_on_statements_to_review: (profit.statements ? profit.statements.review : []).filter((r) => r.review === 'CHARGEBACK').length,
    kept_deposits: { count: profit.kept_deposits.count, amount: profit.kept_deposits.amount, waiting_for_tax_review: profit.kept_deposits.pending_count },
    costs_recorded_after_period: profit.costs_recorded_after_period,
  };
}

// Sales of the period, and cancelled ones, where the money held is not what the sale says it should be.
async function moneyDifferences(q, x) {
  const rows = await rowsOf(q,
    `SELECT s.id AS sale_id, s.status, s.total, s.sale_date::text AS sale_date,
            coalesce((SELECT sum(CASE WHEN p.kind = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.sale_id = s.id AND p.status <> 'VOID'), 0) AS held,
            coalesce((SELECT sum(r.refund_due) FROM sale_returns_live r WHERE r.sale_id = s.id), 0) AS returned,
            coalesce((SELECT sum(f.amount) FROM deposit_forfeitures_live f WHERE f.sale_id = s.id), 0) AS kept
       FROM sales s
      WHERE (s.status IN ('COMPLETED', 'REFUNDED') AND s.sale_date BETWEEN $1 AND $2)
         OR (s.status = 'CANCELLED' AND ${LOCAL_DAY('s.cancelled_at')} <= $2)
      ORDER BY s.id`, [x.from, x.to]);
  return rows.map((r) => {
    const earned = r.status !== 'CANCELLED';
    const expected = earned ? signed(r.total) - signed(r.returned) : signed(r.kept);
    return { sale_id: r.sale_id, status: r.status, held: r.held, expected: out(expected), difference: out(signed(r.held) - expected) };
  }).filter((r) => signed(r.difference) !== 0);
}

const setAside = (q, x) => rowsOf(q,
  `SELECT m.classification, sum(i.amount) AS total, count(*)::int AS lines
     FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id JOIN bank_transactions b ON b.id = i.bank_transaction_id
    WHERE m.kind = 'NO_RECORD' AND m.reversed_at IS NULL AND b.txn_date BETWEEN $1 AND $2 GROUP BY m.classification ORDER BY m.classification`, [x.from, x.to]);

async function build(q, records, x) {
  const profit = await reportModule.build(q, reportModule.filters({ from: x.from, to: x.to }));
  const data = await tax.load(q);
  const figures = tax.compute(data, x);
  const filings = standingFilings(await records.filings(q));
  const payments = await records.payments(q);
  const live = payments.filter((p) => !p.reversed_at);

  // Where every filed period up to the end of this one stands.
  const periods = new Map();
  for (const f of filings.filter((f) => f.period_start <= x.to)) periods.set(`${f.period_start}|${f.period_end}`, f);
  const filed = [...periods.values()].map((latest) => {
    const paid = sum(live.filter((p) => p.period_start === latest.period_start && p.period_end === latest.period_end), (p) => signed(p.amount));
    const all = filings.filter((f) => f.period_start === latest.period_start && f.period_end === latest.period_end);
    const changed = records.standing(data, all, payments.filter((p) => p.period_start === latest.period_start && p.period_end === latest.period_end));
    return { period_start: latest.period_start, period_end: latest.period_end, revision: latest.revision, reported: latest.reported_amount, paid: out(paid),
      outstanding: out(signed(latest.reported_amount) - paid), changed_since_filing: changed.changed_since_filing };
  });

  const s = figures.summary;
  const differences = await moneyDifferences(q, x);
  const tie = bridge(profit, figures, data, x);
  const taxTie = await taxBridge(q, data, x);
  const reasons = [...profit.reasons, ...figures.reasons];
  if (signed(tie.unexplained) !== 0) reasons.push('Sales in the profit report and in the tax worksheet differ by an amount that is not explained.');
  if (signed(taxTie.unexplained) !== 0) reasons.push('Sales tax in the worksheet and in the sales and refunds differs by an amount that is not explained.');
  // A sale the worksheet already names as holding money that should go back is not warned about a second time.
  const owed_named = new Set(figures.customer_money.map((o) => o.sale_id));
  const others = differences.map((d) => d.sale_id).filter((id) => !owed_named.has(id));
  if (others.length) {
    const who = named(others);
    reasons.push(`${who[0].toUpperCase()}${who.slice(1)} ${others.length === 1 ? 'holds more or less money than it' : 'hold more or less money than they'} should.`);
  }
  const bank = await bankCheck(q);
  const within = (day) => day >= x.from && day <= x.to;
  const unrecorded = bank.unconfirmed_lines.filter((l) => within(l.date));
  const unseen = bank.unconfirmed_payments.filter((p) => within(p.paid_on));
  const unallocated = bank.unallocated.filter((p) => within(p.paid_on));
  if (unrecorded.length) reasons.push(`${plural(unrecorded.length, 'statement line classified as a tax payment is', 'statement lines classified as tax payments are')} not matched to a recorded tax payment.`);
  if (unseen.length) reasons.push(`${plural(unseen.length, 'recorded tax payment is', 'recorded tax payments are')} not matched to a statement line.`);
  if (unallocated.length) reasons.push(`$${out(sum(unallocated, (p) => p.total - p.allocated))} of money paid to the state is not recorded against any period.`);
  const changed = filed.filter((f) => f.changed_since_filing);
  if (changed.length) reasons.push(`${plural(changed.length, 'filed period has', 'filed periods have')} changed since filing.`);
  // The money that actually left: each payment once, at its whole amount.
  const paidInPeriod = sum([...bank.payments.values()].filter((p) => within(p.paid_on)), (p) => p.total);
  const owed = sum(filed, (f) => Math.max(signed(f.outstanding), 0));
  const unfiled = unfiledMonths(data, filings, electedBasis(filings) || x.basis, x.to);
  const unfiledEstimate = sum(unfiled, (m) => Math.max(signed(m.now.summary.estimated_due), 0));
  // The month still running is neither filed nor due: shown apart, so that an outstanding total beside it is not misread.
  const openStart = `${data.today.slice(0, 7)}-01`;
  const openEnd = tax.monthEnd(openStart);
  const openMonth = x.from <= openStart && x.to >= openStart && openEnd >= data.today
    && !filings.some((f) => f.period_start <= openEnd && f.period_end >= openStart)
    ? tax.compute(data, { from: openStart, to: openEnd, basis: electedBasis(filings) || x.basis })
    : null;
  const unfiledCredit = sum(unfiled, (m) => Math.max(-signed(m.now.summary.estimated_due), 0));
  return {
    period: { from: x.from, to: x.to },
    basis: x.basis,
    status: reasons.length ? 'PROVISIONAL' : 'FINAL',
    reasons: [...new Set(reasons)],
    cancelled_shipments: profit.operating.cancelled_shipments.shipments,
      cancelled_shipment_changes: profit.operating.cancelled_shipments.late_changes,
    // Says how much of the profit block is known. Kept beside it: the reconciliation file lists every key of `profit`.
    profit_scope: {
      costed_lines: profit.sales.costed_lines,
      operating_without_rate: profit.operating.expenses_without_rate.filter((e) => e.nature === 'OPERATING').length,
      operating_categories: profit.operating.expenses_by_category.length,
      // ARCH-POS-14: what tells "none", "unknown", "partly known" and a confirmed zero apart.
      fee_entries: profit.operating.fee_entries,
      payments_with_known_fee: profit.operating.payments_with_known_fee,
      refunds_without_fee: profit.operating.payments_without_fee.filter((p) => p.kind === 'REFUND').length,
      processing_fees_actual: profit.operating.processing_fees_actual,
      payments_with_estimated_fee: profit.operating.payments_with_estimated_fee,
      fees_charged: profit.operating.fees_charged,
      estimated_cost_lines: profit.sales.estimated_cost_lines,
      use_tax_undecided: profit.operating.use_tax_undecided,
      pieces_estimated: profit.operating.written_off.filter((w) => w.cost_status === 'ESTIMATED').length,
      losses_with_cost: profit.operating.losses_with_cost,
      losses_without_cost: profit.operating.losses_without_cost,
      pieces_without_cost: profit.operating.pieces_without_cost,
      pieces_recovered: profit.operating.written_off.filter((w) => w.recovered).length,
    },
    profit: {
      net_sales: profit.sales.net_sales, cogs: profit.sales.cogs, cogs_estimated: profit.sales.cogs_estimated, missing_cost_lines: profit.sales.missing_cost_lines,
      missing_cost_net_sales: profit.sales.missing_cost_net_sales, gross_profit: profit.sales.gross_profit,
      expenses: profit.operating.expenses, processing_fees: profit.operating.processing_fees, processing_fees_estimated: profit.operating.processing_fees_estimated,
      payments_without_fee: profit.operating.payments_without_fee.length, inventory_losses: profit.operating.inventory_losses,
      cancelled_shipment_costs: profit.operating.cancelled_shipment_costs,
      use_tax: profit.operating.use_tax, tax_penalties: profit.operating.tax_penalties, vendor_compensation: profit.operating.vendor_compensation,
      operating_profit: profit.operating.operating_profit, eligible_kept_deposits: profit.operating.eligible_kept_deposits, overall_profit: profit.operating.overall_profit,
    },
    tax: {
      charged: s.tax_charged, refunded: s.tax_refunded, corrected: s.tax_corrected, kept_on_reversed: s.tax_kept_on_reversed,
      returned_on_reversed: s.tax_returned_on_reversed, collected: s.tax_collected, kept_deposit_tax: s.kept_deposit_tax,
      adjustments: s.adjustments, use_tax: out(signed(s.use_tax_state) + signed(s.use_tax_local)), estimated_due: s.estimated_due,
      paid_to_state_in_period: out(paidInPeriod),
      filed_outstanding: out(owed), filed_overpaid: out(sum(filed, (f) => Math.max(-signed(f.outstanding), 0))), filed,
      unfiled_months: unfiled.filter((m) => signed(m.now.summary.estimated_due) > 0).length, unfiled_estimate: out(unfiledEstimate),
      unfiled_credit: out(unfiledCredit),
      outstanding_total: out(owed + unfiledEstimate),
      unfiled_undecided: sum(unfiled, (m) => tax.undecidedPurchases(m.now)),
      open_month: openMonth && { period_start: openStart, period_end: openEnd, estimated_due: openMonth.summary.estimated_due, undecided: tax.undecidedPurchases(openMonth) },
    },
    money: {
      received: profit.cash.received, returned: profit.cash.returned, tax_paid: out(paidInPeriod),
      not_expenses: profit.not_counted_spending, set_aside: await setAside(q, x),
    },
    bridge: tie,
    tax_bridge: taxTie,
    events: events(profit, data, x, data.chargebacks),
    money_differences: differences,
    tax_bank: {
      unconfirmed_lines: unrecorded,
      unconfirmed_payments: unseen.map((p) => ({ id: p.parts[0].id, paid_on: p.paid_on, amount: out(p.total), reference: p.reference, suggested: p.suggestions.some((s) => s.suggested) })),
      unallocated: unallocated.map((p) => ({ id: p.parts[0].id, paid_on: p.paid_on, total: out(p.total), unallocated: out(p.total - p.allocated), reference: p.reference })),
    },
  };
}

function createBooks(records) {
  return { books: (x) => records.snapshot((q) => build(q, records, x)) };
}

module.exports = { createBooks, build };
