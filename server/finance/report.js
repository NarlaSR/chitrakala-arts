'use strict';
// ARCH-POS-01 (POS-10): the owner's profitability report. Read only, from one consistent snapshot of the database.
//
//   net sales        = gross sales − discounts − returns and allowances − corrections   (sales tax never included)
//   gross profit     = net sales − cost of goods sold
//   operating profit = gross profit − operating expenses − processing fees − inventory written off − use tax
//                      − net loss on cancelled shipments (POS-9; a net recovery adds)
//                      − tax penalties and interest + vendor's compensation (POS-12, as recorded on filed returns)
//   overall profit   = operating profit + kept deposits whose tax has been reviewed, less the tax noted on them
//
// Each figure is dated by its own transaction: sales by sale date, returns by return date, expenses by the date spent,
// fees by payment date, write-offs by write-off date (a recovery by its reversal date), kept deposits by the date kept.
//
// Revenue is earned when a sale is completed (sale date); money received is shown apart and is not revenue. An unknown
// figure is never counted as zero in silence: it makes the report PROVISIONAL and is listed. Every sales figure is built
// line by line, so the totals, the breakdowns and the detail always add up to each other.
const V = require('../invoicing/validate');
const { BUSINESS_TIME_ZONE } = require('../sales/repository');
const { signed, out, sum } = require('./amounts');
const { staleCosts } = require('./stale');
const { doubleCounts } = require('./expenses');
const returnedWork = require('./returnedWork');
const { cancelledCosts, countedShipment, hasShipmentMoney } = require('./cancelled');
const { statementOpenItems } = require('./bankViews');
const { plural, waitingForTaxReview, reversedWaitingForReview, useTaxUndecided, reopenedNotCompleted } = require('./sharedReasons');

const rowsOf = async (q, sql, params) => (await q.query(sql, params)).rows;
const EARNED = "s.status IN ('COMPLETED', 'REFUNDED')";
const LOCAL_DAY = (column) => `(${column} AT TIME ZONE '${BUSINESS_TIME_ZONE}')::date`;

function filters(query) {
  const from = V.date(query.from, 'From', { required: true });
  const to = V.date(query.to, 'To', { required: true });
  if (from > to) throw V.invalid('The period ends before it starts.', 'to');
  return {
    from, to,
    artwork_id: V.text(query.artwork_id, 'Artwork', 50),
    category: V.text(query.category, 'Category', 100),
    shipment_id: V.whole(query.shipment_id, 'Shipment', 1, 999999999),
  };
}

// What a line costs now: the captured amount plus its adjustments, with the latest status.
const LINE_FACTS = `
  l.id AS line_id, l.sale_id, l.line_type, l.title, l.size_label, l.sku, l.quantity, l.artwork_id, l.physical_inventory_id AS unit_id,
  s.sale_date::text AS sale_date, a.category, u.shipment_id, sh.reference_number AS shipment_reference,
  coalesce(l.cost_amount, 0) + coalesce(adj.total, 0) AS cost, coalesce(adj.status, l.cost_status) AS cost_status,
  coalesce(uc.known_amount, 0) AS known_cost, coalesce(adj.later, 0) AS posted_after`;
const LINE_FROM = `
  FROM sale_lines l JOIN sales s ON s.id = l.sale_id
  LEFT JOIN artworks a ON a.id = l.artwork_id
  LEFT JOIN physical_inventory u ON u.id = l.physical_inventory_id
  LEFT JOIN shipments sh ON sh.id = u.shipment_id
  LEFT JOIN LATERAL (SELECT sum(amount) AS total, (array_agg(cost_status ORDER BY id DESC))[1] AS status,
                            coalesce(sum(amount) FILTER (WHERE entry_date > $2::date), 0) AS later
                       FROM finance_entries WHERE sale_line_id = l.id AND kind = 'COST_ADJUSTMENT') adj ON true
  LEFT JOIN LATERAL (SELECT known_amount FROM unit_costs WHERE physical_inventory_id = l.physical_inventory_id ORDER BY version DESC LIMIT 1) uc ON true`;

const matches = (f) => (r) => (!f.artwork_id || r.artwork_id === f.artwork_id)
  && (!f.category || r.category === f.category) && (!f.shipment_id || r.shipment_id === f.shipment_id);

