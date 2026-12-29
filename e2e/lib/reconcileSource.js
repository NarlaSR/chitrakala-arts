'use strict';
// ARCH-POS-14: what the records say, for the cross-report reconciliation check. It reads the tables and adds them up here,
// sharing no code with the application's reports (server/finance), so that a mistake there cannot also be made here.
// It reads only. Anything it cannot work out stops it with a message: it never guesses a figure.
const crypto = require('node:crypto');
const { toCents, bySale } = require('./reconcile');

const ZONE = 'America/New_York';
const DAY = (column) => `(${column} AT TIME ZONE '${ZONE}')::date::text`;
// Every table a money figure comes from. Their rows, hashed, are the snapshot: any write between captures changes it.
const TABLES = ['sales', 'sale_lines', 'payments', 'sale_returns', 'sale_return_lines', 'sale_return_reversals', 'deposit_forfeitures',
  'deposit_forfeiture_reversals', 'finance_entries', 'inventory_write_offs', 'unit_costs', 'use_tax_items', 'shipments', 'shipment_expenses',
  'shipment_invoicing_audit', 'tax_filings', 'tax_payments', 'bank_transactions', 'bank_matches', 'bank_match_items'];

const all = async (db, sql, params = []) => (await db.query(sql, params)).rows;
const cents = (value) => {
  const found = toCents(value);
  if (typeof found !== 'number') throw new Error(`the records hold an amount that is not a number: ${value}`);
  return found;
};
const total = (rows, of) => rows.reduce((sum, row) => sum + of(row), 0);