// One entry per sale line that the period touches.
async function salesLines(q, f) {
  const lines = new Map();
  const entry = (r) => {
    let line = lines.get(r.line_id);
    if (!line) {
      line = {
        line_id: r.line_id, sale_id: r.sale_id, sale_date: r.sale_date, line_type: r.line_type, title: r.title, size_label: r.size_label, sku: r.sku,
        sold: false, returned_on: null,
        artwork_id: r.artwork_id, category: r.category, unit_id: r.unit_id, shipment_id: r.shipment_id, shipment_reference: r.shipment_reference,
        cost_status: r.cost_status, cost: signed(r.cost), known_cost: signed(r.known_cost), posted_after: signed(r.posted_after),
        gross: 0, discount: 0, returns: 0, corrections: 0, pieces: 0,
      };
      lines.set(r.line_id, line);
    }
    return line;
  };
  const sold = await rowsOf(q,
    `SELECT ${LINE_FACTS}, l.quantity * l.unit_price AS gross, l.discount_amount AS discount ${LINE_FROM}
      WHERE ${EARNED} AND (l.active OR l.returned_at IS NOT NULL) AND s.sale_date BETWEEN $1 AND $2 ORDER BY l.sale_id, l.line_no`, [f.from, f.to]);
  for (const r of sold) {
    const line = entry(r);
    line.sold = true;
    line.gross = signed(r.gross);
    line.discount = signed(r.discount);
    if (r.line_type !== 'DELIVERY') line.pieces = 1;
  }
  // Returns and allowances count on the day they were made. A correction of a sale that was entered wrongly counts on the
  // sale's own date.
  const back = await rowsOf(q,
    `SELECT ${LINE_FACTS}, ret.kind, ret.returned_on::text AS returned_on, x.quantity AS back_quantity, x.goods_amount ${LINE_FROM}
       JOIN sale_return_lines_live x ON x.sale_line_id = l.id JOIN sale_returns_live ret ON ret.id = x.return_id
      WHERE ${EARNED} AND (CASE WHEN ret.kind = 'CORRECTION' THEN s.sale_date ELSE ret.returned_on END) BETWEEN $1 AND $2
      ORDER BY x.id`, [f.from, f.to]);
  for (const r of back) {
    const line = entry(r);
    if (!line.returned_on || r.returned_on > line.returned_on) line.returned_on = r.returned_on;
    if (r.kind === 'CORRECTION') line.corrections += signed(r.goods_amount); else line.returns += signed(r.goods_amount);
    // A piece that physically came back is stock again, so its cost leaves the cost of goods sold. A price given back
    // without the goods does not, and a returned made-to-order or custom work keeps its cost.
    if (r.line_type === 'UNIT' && r.back_quantity > 0) line.pieces -= 1;
    // A sale reversed as entered wrongly never happened, so made-to-order or custom work on it carries no cost either.
    if (r.line_type !== 'UNIT' && r.kind === 'CORRECTION') line.pieces = 0;
  }
  return [...lines.values()].filter(matches(f));
}

function lineFigures(l) {
  const net = l.gross - l.discount - l.returns - l.corrections;
  const missing = l.pieces !== 0 && l.cost_status === 'INCOMPLETE';
  const actual = l.cost_status === 'COMPLETE' ? l.pieces * l.cost : 0;
  const estimated = l.cost_status === 'ESTIMATED' ? l.pieces * l.cost : 0;
  return { net, missing, actual, estimated, cogs: actual + estimated, known_not_counted: missing ? l.pieces * l.known_cost : 0 };
}

const percent = (profit, net) => (net > 0 ? (Math.round((profit / net) * 10000) / 100).toFixed(2) : null);

function totals(lines) {
  const figured = lines.map((l) => ({ ...l, ...lineFigures(l) }));
  const net = sum(figured, (l) => l.net);
  const cogs = sum(figured, (l) => l.cogs);
  const missing = figured.filter((l) => l.missing);
  const costedNet = net - sum(missing, (l) => l.net);
  const estimatedLines = figured.filter((l) => l.pieces !== 0 && l.cost_status === 'ESTIMATED').length;
  return {
    gross_sales: out(sum(figured, (l) => l.gross)),
    discounts: out(sum(figured, (l) => l.discount)),
    returns_and_allowances: out(sum(figured, (l) => l.returns)),
    corrections: out(sum(figured, (l) => l.corrections)),
    net_sales: out(net),
    cogs_actual: out(sum(figured, (l) => l.actual)),
    cogs_estimated: out(sum(figured, (l) => l.estimated)),
    estimated_cost_lines: estimatedLines,
    cogs: out(cogs),
    // Sold in the period and still carrying a cost. A return of an earlier sale takes a cost back out; it is not a costed sale.
    costed_lines: figured.filter((l) => l.sold && l.pieces !== 0 && !l.missing && l.line_type !== 'DELIVERY').length,
    missing_cost_lines: missing.length,
    missing_cost_net_sales: out(net - costedNet),
    missing_cost_known_part: out(sum(missing, (l) => l.known_not_counted)),
    gross_profit: out(net - cogs),
    // A margin is only a margin when every sale in it has a cost.
    gross_margin_percent: missing.length ? null : percent(net - cogs, net),
    costed_net_sales: out(costedNet),
    costed_gross_profit: out(costedNet - cogs),
    costed_margin_percent: percent(costedNet - cogs, costedNet),
    minor: { net, cogs, missing: missing.length, estimated: estimatedLines },
  };
}

function breakdown(lines, keyOf, labelOf) {
  const groups = new Map();
  for (const l of lines) {
    // Delivery charges are sales too: they get their own row, so that a breakdown adds up to the total.
    const delivery = l.line_type === 'DELIVERY';
    const key = delivery ? 'delivery' : keyOf(l);
    if (!groups.has(key)) groups.set(key, { key, label: delivery ? 'Delivery charges' : labelOf(l), lines: [] });
    groups.get(key).lines.push(l);
  }
  return [...groups.values()].map((g) => {
    const t = totals(g.lines);
    return { key: g.key, label: g.label, net_sales: t.net_sales, cogs: t.cogs, costed_lines: t.costed_lines, gross_profit: t.gross_profit,
      gross_margin_percent: t.gross_margin_percent, missing_cost_lines: t.missing_cost_lines };
  }).sort((x, y) => signed(y.net_sales) - signed(x.net_sales) || String(x.label).localeCompare(String(y.label)));
}

async function expensesOf(q, f) {
  const rows = await rowsOf(q,
    `SELECT e.nature, e.category, coalesce(sum(e.amount), 0) AS total FROM finance_entries e
      WHERE e.kind = 'EXPENSE' AND e.entry_date BETWEEN $1 AND $2 GROUP BY e.nature, e.category ORDER BY e.nature, e.category`, [f.from, f.to]);
  const unknown = await rowsOf(q,
    `SELECT e.id, e.entry_date::text AS expense_date, e.nature, e.category, e.description, e.original_amount, e.original_currency FROM finance_entries e
      WHERE e.kind = 'EXPENSE' AND e.amount IS NULL AND e.reverses_id IS NULL AND e.entry_date BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM finance_entries r WHERE r.reverses_id = e.id) ORDER BY e.entry_date, e.id`, [f.from, f.to]);
  const operating = rows.filter((r) => r.nature === 'OPERATING' && signed(r.total) !== 0);
  const other = new Map();
  for (const r of rows.filter((x) => x.nature !== 'OPERATING')) other.set(r.nature, (other.get(r.nature) || 0) + signed(r.total));
  return {
    total: sum(operating, (r) => signed(r.total)),
    by_category: operating.map((r) => ({ category: r.category, amount: r.total })),
    not_counted: [...other].filter(([, minor]) => minor !== 0).map(([nature, minor]) => ({ nature, amount: out(minor) })),
    unknown,
  };
}