async function snapshotOf(db) {
  const hash = crypto.createHash('sha256');
  for (const table of TABLES) {
    const [{ rows }] = await all(db, `SELECT coalesce(string_agg(t::text, E'\n' ORDER BY t::text), '') AS rows FROM ${table} t`);
    hash.update(`${table}\n${rows}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

async function sourceOf(db, { from, to, basis = 'ACCRUAL', build }) {
  const inPeriod = (day) => day !== null && day >= from && day <= to;

  const sales = await all(db, `SELECT s.id, s.status, s.sale_date::text AS sale_date, s.subtotal, s.discount_total, s.tax_total, s.total, s.tax_exempt, t.state
                                 FROM sales s LEFT JOIN tax_locations t ON t.id = s.tax_location_id`);
  const saleOf = new Map(sales.map((s) => [s.id, s]));
  const earned = (s) => ['COMPLETED', 'REFUNDED'].includes(s.status);

  const payments = (await all(db, `SELECT id, sale_id, kind, method, amount, status, fee_amount, fee_estimated, ${DAY('received_at')} AS date FROM payments ORDER BY id`))
    .map((p) => ({ ...p, cents: cents(p.amount), fee: p.fee_amount ?? p.fee_estimated }));
  const live = payments.filter((p) => p.status !== 'VOID');
  const periodEntries = live.filter((p) => inPeriod(p.date));
  const received = periodEntries.filter((p) => p.kind !== 'REFUND');
  const refunds = periodEntries.filter((p) => p.kind === 'REFUND');
  // No fee is expected on a card refund. Every other entry without one is missing it: unknown, not nothing.
  const feeMissing = periodEntries.filter((p) => p.fee === null && !(p.kind === 'REFUND' && p.method === 'CHASE'));
  const feeKnown = periodEntries.filter((p) => p.fee !== null);
  const fees = { cents: total(feeKnown, (p) => cents(p.fee)), known: feeKnown.length, missing: feeMissing.length };

  const returned = await all(db, `SELECT r.id, r.sale_id, r.kind, r.returned_on::text AS returned_on, r.goods_amount, r.tax_amount FROM sale_returns r
                                    WHERE NOT EXISTS (SELECT 1 FROM sale_return_reversals v WHERE v.return_id = r.id)`);
  const lines = await all(db, `SELECT l.id, l.sale_id, l.line_type, l.quantity, l.unit_price, l.discount_amount, l.active, l.returned_at, l.cost_amount, l.cost_status FROM sale_lines l`);
  const adjustments = await all(db, "SELECT id, sale_line_id, amount, cost_status FROM finance_entries WHERE kind = 'COST_ADJUSTMENT' ORDER BY id");
  const taken = await all(db, `SELECT x.sale_line_id, x.quantity, r.kind, r.returned_on::text AS returned_on, x.goods_amount FROM sale_return_lines x JOIN sale_returns r ON r.id = x.return_id
                                 WHERE NOT EXISTS (SELECT 1 FROM sale_return_reversals v WHERE v.return_id = r.id)`);
  let gross = 0; let discounts = 0; let returns = 0; let corrections = 0; let cogs = 0; let costed = 0; let uncosted = 0; let estimatedLines = 0;
  const costLines = [];
  for (const line of lines) {
    const sale = saleOf.get(line.sale_id);
    if (!earned(sale)) continue;
    const soldNow = (line.active || line.returned_at !== null) && inPeriod(sale.sale_date);
    const back = taken.filter((x) => x.sale_line_id === line.id && inPeriod(x.kind === 'CORRECTION' ? sale.sale_date : x.returned_on));
    if (!soldNow && !back.length) continue;
    let pieces = soldNow && line.line_type !== 'DELIVERY' ? 1 : 0;
    if (soldNow) { gross += line.quantity * cents(line.unit_price); discounts += cents(line.discount_amount); }
    for (const x of back) {
      if (x.kind === 'CORRECTION') corrections += cents(x.goods_amount); else returns += cents(x.goods_amount);
      if (line.line_type === 'UNIT' && x.quantity > 0) pieces -= 1;
      if (line.line_type !== 'UNIT' && x.kind === 'CORRECTION') pieces = 0;
    }
    if (pieces === 0) continue;
    const added = adjustments.filter((a) => a.sale_line_id === line.id);
    const status = added.length ? added[added.length - 1].cost_status : line.cost_status;
    if (status === 'INCOMPLETE') { uncosted += 1; costLines.push({ id: `L-${line.id}`, sale_id: line.sale_id, cents: 'UNKNOWN', status }); continue; }
    costed += 1;
    if (status === 'ESTIMATED') estimatedLines += 1;
    const cost = pieces * (cents(line.cost_amount ?? '0') + total(added, (a) => cents(a.amount)));
    cogs += cost;
    costLines.push({ id: `L-${line.id}`, sale_id: line.sale_id, cents: cost, status });
  }
  const netSales = gross - discounts - returns - corrections;

  const expenses = await all(db, `SELECT e.id, e.amount, e.reverses_id, e.entry_date::text AS date, EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) AS reversed
                                    FROM finance_entries e WHERE e.kind = 'EXPENSE' AND e.nature = 'OPERATING'`);
  const spent = expenses.filter((e) => inPeriod(e.date));
  const expensesKnown = spent.filter((e) => e.amount !== null);
  const operating = { cents: total(expensesKnown, (e) => cents(e.amount)), known: expensesKnown.length, missing: spent.filter((e) => e.amount === null && !e.reversed).length };

  const writeOffs = await all(db, `SELECT w.id, w.written_off_on::text AS date, c.amount FROM inventory_write_offs w JOIN physical_inventory u ON u.id = w.physical_inventory_id
      LEFT JOIN LATERAL (SELECT amount FROM unit_costs WHERE physical_inventory_id = u.id ORDER BY version DESC LIMIT 1) c ON true
     WHERE w.reversed_at IS NULL AND NOT EXISTS (SELECT 1 FROM shipments s JOIN shipment_expenses x ON x.shipment_id = s.id AND x.status = 'ACTIVE' WHERE s.id = u.shipment_id AND s.status = 'CANCELLED')`);
  const gone = writeOffs.filter((w) => inPeriod(w.date));
  const losses = { cents: total(gone.filter((w) => w.amount !== null), (w) => cents(w.amount)), known: gone.filter((w) => w.amount !== null).length, missing: gone.filter((w) => w.amount === null).length };

  // Cancelled shipments: what was paid counts on the cancellation date, what was got back on the later of the two dates.
  const paidOut = await all(db, `SELECT x.id, x.amount, x.currency, s.notes, ${DAY("(s.updated_at AT TIME ZONE current_setting('TimeZone'))")} AS changed_on
                                   FROM shipment_expenses x JOIN shipments s ON s.id = x.shipment_id WHERE x.status = 'ACTIVE' AND s.status = 'CANCELLED'`);
  const backs = await all(db, `SELECT a.expense_id, a.details FROM shipment_invoicing_audit a WHERE a.action = 'RECOVERY_RECORDED'
                                 AND NOT EXISTS (SELECT 1 FROM shipment_invoicing_audit r WHERE r.action = 'RECOVERY_REVERSED' AND (r.details->>'recovery_id')::int = a.id)`);
  let paid = 0; let recovered = 0;
  for (const cost of paidOut) {
    if (cost.currency !== 'USD') throw new Error('a cancelled shipment cost in rupees: this check does not convert money');
    const stamp = [...String(cost.notes || '').matchAll(/^Cancelled by .*? at (\d{4}-\d\d-\d\dT[\d:.]+Z):/gm)].pop();
    const on = stamp ? new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date(stamp[1])) : cost.changed_on;
    if (inPeriod(on)) paid += cents(cost.amount);
    for (const b of backs.filter((x) => x.expense_id === cost.id)) {
      if (b.details.currency !== 'USD') throw new Error('a recovery in rupees: this check does not convert money');
      if (inPeriod(b.details.received_on > on ? b.details.received_on : on)) recovered += cents(b.details.amount);
    }
  }

  const useTax = await all(db, 'SELECT id, determination, use_date::text AS date, state_tax, local_tax FROM use_tax_items WHERE reversed_at IS NULL');
  const used = useTax.filter((u) => inPeriod(u.date));
  const taxable = used.filter((u) => u.determination === 'TAXABLE');
  const purchases = { cents: total(taxable, (u) => cents(u.state_tax) + cents(u.local_tax)), known: taxable.length, missing: used.filter((u) => u.determination === 'UNDECIDED').length };

  const kept = await all(db, `SELECT f.id, f.sale_id, f.amount, f.forfeited_on::text AS date, f.tax_review, f.tax_adjustment FROM deposit_forfeitures f
                                WHERE NOT EXISTS (SELECT 1 FROM deposit_forfeiture_reversals v WHERE v.forfeiture_id = f.id) ORDER BY f.id`);
  const keptNow = kept.filter((k) => inPeriod(k.date));
  const eligibleKept = total(keptNow.filter((k) => k.tax_review === 'REVIEWED'), (k) => cents(k.amount) - cents(k.tax_adjustment ?? '0'));

  // Money on sales not completed, at the end of the period: paid in, less what went back or was kept.
  const held = sales.filter((s) => ['OPEN', 'DRAFT'].includes(s.status)).map((s) => ({ id: s.id,
    cents: total(live.filter((p) => p.sale_id === s.id && p.date <= to), (p) => (p.kind === 'REFUND' ? -p.cents : p.cents))
      - total(kept.filter((k) => k.sale_id === s.id && k.date <= to), (k) => cents(k.amount)) })).filter((h) => h.cents !== 0);

  // The tax worksheet: Georgia sales by sale date, less returns by return date. Sales delivered elsewhere are set apart.
  const inState = (s) => s.state === 'GA';
  const soldSales = sales.filter((s) => earned(s) && inPeriod(s.sale_date));
  const backNow = returned.filter((r) => inPeriod(r.returned_on) && saleOf.get(r.sale_id).status !== 'CANCELLED');
  const side = (georgia) => {
    const mine = soldSales.filter((s) => inState(s) === georgia);
    const gone_ = backNow.filter((r) => inState(saleOf.get(r.sale_id)) === georgia);
    return {
      gross: total(mine, (s) => cents(s.subtotal)),
      taxable: total(mine.filter((s) => !s.tax_exempt), (s) => cents(s.subtotal) - cents(s.discount_total)) - total(gone_, (r) => cents(r.goods_amount)),
      collected: total(mine, (s) => cents(s.tax_total)) - total(gone_, (r) => cents(r.tax_amount)),
      charged: total(mine, (s) => cents(s.tax_total)),
      totalSales: total(mine, (s) => cents(s.subtotal) - cents(s.discount_total)) - total(gone_, (r) => cents(r.goods_amount)),
    };
  };
  const ga = side(true);
  const outside = side(false);

  const receivedCents = total(received, (p) => p.cents);
  const returnedCents = total(refunds, (p) => p.cents);
  const heldCents = total(held, (h) => h.cents);
  const keptCents = total(keptNow, (k) => cents(k.amount));
  const cancelledLoss = paid - recovered;
  const operatingProfit = netSales - cogs - operating.cents - fees.cents - losses.cents - cancelledLoss - purchases.cents;
  const missingFeeRefunds = feeMissing.filter((p) => p.kind === 'REFUND').length;
  const estimatedDue = { cents: ga.collected + purchases.cents, known: ga.collected + purchases.cents === 0 ? 0 : 1, missing: purchases.missing };
  const everyExpense = await all(db, "SELECT id, nature, amount, entry_date::text AS date FROM finance_entries WHERE kind = 'EXPENSE' ORDER BY id");
  const counts = async (sql) => Number((await all(db, sql, [from, to]))[0].n);
  const adjustmentRows = await counts("SELECT count(*) AS n FROM finance_entries WHERE kind = 'TAX_ADJUSTMENT' AND entry_date BETWEEN $1 AND $2");
  const filingRows = await counts(`SELECT (SELECT count(*) FROM tax_filings WHERE period_start <= $2 AND period_end >= $1)
                                        + (SELECT count(*) FROM tax_payments WHERE period_start <= $2 AND period_end >= $1) AS n`);

  const record = (p) => ({ id: `P-${p.id}`, sale_id: p.sale_id, cents: p.cents, date: p.date, status: p.status, fee: p.fee === null ? 'UNKNOWN' : cents(p.fee) });
  return {
    snapshot: await snapshotOf(db), build, from, to, basis, timeZone: ZONE,
    figures: {
      received: receivedCents, returned: returnedCents,
      payment_count: received.length, refund_count: refunds.length,
      fees, missing_fee_payments: feeMissing.length - missingFeeRefunds, missing_fee_refunds: missingFeeRefunds, missing_fees: feeMissing.length,
      gross_sales: gross, returns_and_allowances: returns, net_sales: netSales,
      cogs: { cents: cogs, known: costed, missing: uncosted }, missing_cost_lines: uncosted, estimated_cost_lines: estimatedLines,
      operating_expenses: operating, expenses_without_rate: operating.missing,
      losses, losses_without_cost: losses.missing,
      cancelled_paid: paid, cancelled_recovered: recovered, cancelled_loss: cancelledLoss,
      use_tax: purchases, use_tax_undecided: purchases.missing,
      operating_profit: operatingProfit, overall_profit: operatingProfit + eligibleKept, eligible_kept: eligibleKept,
      kept_amount: keptCents, kept_count: keptNow.length, held: heldCents,
      ga_gross: ga.gross, ga_taxable: ga.taxable, ga_tax_charged: ga.charged, ga_tax_collected: ga.collected, ga_total_sales: ga.totalSales,
      estimated_due: estimatedDue,
      outside_gross: outside.gross, outside_taxable: outside.taxable, outside_tax_collected: outside.collected,
      unexplained: 0, unexplained_tax: 0,
      tax_adjustment_entries: adjustmentRows, filing_entries: filingRows,
    },
    records: {
      payments: received.map(record),
      refunds: refunds.map(record),
      fees_unknown: feeMissing.map((p) => ({ id: `P-${p.id}`, sale_id: p.sale_id, cents: p.cents, date: p.date })),
      held: held.map((h) => ({ id: h.id, cents: h.cents })),
      kept: bySale(keptNow.map((k) => ({ id: k.sale_id, cents: cents(k.amount), review: k.tax_review }))),
      sales: soldSales.map((s) => ({ id: s.id, cents: cents(s.subtotal), tax: cents(s.tax_total), scope: inState(s) ? 'GA' : 'OUTSIDE' })),
      expenses: everyExpense.filter((e) => inPeriod(e.date)).map((e) => ({ id: `E-${e.id}`, cents: e.amount === null ? 'UNKNOWN' : cents(e.amount), date: e.date, nature: e.nature })),
      cost_lines: costLines,
      use_tax_items: used.map((u) => ({ id: `U-${u.id}`, determination: u.determination,
        cents: u.determination === 'TAXABLE' ? cents(u.state_tax) + cents(u.local_tax) : u.determination === 'UNDECIDED' ? 'UNKNOWN' : 0 })),
    },
    // Money in less money back must be what the completed sales are worth after returns, plus what is held or kept.
    // Money is counted over all time here, so the scenario must have no money outside the period.
    ties: [{ name: 'money received less returned = completed sales after returns + held + kept',
      left: receivedCents - returnedCents,
      right: total(sales.filter(earned), (s) => cents(s.total)) - total(returned.filter((r) => earned(saleOf.get(r.sale_id))), (r) => cents(r.goods_amount) + cents(r.tax_amount)) + heldCents + keptCents }],
  };
}

module.exports = { sourceOf, snapshotOf, TABLES };