// The actual fee where the owner recorded it, else the estimate made when the payment was taken. A fee is zero only when it
// is known to be: a recorded fee of zero, or the owner's rate of zero for that method in force on the day of the payment.
async function feesOf(q, f) {
  const rows = await rowsOf(q,
    `SELECT p.id, p.sale_id, p.kind, p.method, p.amount, p.fee_amount, p.fee_estimated, p.client_request_id,
            ${LOCAL_DAY('p.received_at')}::text AS paid_on, coalesce(rate.free, false) AS fee_free FROM payments p
       LEFT JOIN LATERAL (SELECT percent_rate = 0 AND fixed_amount = 0 AS free FROM payment_fee_rates r
         WHERE r.method = p.method AND r.chase_channel IS NOT DISTINCT FROM p.chase_channel AND r.effective_from <= ${LOCAL_DAY('p.received_at')}
         ORDER BY r.effective_from DESC, r.id DESC LIMIT 1) rate ON true
      WHERE p.status <> 'VOID' AND ${LOCAL_DAY('p.received_at')} BETWEEN $1 AND $2 ORDER BY p.received_at, p.id`, [f.from, f.to]);
  const actual = sum(rows.filter((p) => p.fee_amount !== null), (p) => signed(p.fee_amount));
  const knownFree = (p) => p.fee_free && (p.fee_estimated === null || signed(p.fee_estimated) === 0);
  const estimatedRows = rows.filter((p) => p.fee_amount === null && p.fee_estimated !== null && !knownFree(p));
  const estimated = sum(estimatedRows, (p) => signed(p.fee_estimated));
  // Money above the balance is a second row of the same transfer: the one fee of the transfer is on the first.
  const transfers = new Set(rows.filter((p) => p.kind === 'PAYMENT').map((p) => p.client_request_id));
  const partOfAnother = (p) => p.kind === 'OVERPAYMENT' && p.client_request_id.endsWith('.over') && transfers.has(p.client_request_id.slice(0, -5));
  const unknown = rows.filter((p) => p.fee_amount === null && p.fee_estimated === null && !p.fee_free
    && !(p.method === 'CHASE' && p.kind === 'REFUND') && !partOfAnother(p));
  return {
    actual, estimated, total: actual + estimated, estimated_payments: estimatedRows.length,
    // Payments and refunds of the period, a transfer above the balance counted once. None at all is not the same as no fees.
    charged: rows.some((p) => (p.fee_amount !== null && signed(p.fee_amount) !== 0)) || estimatedRows.some((p) => signed(p.fee_estimated) !== 0),
    entries: rows.filter((p) => p.fee_amount !== null || !partOfAnother(p)).length,
    known_payments: rows.filter((p) => p.fee_amount !== null || (knownFree(p) && !partOfAnother(p))).length,
    unknown: unknown.map((p) => ({ payment_id: p.id, sale_id: p.sale_id, amount: p.amount, method: p.method, kind: p.kind, paid_on: p.paid_on })),
    received: sum(rows.filter((p) => p.kind !== 'REFUND'), (p) => signed(p.amount)),
    returned: sum(rows.filter((p) => p.kind === 'REFUND'), (p) => signed(p.amount)),
  };
}

// A write-off counts on its own date and a recovery on the date it was recorded, both at the piece's latest cost, so a
// later cost correction stays on the original dates. A write-off reversed as a mistake is in no period.
async function lossesOf(q, f) {
  // A piece of a cancelled shipment is inside that shipment's cost, which is counted by itself.
  const notCounted = (await hasShipmentMoney(q)) ? `AND NOT ${countedShipment('u.shipment_id')}` : '';
  const rows = await rowsOf(q,
    `SELECT w.id, w.physical_inventory_id AS unit_id, w.written_off_on::text AS written_off_on, a.title, c.cost_status, c.amount,
            ${LOCAL_DAY('w.reversed_at')}::text AS recovered_on, then_.amount AS amount_at_period_end
       FROM inventory_write_offs w JOIN physical_inventory u ON u.id = w.physical_inventory_id JOIN artworks a ON a.id = u.artwork_id
       LEFT JOIN LATERAL (SELECT cost_status, amount FROM unit_costs WHERE physical_inventory_id = u.id ORDER BY version DESC LIMIT 1) c ON true
       LEFT JOIN LATERAL (SELECT amount FROM unit_costs WHERE physical_inventory_id = u.id AND ${LOCAL_DAY('created_at')} <= $2::date
                           ORDER BY version DESC LIMIT 1) then_ ON true
      WHERE w.reversal_kind IS DISTINCT FROM 'MISTAKE' ${notCounted}
        AND (w.written_off_on BETWEEN $1 AND $2 OR ${LOCAL_DAY('w.reversed_at')} BETWEEN $1 AND $2)
      ORDER BY w.written_off_on, w.id`, [f.from, f.to]);
  const within = (day) => day !== null && day >= f.from && day <= f.to;
  const events = [];
  for (const r of rows) {
    if (within(r.written_off_on)) events.push({ ...r, sign: 1, on: r.written_off_on });
    if (within(r.recovered_on)) events.push({ ...r, sign: -1, on: r.recovered_on });
  }
  const known = events.filter((e) => e.amount !== null);
  return {
    total: sum(known, (e) => e.sign * signed(e.amount)),
    estimated: known.filter((e) => e.cost_status === 'ESTIMATED').length,
    posted_after: sum(known, (e) => e.sign * (signed(e.amount) - (signed(e.amount_at_period_end) || 0))),
    pieces: events.map((e) => ({ unit_id: e.unit_id, title: e.title, on: e.on, recovered: e.sign < 0,
      amount: e.amount === null ? null : out(e.sign * signed(e.amount)), cost_status: e.cost_status || 'INCOMPLETE' })),
    known: known.length,
    missing: events.length - known.length,
    missing_pieces: new Set(events.filter((e) => e.amount === null).map((e) => e.unit_id)).size,
  };
}

// POS-12: use tax is the business's own cost, on the date of first use; the purchase price stays where it was recorded.
// Penalty, interest and vendor's compensation are what filed returns showed, on the last day of their period. Sales tax and
// money paid to the state are neither income nor expense.
async function taxCostsOf(q, f) {
  const [use] = await rowsOf(q,
    `SELECT coalesce(sum(state_tax + local_tax) FILTER (WHERE determination = 'TAXABLE'), 0) AS due,
            count(*) FILTER (WHERE determination = 'UNDECIDED')::int AS undecided
       FROM use_tax_items WHERE reversed_at IS NULL AND use_date BETWEEN $1 AND $2`, [f.from, f.to]);
  const [filed] = await rowsOf(q,
    `SELECT coalesce(sum(penalty_interest), 0) AS penalties, coalesce(sum(vendor_compensation), 0) AS compensation
       FROM (SELECT DISTINCT ON (period_start, period_end) penalty_interest, vendor_compensation, period_end FROM tax_filings
              WHERE withdrawn_at IS NULL ORDER BY period_start, period_end, revision DESC) latest WHERE period_end BETWEEN $1 AND $2`, [f.from, f.to]);
  return { use: signed(use.due), undecided: use.undecided, penalties: signed(filed.penalties), compensation: signed(filed.compensation) };
}

// A kept deposit counts towards overall profit only once its tax has been reviewed, less the tax the owner noted on it.
async function depositsOf(q, f) {
  const [row] = await rowsOf(q,
    `SELECT coalesce(sum(amount), 0) AS total, count(*)::int AS n,
            coalesce(sum(amount) FILTER (WHERE tax_review = 'REVIEWED'), 0) AS reviewed,
            coalesce(sum(tax_adjustment) FILTER (WHERE tax_review = 'REVIEWED'), 0) AS tax,
            coalesce(sum(amount) FILTER (WHERE tax_review = 'PENDING'), 0) AS pending_total,
            count(*) FILTER (WHERE tax_review = 'PENDING')::int AS pending,
            coalesce(array_agg(sale_id) FILTER (WHERE tax_review = 'PENDING'), '{}') AS pending_sales
       FROM deposit_forfeitures_live WHERE forfeited_on BETWEEN $1 AND $2`, [f.from, f.to]);
  // A reversed kept deposit whose tax had been reviewed waits for the owner to review the adjustment again.
  const [again] = await rowsOf(q,
    `SELECT coalesce(array_agg(d.sale_id), '{}') AS sales FROM deposit_forfeiture_reversals v JOIN deposit_forfeitures d ON d.id = v.forfeiture_id
      WHERE v.tax_review_at_reversal = 'REVIEWED' AND NOT EXISTS (SELECT 1 FROM deposit_reversal_tax_reviews t WHERE t.reversal_id = v.id)
        AND d.forfeited_on BETWEEN $1 AND $2`, [f.from, f.to]);
  return { ...row, eligible: signed(row.reviewed) - signed(row.tax), reversal_reviews: again.sales };
}

// Things that are not in the figures, or could still change them.
async function openItems(q, f) {
  const reopened = await rowsOf(q,
    `SELECT s.id AS sale_id, s.sale_date::text AS sale_date, s.status, s.total, s.tax_total FROM sales s
      WHERE s.reopened_at IS NOT NULL AND s.status IN ('OPEN', 'CANCELLED') AND s.sale_date BETWEEN $1 AND $2 ORDER BY s.id`, [f.from, f.to]);
  const [returns] = await rowsOf(q,
    `SELECT count(*)::int AS n FROM sale_return_reversals v JOIN sale_returns r ON r.id = v.return_id
      WHERE cardinality(v.units_not_restored) > 0 AND r.returned_on BETWEEN $1 AND $2`, [f.from, f.to]);
  // An archived piece of a cancelled shipment is counted with that shipment, so it is not left open.
  const counted = (await hasShipmentMoney(q)) ? countedShipment('u.shipment_id') : 'false';
  const [stock] = await rowsOf(q,
    `SELECT count(*) FILTER (WHERE u.status = 'DAMAGED')::int AS damaged, count(*) FILTER (WHERE u.status = 'ARCHIVED' AND NOT ${counted})::int AS archived,
            coalesce(sum(c.amount) FILTER (WHERE u.status = 'DAMAGED'), 0) AS damaged_value,
            count(*) FILTER (WHERE u.status = 'DAMAGED' AND c.amount IS NULL)::int AS damaged_without_cost
       FROM physical_inventory u
       LEFT JOIN LATERAL (SELECT amount FROM unit_costs WHERE physical_inventory_id = u.id ORDER BY version DESC LIMIT 1) c ON true
      WHERE u.status IN ('DAMAGED', 'ARCHIVED')
        AND NOT EXISTS (SELECT 1 FROM inventory_write_offs w WHERE w.physical_inventory_id = u.id AND w.reversed_at IS NULL)`, []);
  return { reopened_sales: reopened, returns_to_reconcile: returns.n, valuation_review: stock };
}

// What each sale line of the period costs, as the report counts it (used by the cost export).
async function lineCosts(q, f) {
  const lines = await salesLines(q, filters({ from: f.from, to: f.to }));
  return new Map(lines.map((l) => [l.line_id, { ...l, ...lineFigures(l) }]));
}

async function build(q, f) {
  const filtered = Boolean(f.artwork_id || f.category || f.shipment_id);
  const lines = await salesLines(q, f);
  const sales = totals(lines);
  const reasons = [];
  if (sales.minor.missing) reasons.push(`${plural(sales.minor.missing, 'sold item has', 'sold items have')} no known cost.`);
  if (sales.minor.estimated) reasons.push('Some costs of goods sold are estimates.');
  const open = await openItems(q, f);
  const report = {
    period: { from: f.from, to: f.to, time_zone: BUSINESS_TIME_ZONE },
    filter: filtered ? { artwork_id: f.artwork_id, category: f.category, shipment_id: f.shipment_id } : null,
    sales: (({ minor, ...shown }) => shown)(sales),
    by_artwork: breakdown(lines, (l) => l.artwork_id || `custom:${l.line_id}`, (l) => l.title),
    by_category: breakdown(lines, (l) => l.category || '', (l) => l.category || 'No artwork category'),
    by_shipment: breakdown(lines, (l) => l.shipment_id || 0, (l) => l.shipment_reference || 'Not from a recorded shipment'),
    missing_costs: lines.filter((l) => lineFigures(l).missing).map((l) => ({
      sale_id: l.sale_id, sale_date: l.sale_date, line_id: l.line_id, line_type: l.line_type, title: l.title, unit_id: l.unit_id,
      known_part: out(l.known_cost),
    })),
    costs_recorded_after_period: out(sum(lines.filter((l) => l.pieces !== 0), (l) => l.pieces * l.posted_after)),
    open_items: open,
    operating: null,
  };
  const notCompleted = open.reopened_sales.filter((s) => s.status === 'OPEN').map((s) => s.sale_id);
  if (notCompleted.length) reasons.push(reopenedNotCompleted(notCompleted));
  if (open.returns_to_reconcile) reasons.push('A reversed return left a piece to be reconciled.');
  const counted = new Set(lines.map((l) => l.line_id));
  report.possible_resales = (await returnedWork.suspects(q, f.from, f.to)).filter((s) => counted.has(s.line_id));
  const resales = report.possible_resales.length;
  if (resales) reasons.push(`${plural(resales, 'sold item looks', 'sold items look')} like returned work sold again, so ${resales === 1 ? 'its cost' : 'their cost'} may be counted twice.`);
  // A confirmed cost that its shipment no longer supports, on anything this period counts.
  const stale = await staleCosts(q);
  const staleUsed = new Set(lines.filter((l) => l.pieces !== 0 && stale.has(l.unit_id)).map((l) => l.unit_id));

  // Expenses, fees and losses belong to the business as a whole, so a filtered report stops at gross profit.
  if (!filtered) {
    const expenses = await expensesOf(q, f);
    const fees = await feesOf(q, f);
    const losses = await lossesOf(q, f);
    const cancelled = await cancelledCosts(q, f.from, f.to);
    const deposits = await depositsOf(q, f);
    const taxes = await taxCostsOf(q, f);
    for (const piece of losses.pieces) if (stale.has(piece.unit_id)) staleUsed.add(piece.unit_id);
    report.possible_double_counts = await doubleCounts(q, f.from, f.to);
    const doubled = report.possible_double_counts.length;
    if (doubled) reasons.push(`${plural(doubled, 'operating expense looks', 'operating expenses look')} like a cost counted elsewhere (a shipment, a payment fee or tax paid to the state), so ${doubled === 1 ? 'it' : 'they'} may be counted twice.`);
    const profit = sales.minor.net - sales.minor.cogs - expenses.total - fees.total - losses.total - cancelled.total - taxes.use - taxes.penalties + taxes.compensation;
    if (taxes.undecided) reasons.push(useTaxUndecided(taxes.undecided));
    if (expenses.unknown.some((e) => e.nature === 'OPERATING')) reasons.push('An operating expense in rupees has no exchange rate yet, so it is not counted.');
    const cards = fees.unknown.filter((p) => p.method === 'CHASE').length;
    if (cards) reasons.push(`${plural(cards, 'card payment has', 'card payments have')} no processing fee recorded or estimated.`);
    const others = fees.unknown.filter((p) => p.method !== 'CHASE');
    if (others.length) {
      const refunds = others.filter((p) => p.kind === 'REFUND').length;
      const paid = others.length - refunds;
      const what = [paid ? plural(paid, 'cash or Zelle payment') : null, refunds ? plural(refunds, paid ? 'refund' : 'cash or Zelle refund') : null].filter(Boolean).join(' and ');
      reasons.push(`${others.length === 1 ? 'The processing fee is' : 'Processing fees are'} unknown for ${what}.`);
    }
    if (fees.estimated_payments) reasons.push('Some processing fees are estimates.');
    if (losses.missing) reasons.push(`${plural(losses.missing_pieces, 'written-off piece has', 'written-off pieces have')} no known cost.`);
    if (losses.estimated) reasons.push('Some written-off costs are estimates.');
    if (cancelled.paid_without_rate) {
      reasons.push(`${plural(cancelled.paid_without_rate, 'cost of cancelled shipments is', 'costs of cancelled shipments are')} in rupees with no exchange rate, so ${cancelled.paid_without_rate === 1 ? 'it is' : 'they are'} not counted.`);
    }
    if (cancelled.recovered_without_rate) {
      reasons.push(`${plural(cancelled.recovered_without_rate, 'recovery on cancelled shipments is', 'recoveries on cancelled shipments are')} not taken off, because ${cancelled.recovered_without_rate === 1 ? 'it or its cost is' : 'they or their cost are'} in rupees with no exchange rate.`);
    }
    if (cancelled.unconfirmed) {
      reasons.push(`${plural(cancelled.unconfirmed, 'cost of cancelled shipments is', 'costs of cancelled shipments are')} not confirmed as paid apart from the supplier’s price, so ${cancelled.unconfirmed === 1 ? 'it' : 'they'} may be counted twice.`);
    }
    if (cancelled.exchange_gain) reasons.push(`A foreign exchange gain of $${out(cancelled.exchange_gain)} on recoveries for cancelled shipments is excluded: how to account for it is not yet decided.`);
    if (deposits.pending) reasons.push(waitingForTaxReview(deposits.pending_sales));
    if (deposits.reversal_reviews.length) reasons.push(reversedWaitingForReview(deposits.reversal_reviews));
    report.costs_recorded_after_period = out(signed(report.costs_recorded_after_period) + losses.posted_after + cancelled.posted_after);
    report.operating = {
      expenses: out(expenses.total), expenses_by_category: expenses.by_category, expenses_without_rate: expenses.unknown,
      processing_fees: out(fees.total), processing_fees_actual: out(fees.actual), processing_fees_estimated: out(fees.estimated),
      fee_entries: fees.entries, payments_with_known_fee: fees.known_payments + fees.estimated_payments,
      payments_without_fee: fees.unknown, payments_with_estimated_fee: fees.estimated_payments, fees_charged: fees.charged,
      inventory_losses: out(losses.total), written_off: losses.pieces, losses_with_cost: losses.known, losses_without_cost: losses.missing,
      pieces_without_cost: losses.missing_pieces,
      cancelled_shipment_costs: out(cancelled.total),
      cancelled_shipments: { paid: out(cancelled.paid), recovered: out(cancelled.recovered), paid_without_rate: cancelled.paid_without_rate,
        recovered_without_rate: cancelled.recovered_without_rate, unconfirmed: cancelled.unconfirmed, exchange_gain_not_counted: out(cancelled.exchange_gain),
        shipments: cancelled.shipments, late_changes: cancelled.late_changes },
      use_tax: out(taxes.use), use_tax_undecided: taxes.undecided, tax_penalties: out(taxes.penalties), vendor_compensation: out(taxes.compensation),
      operating_profit: out(profit),
      eligible_kept_deposits: out(deposits.eligible),
      overall_profit: out(profit + deposits.eligible),
    };
    report.kept_deposits = { amount: deposits.total, count: deposits.n, eligible: out(deposits.eligible), tax_held_out: deposits.tax,
      pending_amount: deposits.pending_total, pending_count: deposits.pending,
      note: 'Not part of sales or operating profit. Reviewed ones are added in overall profit, less the tax noted on them.' };
    report.not_counted_spending = expenses.not_counted;
    // What the bank and card statements show that these figures may be missing (POS-11). Nothing is taken from them.
    const statements = await statementOpenItems(q, f.from, f.to);
    report.statements = statements;
    const chargebacks = statements.review.filter((x) => x.review === 'CHARGEBACK').length;
    const deductions = statements.review.filter((x) => x.review === 'UNEXPLAINED_DEDUCTION').length;
    const feeRows = statements.review.filter((x) => x.review === 'FEE_NOT_RECORDED').length;
    if (chargebacks) reasons.push(`${plural(chargebacks, 'chargeback on the card statement awaits', 'chargebacks on the card statement await')} your review.`);
    if (deductions) reasons.push(`${plural(deductions, 'unexplained card deduction awaits', 'unexplained card deductions await')} your review.`);
    if (feeRows) reasons.push(`${plural(feeRows, 'card fee row is', 'card fee rows are')} not recorded as a cost, so ${feeRows === 1 ? 'it is' : 'they are'} not counted.`);
    // Any other line not yet explained may be a sale or a cost that is missing here. No amount is too small to count: none
    // has been approved.
    const { unexplained } = statements;
    if (unexplained.lines) {
      reasons.push(`${plural(unexplained.lines, 'statement line is', 'statement lines are')} not matched or explained ($${unexplained.money_in} in, $${unexplained.money_out} out), so sales or costs may be missing.`);
    }
    if (statements.left_out_unexplained) {
      reasons.push(`${plural(statements.left_out_unexplained, 'row left out of a statement file', 'rows left out of a statement file')} could not be read, so sales or costs may be missing. Reverse that import and import a corrected file.`);
    }
    report.cash = { received: out(fees.received), returned: out(fees.returned), note: 'Money in and out as recorded, by date, including entries not yet verified. This is not revenue.' };
  }
  const changed = new Map();
  for (const unit of staleUsed) {
    const from = stale.get(unit);
    if (!changed.has(from.shipment_id)) changed.set(from.shipment_id, { ...from, units: [] });
    changed.get(from.shipment_id).units.push(unit);
  }
  report.changed_shipment_costs = [...changed.values()];
  if (staleUsed.size) reasons.push(`The shipment figures behind ${plural(staleUsed.size, 'counted cost')} changed after they were confirmed. Preview and confirm the shipment costs again.`);
  report.status = reasons.length ? 'PROVISIONAL' : 'FINAL';
  report.reasons = reasons;
  return report;
}

function createReportRepository(pool) {
  async function report(query) {
    const f = filters(query);
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await build(client, f);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  // What the report can be narrowed to.
  async function choices() {
    return {
      artworks: await rowsOf(pool, 'SELECT DISTINCT a.id, a.title FROM sale_lines l JOIN artworks a ON a.id = l.artwork_id ORDER BY a.title', []),
      categories: (await rowsOf(pool, 'SELECT DISTINCT a.category FROM sale_lines l JOIN artworks a ON a.id = l.artwork_id WHERE a.category IS NOT NULL ORDER BY 1', [])).map((r) => r.category),
      shipments: await rowsOf(pool, 'SELECT DISTINCT sh.id, sh.reference_number FROM sale_lines l JOIN physical_inventory u ON u.id = l.physical_inventory_id JOIN shipments sh ON sh.id = u.shipment_id ORDER BY sh.id DESC', []),
    };
  }
  return { report, choices };
}

module.exports = { createReportRepository, lineFigures, totals, build, filters, lineCosts };
