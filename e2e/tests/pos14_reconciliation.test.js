'use strict';
// ARCH-POS-14: do Profit, Books, Tax and the accountant files show the same money? One synthetic scenario, in a database and
// backend of its own, so the figures are exact whatever ran before. The source figures come from the tables
// (lib/reconcileSource.js), the rest from the three screens as rendered, the API answers those screens received and the CSV
// files their own buttons save. Every capture names its build, data snapshot, dates and basis. Any difference fails.
// Every price, person and reference here is invented. Nothing outside this machine is reached.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { launch, layoutHealth } = require('../lib/browser');
require('../lib/db'); // loads server/.env as the other suites do, and holds the scratch-database rule
const { CFG, FRONT, EVIDENCE } = require('../lib/env');
const { toCents, sumShown, bySale, parseCsv, csvHeader, reconcile, describeFindings } = require('../lib/reconcile');
const { sourceOf, snapshotOf } = require('../lib/reconcileSource');

const ROOT = path.join(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const GUARD = path.join(ROOT, '.github', 'ci', 'db-safety-guard.cjs');
const DB_NAME = 'chitrakala_scratch_recon';
const OUT = path.join(EVIDENCE, 'POS14-reconciliation');
const F = '/api/admin/finance';
const ADMIN = '/ckk-secure-admin';
const BUILD = process.env.E2E_EXPECT_COMMIT || crypto.randomBytes(20).toString('hex');
const SCREENS = ['profit', 'books', 'tax'];
// Every file the Books screen offers, by its button.
const FILES = { sales: 'Sales and tax entries', 'tax-liabilities': 'Tax by county', payments: 'Payments', refunds: 'Refunds', 'use-tax': 'Use tax purchases',
  'tax-adjustments': 'Tax adjustments', 'deposit-tax': 'Retained deposit tax', expenses: 'Expenses', cogs: 'Cost of goods sold', filings: 'Filings and tax paid',
  reconciliation: 'Reconciliation' };
const EMPTY_HEADERS = {
  'tax-adjustments': ['entry_id', 'date', 'recorded_on', 'amount', 'amount_counted', 'currency', 'county_code', 'evidence_reference', 'reverses_entry',
    'period_from', 'period_to', 'basis', 'figures', 'figures_status'],
  filings: ['entry_id', 'entry_type', 'period_start', 'period_end', 'revision', 'basis', 'date', 'recorded_on', 'amount', 'amount_counted', 'currency', 'vendor_compensation',
    'penalty_interest', 'reference', 'frequency_reference', 'payment_total', 'reversed_on', 'period_from', 'period_to', 'figures', 'figures_status'],
};
// What each screen, API answer and file has to show. It is fixed here, so that a surface that stops showing a figure fails
// instead of being compared on whatever is left.
const PROFIT_FIGURES = ['net_sales', 'cogs', 'operating_expenses', 'fees', 'losses', 'cancelled_loss', 'use_tax', 'operating_profit', 'overall_profit', 'missing_fees', 'missing_fee_refunds'];
const BOOKS_FIGURES = [...PROFIT_FIGURES, 'received', 'returned', 'ga_tax_charged', 'ga_tax_collected', 'estimated_due', 'ga_total_sales', 'outside_gross',
  'unexplained', 'unexplained_tax', 'returns_and_allowances', 'kept_amount', 'kept_count', 'report_status'];
const TAX_FIGURES = ['ga_gross', 'ga_taxable', 'ga_total_sales', 'ga_tax_charged', 'ga_tax_collected', 'use_tax', 'use_tax_undecided', 'estimated_due',
  'outside_taxable', 'outside_tax_collected', 'report_status'];
const shows = (figures, records = []) => ({ figures, records });
const EXPECTED = {
  'screen profit': shows([...PROFIT_FIGURES, 'missing_fee_payments', 'gross_sales', 'returns_and_allowances', 'missing_cost_lines', 'received', 'returned', 'kept_amount', 'kept_count', 'report_status']),
  'api profit': shows([...PROFIT_FIGURES, 'missing_fee_payments', 'gross_sales', 'returns_and_allowances', 'missing_cost_lines', 'estimated_cost_lines', 'expenses_without_rate',
    'losses_without_cost', 'cancelled_paid', 'cancelled_recovered', 'use_tax_undecided', 'eligible_kept', 'received', 'returned', 'kept_amount', 'kept_count', 'report_status'], ['fees_unknown']),
  'screen books': shows(BOOKS_FIGURES),
  'api books': shows([...BOOKS_FIGURES, 'missing_cost_lines', 'expenses_without_rate', 'losses_without_cost', 'use_tax_undecided', 'eligible_kept']),
  'screen tax': shows(TAX_FIGURES, ['held', 'kept']),
  'api tax': shows([...TAX_FIGURES, 'outside_gross'], ['held', 'kept']),
  'file sales.csv': shows(['ga_gross', 'ga_taxable', 'ga_total_sales', 'ga_tax_charged', 'ga_tax_collected', 'outside_gross', 'outside_taxable', 'outside_tax_collected'], ['sales']),
  'file tax-liabilities.csv': shows(['ga_gross', 'ga_taxable', 'ga_total_sales', 'ga_tax_charged', 'ga_tax_collected', 'use_tax', 'estimated_due', 'outside_taxable', 'outside_tax_collected']),
  'file payments.csv': shows(['received', 'payment_count'], ['payments']),
  'file refunds.csv': shows(['returned', 'refund_count'], ['refunds']),
  'file use-tax.csv': shows(['use_tax', 'use_tax_undecided'], ['use_tax_items']),
  'file tax-adjustments.csv': shows(['tax_adjustment_entries']),
  'file deposit-tax.csv': shows(['kept_amount', 'kept_count'], ['kept']),
  'file expenses.csv': shows(['operating_expenses', 'expenses_without_rate'], ['expenses']),
  'file cogs.csv': shows(['cogs', 'missing_cost_lines', 'estimated_cost_lines'], ['cost_lines']),
  'file filings.csv': shows(['filing_entries']),
  'file reconciliation.csv': shows(['net_sales', 'cogs', 'operating_expenses', 'fees', 'losses', 'cancelled_loss', 'use_tax', 'operating_profit', 'overall_profit', 'ga_tax_collected',
    'estimated_due', 'received', 'returned', 'kept_amount', 'returns_and_allowances', 'ga_total_sales', 'unexplained', 'unexplained_tax', 'missing_cost_lines', 'missing_fees', 'report_status']),
};

const databaseUrl = (() => {
  const u = new URL(process.env.DATABASE_URL);
  u.pathname = `/${DB_NAME}`;
  require(path.join(SERVER, 'tests', 'helpers', 'dbTargetSafety.js')).assertScratchDatabase(u.toString());
  return u.toString();
})();
const guarded = { DATABASE_URL: databaseUrl, NODE_OPTIONS: `--require "${GUARD.split(path.sep).join('/')}"` };
const builder = (args) => spawnSync(process.execPath, [BUILDER, ...args], { env: { ...process.env, ...guarded }, encoding: 'utf8', timeout: 180000 });
const scrub = (s) => String(s || '').replace(/postgres(ql)?:\/\/[^\s'"]+/g, '<database url>');

describe('ARCH-POS-14 Profit, Books, Tax and the accountant files show the same money', () => {
  let db; let backend; let base; let token; let user; let browser; let context; let page; let today; let from; let to; let venue; let seq = 0;
  let earlyPaymentsCsv; let earlySnapshot; let taken; let source; let parts;
  const writes = []; const blocked = []; const pageErrors = [];

  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const requestId = () => `recon-id-${++seq}`;
  async function send(method, url, body, auth = token) {
    const headers = auth ? { Authorization: `Bearer ${auth}` } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* a file */ }
    return { status: r.status, body: json, text };
  }
  async function ok(method, url, body) {
    const sale = /^\/api\/sales\/(\d+)\/(payments|returns|forfeit)$/.exec(url);
    const refund = /^\/api\/payments\/(\d+)\/refund$/.exec(url);
    if (method === 'POST' && (sale || refund)) {
      const id = sale ? sale[1] : (await q('SELECT sale_id FROM payments WHERE id = $1', [refund[1]]))[0].sale_id;
      body = { entries_seen: (await send('GET', `/api/sales/${id}`)).body.entry_count, ...body };
    }
    const r = await send(method, url, body);
    assert.ok(r.status >= 200 && r.status < 300, `${method} ${url} ${r.status} ${r.text.slice(0, 600)}`);
    return r.body;
  }

  // ── the scenario ───────────────────────────────────────────────────────────────────────────────────────────────────
  const custom = (price) => ({ line_type: 'CUSTOM', title: 'Synthetic commission', unit_price: price, quantity: 1 });
  async function hold(price, where = venue) {
    const made = await ok('POST', '/api/sales', { client_request_id: requestId(), channel: 'EXHIBITION', tax_location_id: where, lines: [custom(price)] });
    return ok('POST', `/api/sales/${made.id}/hold`, {});
  }
  async function pay(sale, amount, extra = {}) {
    const made = await ok('POST', `/api/sales/${sale.id}/payments`, { client_request_id: requestId(), method: 'CASH', amount, ...extra });
    const payment = made.payments.at(-1);
    await ok('POST', `/api/payments/${payment.id}/verify`, {});
    return payment;
  }
  async function sell(price, extra, where) {
    const held = await hold(price, where);
    const payment = await pay(held, held.total, extra);
    return { sale: await ok('POST', `/api/sales/${held.id}/complete`, {}), payment };
  }
  async function artwork(title) {
    const id = `recon-art-${++seq}`;
    await q('INSERT INTO artworks (id, title, category, price, price_usd) VALUES ($1, $2, $3, 5000, 100)', [id, title, 'warli-art']);
    return id;
  }
  async function location(name, state) {
    const made = await ok('POST', '/api/admin/tax/locations', { name, kind: 'VENUE', state, county_code: '999', delivery_taxable: false, delivery_exception_note: 'Synthetic: rule checked for test' });
    await ok('POST', `/api/admin/tax/locations/${made.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented' });
    return made.id;
  }

  async function scenario() {
    venue = await location('Synthetic venue', 'WY');
    await ok('POST', '/api/sales/activation', { confirm: true, note: 'Synthetic: rates verified' });
    const cash = await sell('100.00');
    await sell('80.00', { method: 'ZELLE', reference: 'SYN-RC-Z1' });
    const back = await sell('40.00');
    const [line] = await q('SELECT id FROM sale_lines WHERE sale_id = $1', [back.sale.id]);
    await ok('POST', `/api/sales/${back.sale.id}/returns`, { client_request_id: requestId(), reason: 'Synthetic: brought back', items: [{ line_id: line.id, quantity: 1 }] });
    await ok('POST', `/api/payments/${back.payment.id}/refund`, { client_request_id: requestId(), method: 'CASH', amount: back.payment.amount, reason: 'Synthetic refund' });
    await ok('PUT', `/api/admin/payments/${cash.payment.id}/fees`, { fee_actual: '1.60' });
    const [costLine] = await q('SELECT id FROM sale_lines WHERE sale_id = $1', [cash.sale.id]);
    await ok('POST', `${F}/costs/lines/${costLine.id}`, { client_request_id: requestId(), expected_version: 0, status: 'ESTIMATED', amount: '0.00', currency: 'USD', reason: 'Synthetic: a gift', not_resale_reason: 'Synthetic: a new commission' });
    const [{ id: unit }] = await q("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'DAMAGED') RETURNING id", [await artwork('Synthetic Ibis')]);
    await ok('POST', `${F}/write-offs`, { client_request_id: requestId(), unit_id: unit, written_off_on: today, reason: 'Synthetic: torn beyond repair' });
    const shipment = (await ok('POST', '/api/admin/shipments', { reference_number: 'RECON-SHIP', source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' })).id;
    await ok('POST', `/api/admin/shipments/${shipment}/items`, { artwork_id: await artwork('Synthetic Crane'), quantity: 1 });
    const freight = await ok('POST', `/api/admin/shipments/${shipment}/expenses`, { treatment: 'SEPARATE', currency: 'USD', category: 'FREIGHT', amount: '50.00', reference: 'RECON-FR' });
    await ok('PATCH', `/api/admin/shipments/${shipment}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    await ok('POST', `/api/admin/expenses/${freight.id}/recoveries`, { client_request_id: requestId(), currency: 'USD', amount: '30.00', received_on: today, reference: 'RECON-CLAIM' });
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'INR', amount: '900.00', expense_date: today, description: 'Synthetic INR expense' });
    // Dated the day before the period: any screen, answer or file that counts it differs from the figures expected.
    const dayBefore = new Date(Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    await ok('POST', `${F}/expenses`, { client_request_id: requestId(), nature: 'OPERATING', category: 'GENERAL', currency: 'USD', amount: '12.34', expense_date: dayBefore, description: 'Synthetic: before the period' });
    await ok('POST', `${F}/tax/use`, { client_request_id: requestId(), source: 'OUT_OF_STATE', determination: 'UNDECIDED', determination_note: 'Synthetic: to be checked',
      purchase_date: from, use_date: today, description: 'Synthetic stands', vendor: 'Synthetic seller', purchase_amount: '80.00', taxable_amount: '' });
    const waiting = await hold('60.00');
    await pay(waiting, '20.00');
    await ok('POST', `/api/sales/${waiting.id}/forfeit`, { client_request_id: requestId(), amount: '20.00', reason: 'Synthetic: never collected', override_terms: true,
      customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: '20.00', words: 'Synthetic: I agree that you keep this amount' }, confirm: true });
    const part = await hold('100.00'); // sale #5: a part payment in two amounts, still held
    // The files as they stood before those payments: the earlier evidence was captured at this point.
    earlySnapshot = await snapshotOf(db);
    earlyPaymentsCsv = (await send('GET', `${F}/export/payments?from=${from}&to=${to}&basis=ACCRUAL`)).text;
    await pay(part, '40.00');
    await pay(part, '30.00');
  }

  // ── reading the screens ────────────────────────────────────────────────────────────────────────────────────────────
  const pairs = (locator) => locator.evaluate((el) => [...el.querySelectorAll('dl.pos-totals > dt')].map((dt) => ({
    label: (dt.childNodes[0]?.textContent || '').trim(), note: dt.querySelector('small')?.textContent || '', value: dt.nextElementSibling.textContent.trim() })));
  const row = (rows, label) => {
    const found = rows.filter((r) => label.test(r.label));
    assert.ok(found.length <= 1, `more than one row matches ${label}: ${found.map((r) => r.label).join(', ')}`);
    return found[0] || { label: '', note: '', value: null };
  };
  const amount = (rows, label) => toCents(row(rows, label).value);
  // A deduction is shown with a minus sign; the figure compared is the amount taken off.
  const taken_ = (rows, label) => { const v = amount(rows, label); return typeof v === 'number' ? Math.abs(v) : v; };
  const number = (text, pattern) => Number((pattern.exec(text) || [0, 0])[1]);
  const missingFees = (note) => {
    const what = /(?:unknown fees of|Unknown for) ([^.]*)/.exec(note)?.[1] || '';
    const payments = number(what, /(\d+) payments?/);
    const refunds = number(what, /(\d+) refunds?/);
    return { missing_fee_payments: payments, missing_fee_refunds: refunds, missing_fees: payments + refunds };
  };
  const monthName = () => new Date(`${from}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const profitRows = (rows) => ({
    net_sales: amount(rows, /^Net sales$/),
    cogs: taken_(rows, /^(Known cost|Cost) of goods sold$/),
    operating_expenses: taken_(rows, /^(Known operating|Operating) expenses$/),
    fees: taken_(rows, /^(Known processing|Processing) fees$/),
    losses: taken_(rows, /^(Known cost written off|Damaged or lost inventory written off)$/),
    cancelled_loss: taken_(rows, /^(Known net|Net) loss on cancelled shipments$/),
    use_tax: taken_(rows, /^(Known use|Use) tax/),
    operating_profit: amount(rows, /operating profit/i),
    overall_profit: amount(rows, /overall profit/i),
    ...missingFees(row(rows, /processing fees/i).note),
  });

  async function readScreen(name) {
    const text = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ');
    const surface = { name: `screen ${name}`, kind: 'screen', basis: 'ACCRUAL', requires: [], figures: {}, records: {} };
    if (name === 'profit') {
      const whole = await text(page.locator('body'));
      const [, a, b] = /(\d{4}-\d\d-\d\d) to (\d{4}-\d\d-\d\d) \(New York time\)/.exec(whole) || [];
      Object.assign(surface, { from: a, to: b, timeZone: /\(New York time\)/.test(whole) ? 'America/New_York' : undefined });
      const rows = await pairs(page.locator('body'));
      surface.figures = { ...profitRows(rows),
        gross_sales: amount(rows, /^Gross sales$/), returns_and_allowances: taken_(rows, /^Returns and allowances$/),
        missing_cost_lines: number(row(rows, /cost of goods sold$/i).note, /(\d+) sold items? ha/),
        received: amount(rows, /^Received$/), returned: taken_(rows, /^Returned$/),
        kept_amount: amount(rows, / retained in this period$/), kept_count: number(row(rows, / retained in this period$/).label, /^(\d+)/),
        report_status: /Provisional\. These figures can still change\./.test(whole) ? 'PROVISIONAL' : 'NOT SHOWN AS PROVISIONAL' };
    } else if (name === 'books') {
      const status = await text(page.getByTestId('books-status'));
      Object.assign(surface, { from: status.includes(`Books for ${monthName()}`) ? from : status.slice(0, 60), to: status.includes(`Books for ${monthName()}`) ? to : status.slice(0, 60),
        basis: /Tax on the accrual basis/.test(status) ? 'ACCRUAL' : 'OTHER', notStated: ['timeZone'] });
      const [profit, tax, money, ties, events] = await Promise.all(['books-profit', 'books-tax', 'books-money', 'books-tie', 'books-events'].map((id) => pairs(page.getByTestId(id))));
      surface.figures = { ...profitRows(profit), net_sales: amount(profit, /^Net sales \(sales tax not included\)$/),
        received: amount(money, /^Received on sales$/), returned: taken_(money, /^Returned to customers$/),
        ga_tax_charged: amount(tax, /^Sales tax charged$/), ga_tax_collected: amount(tax, /^Collected, net$/), estimated_due: amount(tax, /^Worksheet estimate,/),
        ga_total_sales: amount(ties, /^Total sales in the tax worksheet$/), outside_gross: taken_(ties, /^Sales delivered outside Georgia$/),
        unexplained: amount(ties, /^Unexplained difference$/), unexplained_tax: amount(ties, /^Unexplained sales tax difference$/),
        returns_and_allowances: amount(events, /^Returns and allowances$/),
        kept_amount: amount(events, /^Retained deposits \(/), kept_count: number(row(events, /^Retained deposits \(/).label, /\((\d+)\)/),
        report_status: /Provisional/.test(status) ? 'PROVISIONAL' : 'NOT SHOWN AS PROVISIONAL' };
    } else {
      const card = page.getByTestId('tax-worksheet');
      const whole = await text(card);
      Object.assign(surface, { from: whole.includes(`Worksheet for ${monthName()}`) ? from : whole.slice(0, 60), to: whole.includes(`Worksheet for ${monthName()}`) ? to : whole.slice(0, 60),
        basis: /Accrual: by sale date/.test(whole) ? 'ACCRUAL' : 'OTHER', notStated: ['timeZone'] });
      const rows = await pairs(card);
      const items = (await card.locator('li').allInnerTexts()).map((t) => t.replace(/\s+/g, ' '));
      const outside = items.find((t) => t.startsWith('Outside Georgia')) || '';
      surface.figures = {
        ga_gross: amount(rows, /^Gross sales \(/), ga_taxable: amount(rows, /^Taxable sales$/), ga_total_sales: amount(rows, /^Total sales$/),
        ga_tax_charged: amount(rows, /^Sales tax charged$/), ga_tax_collected: amount(rows, /^Sales tax collected, net$/),
        use_tax: amount(rows, /use tax on your own purchases$/i), use_tax_undecided: number(row(rows, /use tax on your own purchases$/i).note, /(\d+) purchases? (?:is|are) waiting/),
        estimated_due: amount(rows, /^Estimated amount due$/),
        outside_taxable: toCents(/Taxable (\$[\d,.]+)/.exec(outside)?.[1]), outside_tax_collected: toCents(/(\$[\d,.]+)$/.exec(outside)?.[1]),
        report_status: /Provisional/.test(whole) ? 'PROVISIONAL' : 'NOT SHOWN AS PROVISIONAL' };
      surface.records = {
        held: items.map((t) => /^Sale #(\d+) · (\$[\d,.]+) held/.exec(t)).filter(Boolean).map((m) => ({ id: Number(m[1]), cents: toCents(m[2]) })),
        kept: bySale(items.map((t) => /^Sale #(\d+) · (\$[\d,.]+) retained on .* · (tax reviewed|waiting for your tax review)/.exec(t)).filter(Boolean)
          .map((m) => ({ id: Number(m[1]), cents: toCents(m[2]), review: m[3] === 'tax reviewed' ? 'REVIEWED' : 'PENDING' }))),
      };
      surface.requiresRecords = ['held', 'kept'];
    }
    surface.requires = Object.keys(surface.figures);
    return surface;
  }

  // ── reading the API answers the screens received, and the files ────────────────────────────────────────────────────
  const c = (v) => toCents(v);
  const magnitude = (v) => (typeof v === 'number' ? Math.abs(v) : v);
  function readApi(name, body) {
    const surface = { name: `api ${name}`, kind: 'json', basis: body.basis || 'ACCRUAL', from: body.period?.from, to: body.period?.to,
      timeZone: body.period?.time_zone, figures: {}, records: {} };
    if (!surface.timeZone) surface.notStated = ['timeZone'];
    if (name === 'profit') {
      const s = body.sales; const o = body.operating;
      const refunds = o.payments_without_fee.filter((p) => p.kind === 'REFUND').length;
      surface.figures = { gross_sales: c(s.gross_sales), returns_and_allowances: c(s.returns_and_allowances), net_sales: c(s.net_sales), cogs: c(s.cogs),
        missing_cost_lines: s.missing_cost_lines, estimated_cost_lines: s.estimated_cost_lines, operating_expenses: c(o.expenses),
        expenses_without_rate: o.expenses_without_rate.filter((e) => e.nature === 'OPERATING').length, fees: c(o.processing_fees),
        missing_fee_payments: o.payments_without_fee.length - refunds, missing_fee_refunds: refunds, missing_fees: o.payments_without_fee.length,
        losses: c(o.inventory_losses), losses_without_cost: o.losses_without_cost, cancelled_paid: c(o.cancelled_shipments.paid), cancelled_recovered: c(o.cancelled_shipments.recovered),
        cancelled_loss: c(o.cancelled_shipment_costs), use_tax: c(o.use_tax), use_tax_undecided: o.use_tax_undecided, operating_profit: c(o.operating_profit),
        overall_profit: c(o.overall_profit), eligible_kept: c(o.eligible_kept_deposits), kept_amount: c(body.kept_deposits.amount), kept_count: body.kept_deposits.count,
        received: c(body.cash.received), returned: c(body.cash.returned), report_status: body.status };
      surface.records = { fees_unknown: o.payments_without_fee.map((p) => ({ id: `P-${p.payment_id}`, sale_id: p.sale_id, cents: c(p.amount), date: p.paid_on })) };
      surface.requiresRecords = ['fees_unknown'];
    } else if (name === 'books') {
      const p = body.profit; const t = body.tax; const s = body.profit_scope;
      surface.figures = { net_sales: c(p.net_sales), cogs: c(p.cogs), missing_cost_lines: p.missing_cost_lines, operating_expenses: c(p.expenses),
        expenses_without_rate: s.operating_without_rate, fees: c(p.processing_fees), missing_fees: p.payments_without_fee, missing_fee_refunds: s.refunds_without_fee,
        losses: c(p.inventory_losses), losses_without_cost: s.losses_without_cost, cancelled_loss: c(p.cancelled_shipment_costs), use_tax: c(p.use_tax),
        use_tax_undecided: s.use_tax_undecided, operating_profit: c(p.operating_profit), overall_profit: c(p.overall_profit), eligible_kept: c(p.eligible_kept_deposits),
        ga_tax_charged: c(t.charged), ga_tax_collected: c(t.collected), estimated_due: c(t.estimated_due), received: c(body.money.received), returned: c(body.money.returned),
        ga_total_sales: c(body.bridge.worksheet_total_sales), outside_gross: magnitude(c(body.bridge.less_outside_georgia)), unexplained: c(body.bridge.unexplained),
        unexplained_tax: c(body.tax_bridge.unexplained), kept_amount: c(body.events.kept_deposits.amount), kept_count: body.events.kept_deposits.count,
        returns_and_allowances: c(body.events.returns_and_allowances), report_status: body.status };
    } else {
      const s = body.summary;
      const outside = body.jurisdictions.filter((j) => j.scope === 'OUTSIDE');
      const added = (key) => sumShown(outside.map((j) => c(j[key])));
      surface.figures = { ga_gross: c(s.gross_sales), ga_taxable: c(s.taxable_sales), ga_total_sales: c(s.total_sales), ga_tax_charged: c(s.tax_charged),
        ga_tax_collected: c(s.tax_collected), use_tax: sumShown([c(s.use_tax_state), c(s.use_tax_local)]), use_tax_undecided: body.unresolved.filter((u) => u.type === 'UNDECIDED_PURCHASE').length,
        estimated_due: c(s.estimated_due), outside_gross: added('gross_sales'), outside_taxable: added('taxable_sales'), outside_tax_collected: added('tax_collected'), report_status: body.status };
      surface.records = { held: body.deposits.held.map((h) => ({ id: h.sale_id, cents: c(h.amount) })),
        kept: bySale(body.deposits.kept.map((k) => ({ id: k.sale_id, cents: c(k.amount), review: k.tax_review }))) };
      surface.requiresRecords = ['held', 'kept'];
    }
    surface.requires = Object.keys(surface.figures);
    return surface;
  }

  function readFile(name, textOfFile) {
    const rows = parseCsv(textOfFile);
    const one = (key) => { const values = [...new Set(rows.map((r) => r[key]))]; return values.length === 1 ? values[0] : values.join(' and '); };
    const surface = { name: `file ${name}.csv`, kind: 'file', from: one('period_from'), to: one('period_to'), basis: one('basis'), notStated: ['timeZone'], figures: {}, records: {} };
    // A file with no rows states no period. That is right only where the records hold nothing to list, which the count shows.
    if (!rows.length) {
      assert.ok(['tax-adjustments', 'filings'].includes(name), `the ${name} file has no rows`);
      assert.deepEqual(csvHeader(textOfFile), EMPTY_HEADERS[name], `this is not the ${name} file`);
      surface.notStated = ['timeZone', 'from', 'to', 'basis'];
    }
    const counted = () => sumShown(rows.map((r) => c(r.amount_counted)));
    const entries = () => rows.map((r) => ({ id: r.entry_id, sale_id: Number(r.sale_id), cents: toCents(r.amount_counted), date: r.date, status: r.status,
      fee: r.fee_actual || r.fee_estimated ? toCents(r.fee_actual || r.fee_estimated) : 'UNKNOWN' }));
    if (name === 'payments') { surface.figures = { received: counted(), payment_count: rows.length }; surface.records = { payments: entries() }; surface.requiresRecords = ['payments']; }
    if (name === 'refunds') { surface.figures = { returned: counted(), refund_count: rows.length }; surface.records = { refunds: entries() }; surface.requiresRecords = ['refunds']; }
    if (name === 'deposit-tax') {
      const standing = rows.filter((r) => !r.reversed_on);
      surface.figures = { kept_amount: sumShown(standing.map((r) => c(r.amount_kept))), kept_count: standing.length };
      surface.records = { kept: bySale(standing.map((r) => ({ id: Number(r.sale_id), cents: c(r.amount_kept), review: r.tax_review }))) };
      surface.requiresRecords = ['kept'];
    }
    if (name === 'sales') {
      const inState = rows.filter((r) => r.counted_in_tax === 'YES');
      const outside = rows.filter((r) => r.counted_in_tax === 'NO: outside Georgia');
      const sold = (list) => list.filter((r) => r.entry_type === 'SALE');
      const add = (list, ...keys) => sumShown(list.flatMap((r) => keys.map((k) => c(r[k]))));
      surface.figures = { ga_gross: add(sold(inState), 'gross'), ga_tax_charged: add(sold(inState), 'tax'), ga_taxable: add(inState, 'taxable'), ga_total_sales: add(inState, 'exempt', 'taxable'),
        ga_tax_collected: add(inState, 'tax'), outside_gross: add(sold(outside), 'gross'), outside_taxable: add(outside, 'taxable'), outside_tax_collected: add(outside, 'tax') };
      surface.records = { sales: rows.filter((r) => r.entry_type === 'SALE').map((r) => ({ id: Number(r.sale_id), cents: c(r.gross), tax: c(r.tax), scope: r.counted_in_tax === 'YES' ? 'GA' : 'OUTSIDE' })) };
      surface.requiresRecords = ['sales'];
    }
    if (name === 'tax-liabilities') {
      const totalOf = (item) => { const found = rows.filter((r) => r.row_type === 'TOTAL' && r.item === item); return found.length === 1 ? c(found[0].amount) : undefined; };
      const outside = (key) => sumShown(rows.filter((r) => r.row_type === 'OUTSIDE_GEORGIA').map((r) => c(r[key])));
      surface.figures = { ga_gross: totalOf('gross_sales'), ga_taxable: totalOf('taxable_sales'), ga_total_sales: totalOf('total_sales'), ga_tax_charged: totalOf('tax_charged'),
        ga_tax_collected: totalOf('tax_collected'), use_tax: sumShown([totalOf('use_tax_state'), totalOf('use_tax_local')]), estimated_due: totalOf('estimated_due'),
        outside_taxable: outside('taxable_sales'), outside_tax_collected: outside('tax_collected') };
    }
    if (name === 'use-tax') {
      const standing = rows.filter((r) => !r.reversed_on);
      surface.figures = { use_tax: sumShown(standing.flatMap((r) => (r.determination === 'UNDECIDED' ? [c(r.state_tax), c(r.local_tax)] : [c(r.state_tax_counted), c(r.local_tax_counted)]))),
        use_tax_undecided: standing.filter((r) => r.counted_in_tax === 'NO: not decided').length };
      surface.records = { use_tax_items: standing.map((r) => ({ id: r.entry_id, determination: r.determination,
        cents: r.determination === 'UNDECIDED' ? sumShown([c(r.state_tax), c(r.local_tax)]) : sumShown([c(r.state_tax_counted), c(r.local_tax_counted)]) })) };
      surface.requiresRecords = ['use_tax_items'];
    }
    if (name === 'expenses') {
      const operating = rows.filter((r) => r.nature === 'OPERATING');
      surface.figures = { operating_expenses: sumShown(operating.map((r) => c(r.usd_amount))), expenses_without_rate: operating.filter((r) => r.usd_amount === 'UNKNOWN').length };
      surface.records = { expenses: rows.map((r) => ({ id: r.entry_id, cents: c(r.usd_amount), date: r.date, nature: r.nature })) };
      surface.requiresRecords = ['expenses'];
    }
    if (name === 'cogs') {
      surface.figures = { cogs: sumShown(rows.map((r) => c(r.cogs))), missing_cost_lines: rows.filter((r) => r.cogs === 'UNKNOWN').length,
        estimated_cost_lines: rows.filter((r) => r.cost_status === 'ESTIMATED').length };
      surface.records = { cost_lines: rows.map((r) => ({ id: r.entry_id, sale_id: Number(r.sale_id), cents: c(r.cogs), status: r.cost_status })) };
      surface.requiresRecords = ['cost_lines'];
    }
    if (name === 'tax-adjustments') surface.figures = { tax_adjustment_entries: rows.length };
    if (name === 'filings') surface.figures = { filing_entries: rows.length };
    if (name === 'reconciliation') {
      const item = (section, key) => { const found = rows.filter((r) => r.section === section && r.item === key); return found.length === 1 ? toCents(found[0].amount) : undefined; };
      const wanted = [['PROFIT', 'net_sales'], ['PROFIT', 'cogs'], ['PROFIT', 'expenses', 'operating_expenses'], ['PROFIT', 'processing_fees', 'fees'], ['PROFIT', 'inventory_losses', 'losses'],
        ['PROFIT', 'cancelled_shipment_costs', 'cancelled_loss'], ['PROFIT', 'use_tax'], ['PROFIT', 'operating_profit'], ['PROFIT', 'overall_profit'],
        ['TAX', 'collected', 'ga_tax_collected'], ['TAX', 'estimated_due'], ['MONEY', 'received'], ['MONEY', 'returned'], ['IN_THE_PERIOD', 'kept_deposits', 'kept_amount'],
        ['IN_THE_PERIOD', 'returns_and_allowances'], ['TIE_TO_PROFIT', 'worksheet_total_sales', 'ga_total_sales'], ['TIE_TO_PROFIT', 'unexplained'], ['TIE_TAX_TO_RECORDS', 'unexplained', 'unexplained_tax']];
      for (const [section, key, as = key] of wanted) surface.figures[as] = item(section, key);
      // These two are counts: the file writes them without cents.
      const count = (key) => Number(rows.find((r) => r.section === 'PROFIT' && r.item === key)?.amount);
      surface.figures.missing_cost_lines = count('missing_cost_lines');
      surface.figures.missing_fees = count('payments_without_fee');
      surface.figures.report_status = one('figures_status');
    }
    surface.requires = Object.keys(surface.figures);
    return surface;
  }

  // ── one capture of everything ──────────────────────────────────────────────────────────────────────────────────────
  const sourceNow = async () => {
    const found = await sourceOf(db, { from, to, build: BUILD });
    const f = found.figures;
    f.report_status = [f.cogs, f.fees, f.losses, f.operating_expenses, f.use_tax].some((x) => x.missing > 0) ? 'PROVISIONAL' : 'COMPLETE';
    return found;
  };
  const stamp = async (surface) => ({ ...surface, snapshot: await snapshotOf(db), build: (await send('GET', '/api/version', undefined, null)).body.commit });

  async function open(tab) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
  }
  // Each tab loads its own default dates first. That answer must not be taken for the month asked for, so it is let finish,
  // and the answer compared has to carry the chosen dates.
  async function show(tab, fill, answers) {
    await open(tab);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Show', exact: true }).and(page.locator(':enabled')).waitFor();
    await fill();
    const asked = (r) => answers.test(r.url()) && r.url().includes(`from=${from}`) && r.url().includes(`to=${to}`) && r.request().method() === 'GET';
    const [response] = await Promise.all([page.waitForResponse(asked), page.getByRole('button', { name: 'Show', exact: true }).click()]);
    assert.equal(response.status(), 200, `${tab}: ${response.status()}`);
    await page.getByRole('button', { name: 'Show', exact: true }).and(page.locator(':enabled')).waitFor();
    await page.waitForTimeout(500);
    return response.json();
  }
  async function picture(label, name) {
    for (const [screen, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(300);
      const health = await layoutHealth(page);
      assert.equal(health.horizontalOverflow, false, `${name} at ${width}px scrolls sideways ${health.overflowingElements.join(' ')}`);
      await page.screenshot({ path: path.join(OUT, label, `${screen}-${name}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // Presses one file button and waits for the file. If none arrives, says what the server and the screen answered.
  async function downloadFrom(button) {
    const answers = [];
    const note = (r) => { if (r.url().includes('/export/')) answers.push(`${r.request().method()} ${r.status()} ${new URL(r.url()).pathname}`); };
    page.on('response', note);
    // How many times the screen itself asked the browser to save a file.
    await page.evaluate(() => {
      window.__asked = [];
      if (window.__counting) return;
      window.__counting = true;
      const click = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () { if (this.download) window.__asked.push(this.download); return click.call(this); };
    });
    const again = async () => {
      try { await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.getByRole('button', { name: button, exact: true }).click()]); return 'a file arrived'; }
      catch { return 'no file'; }
    };
    try {
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: button, exact: true }).click()]);
      return download;
    } catch (error) {
      const notices = await page.locator('.pos-notice').allInnerTexts().catch(() => []);
      const found = await page.getByRole('button', { name: button, exact: true }).count().catch(() => -1);
      const asked = await page.evaluate(() => window.__asked.join(', ')).catch(() => 'unknown');
      const second = await again();
      await page.reload({ waitUntil: 'networkidle' });
      await open('Books');
      await page.getByRole('button', { name: button, exact: true }).waitFor({ timeout: 20000 }).catch(() => {});
      const third = await again();
      const tries = `The screen asked to save: ${asked || 'nothing'}. Pressed again: ${second}. After reloading: ${third}. Chrome ${browser.version()}.`;
      throw new Error(`No file from "${button}". ${tries} Export answers: ${answers.join(', ') || 'none'}. Buttons with that name: ${found}. Screen notices: ${notices.join(' | ').slice(0, 400) || 'none'}.\n${error.message}`);
    } finally {
      page.off('response', note);
    }
  }

  async function capture(label) {
    fs.mkdirSync(path.join(OUT, label), { recursive: true });
    const before_ = await sourceNow();
    const surfaces = [];
    await page.goto(`${FRONT}${ADMIN}/pos/finance`, { waitUntil: 'networkidle' });
    const month = from.slice(0, 7);
    const fillDates = async () => { await page.getByLabel('From', { exact: true }).fill(from); await page.getByLabel('To', { exact: true }).fill(to); };
    const fills = {
      profit: ['Profit', fillDates, /\/api\/admin\/finance\/report\?/],
      books: ['Books', fillDates, /\/api\/admin\/finance\/books\?/],
      tax: ['Tax', async () => { await page.getByLabel('First month').fill(month); await page.getByLabel('Last month').fill(month); }, /\/api\/admin\/finance\/tax\/report\?/],
    };
    for (const name of SCREENS) {
      const body = await show(...fills[name]);
      surfaces.push(await stamp(await readScreen(name)));
      surfaces.push(await stamp(readApi(name, body)));
      fs.writeFileSync(path.join(OUT, label, `${name}.json`), JSON.stringify(body, null, 1));
      await picture(label, name);
      if (name === 'books') {
        for (const [file, button] of Object.entries(FILES)) {
          const download = await downloadFrom(button);
          const saved = path.join(OUT, label, `${file}.csv`);
          await download.saveAs(saved);
          surfaces.push(await stamp(readFile(file, fs.readFileSync(saved, 'utf8'))));
        }
      }
    }
    const later = await sourceNow();
    assert.equal(later.snapshot, before_.snapshot, 'the records changed while they were being captured');
    return { source: before_, surfaces };
  }
  const NAMES = [...SCREENS.flatMap((n) => [`screen ${n}`, `api ${n}`]), ...Object.keys(FILES).map((n) => `file ${n}.csv`)];
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...NAMES].sort(), 'every surface has its fixed list of what it shows');

  function report(label, src, surfaces, findings) {
    const keys = Object.keys(src.figures);
    const shown = (v) => (v === undefined ? '' : typeof v === 'object' && v ? `${v.cents}${v.missing ? ` (+${v.missing} unknown)` : ''}` : v);
    const md = [`# Reconciliation: ${label}`, '', `Build ${src.build} · snapshot ${src.snapshot} · ${src.from} to ${src.to} · ${src.basis} · ${src.timeZone}`,
      '', `Result: ${findings.length ? `FAIL, ${findings.length} difference(s)` : 'PASS, no unexplained difference'}. Money is in cents.`, '',
      `| Figure | Records | ${surfaces.map((s) => s.name).join(' | ')} |`, `|---|---|${surfaces.map(() => '---').join('|')}|`,
      ...keys.map((k) => `| ${k} | ${shown(src.figures[k])} | ${surfaces.map((s) => shown(s.figures[k])).join(' | ')} |`),
      '', '## Records', '', ...Object.entries(src.records).map(([name, list]) => `- ${name}: ${list.map((r) => `${r.id}${r.sale_id ? ` (sale #${r.sale_id})` : ''} ${r.cents}${r.fee !== undefined ? ` fee ${r.fee}` : ''}`).join('; ') || 'none'}`),
      ...(findings.length ? ['', '## Differences', '', '```', describeFindings(findings), '```'] : [])];
    fs.writeFileSync(path.join(OUT, label, 'comparison.md'), `${md.join('\n')}\n`);
  }

  before(async () => {
    assert.equal(CFG.name, 'e2e', 'this suite changes data: it runs in the disposable environment only');
    const built = builder(['--profile', 'current']);
    assert.equal(built.status, 0, scrub(`${built.stdout}${built.stderr}`));
    const { Pool } = require(path.join(SERVER, 'node_modules', 'pg'));
    db = new Pool({ connectionString: databaseUrl, max: 4 });
    db.on('error', () => {});
    const bcrypt = require(path.join(SERVER, 'node_modules', 'bcryptjs'));
    const password = crypto.randomBytes(12).toString('hex');
    await q('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)', ['recon', 'reconowner', await bcrypt.hash(password, 10), 'admin']);
    ([{ today }] = await q("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    from = `${today.slice(0, 7)}-01`;
    to = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10);

    const port = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
    backend = spawn(process.execPath, ['server.js'], { cwd: SERVER, env: { ...process.env, ...guarded, PORT: String(port), JWT_SECRET: crypto.randomBytes(24).toString('hex'), NODE_ENV: 'test', POS_RECORDING: 'on',
      FRONTEND_URL: FRONT, GIT_COMMIT_SHA: BUILD, CONTACT_FORM_DRY_RUN: 'true', RESEND_API_KEY: '', INQUIRY_EMAIL: '', INQUIRY_EMAIL_FALLBACK: '' } });
    let log = '';
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`backend did not start: ${scrub(log).slice(-600)}`)), 90000);
      const read = (d) => { log += d; if (log.includes('Server running')) { clearTimeout(timer); res(); } };
      backend.stdout.on('data', read); backend.stderr.on('data', read);
      backend.on('exit', (code) => { clearTimeout(timer); rej(new Error(`backend exited ${code}: ${scrub(log).slice(-600)}`)); });
    });
    base = `http://127.0.0.1:${port}`;
    const signedIn = await send('POST', '/api/auth/login', { username: 'reconowner', password }, null);
    ({ token, user } = signedIn.body);
    assert.ok(token, 'signed in');
    await scenario();

    browser = await launch();
    context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
    // The frontend calls the shared backend's address: this suite's page is sent to its own backend instead. Loopback only.
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const loopback = ['localhost', '127.0.0.1'].includes(url.hostname);
      if (['data:', 'blob:'].includes(url.protocol)) return route.continue();
      if (loopback && (url.port === String(CFG.back) || (url.port === String(CFG.front) && /^\/(api|uploads)\//.test(url.pathname)))) {
        return route.continue({ url: `${base.replace('127.0.0.1', url.hostname)}${url.pathname}${url.search}` });
      }
      if (loopback && url.port === String(CFG.front)) return route.continue();
      blocked.push(url.origin);
      return route.abort('blockedbyclient');
    });
    await context.addInitScript(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); }, [token, JSON.stringify(user)]);
    page = await context.newPage();
    page.on('request', (r) => { if (!['GET', 'OPTIONS', 'HEAD'].includes(r.method())) writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
  });

  after(async () => {
    if (browser) await browser.close();
    if (backend && backend.exitCode === null) await new Promise((res) => { backend.on('exit', res); backend.kill(); });
    if (db) await db.end();
    const dropped = builder(['--drop']);
    assert.equal(dropped.status, 0, 'the scratch database of this suite was not dropped');
  });

  it('the records hold the scenario: $325.40 received, $42.80 returned, $70 held, $180 net sales, fees missing on five payments and one refund', async () => {
    source = await sourceNow();
    const f = source.figures;
    assert.deepEqual([f.received, f.returned, f.held, f.net_sales, f.operating_profit, f.missing_fee_payments, f.missing_fee_refunds, f.payment_count, f.refund_count],
      [32540, 4280, 7000, 18000, 15840, 5, 1, 6, 1]);
    assert.deepEqual(source.records.held, [{ id: 5, cents: 7000 }]);
    assert.deepEqual(source.records.payments.filter((p) => p.sale_id === 5).map((p) => p.cents), [4000, 3000]);
  });

  it('every screen, API answer and file agrees with the records, on one build, one snapshot, one month and one basis', async () => {
    taken = await capture('scenario');
    const findings = reconcile(taken.source, taken.surfaces, EXPECTED);
    report('scenario', taken.source, taken.surfaces, findings);
    assert.equal(findings.length, 0, `\n${describeFindings(findings)}`);
    assert.equal(taken.surfaces.length, NAMES.length);
  });

  it('a payments file captured before sale #5 was paid is reported: the capture, the two payments and the $70', async () => {
    const early = { ...readFile('payments', earlyPaymentsCsv), snapshot: earlySnapshot, build: BUILD };
    const findings = reconcile(taken.source, [early], ['file payments.csv']);
    const has = (cls, code, key) => findings.some((x) => x.class === cls && x.code === code && (!key || x.key === key));
    assert.ok(has('CAPTURE', 'SNAPSHOT_MISMATCH'), describeFindings(findings));
    assert.equal(findings.filter((x) => x.code === 'MISSING_RECORD').length, 2);
    const received = findings.find((x) => x.code === 'VALUE_MISMATCH' && x.key === 'received');
    assert.equal(received.expected - received.found, 7000);
    fs.writeFileSync(path.join(OUT, 'negative-earlier-capture.txt'), `${describeFindings(findings)}\n`);
  });

  it('deliberately broken copies are each reported', async () => {
    const good = (name) => taken.surfaces.find((s) => s.name === name);
    const csvText = fs.readFileSync(path.join(OUT, 'scenario', 'payments.csv'), 'utf8').split('\r\n').filter(Boolean);
    const caught = [];
    const expectFinding = (what, surfaces, cls, code) => {
      const findings = reconcile(taken.source, surfaces, surfaces.map((s) => s.name));
      assert.ok(findings.some((x) => x.class === cls && x.code === code), `${what} was not reported as ${code}:\n${describeFindings(findings)}`);
      caught.push(`${what}\n${describeFindings(findings)}\n`);
    };
    const shortened = readFile('payments', `${csvText.slice(0, -1).join('\r\n')}\r\n`);
    expectFinding('the last payment left out of the export', [{ ...good('file payments.csv'), ...shortened, snapshot: taken.source.snapshot, build: BUILD }], 'REPORT', 'MISSING_RECORD');
    const books = good('screen books');
    expectFinding('an unknown use tax shown as $0.00', [{ ...books, figures: { ...books.figures, use_tax: 0 } }], 'REPORT', 'VALUE_MISMATCH');
    expectFinding('one cent of profit', [{ ...books, figures: { ...books.figures, operating_profit: books.figures.operating_profit + 1 } }], 'REPORT', 'VALUE_MISMATCH');
    expectFinding('a figure no longer on the screen', [{ ...books, figures: { ...books.figures, fees: null } }], 'REPORT', 'MISSING_VALUE');
    expectFinding('a report for the whole year', [{ ...books, from: `${today.slice(0, 4)}-01-01` }], 'CAPTURE', 'FROM_MISMATCH');
    expectFinding('a capture from another build', [{ ...books, build: 'another' }], 'CAPTURE', 'BUILD_MISMATCH');
    // A surface that keeps a record but drops what it says about it, or drops a figure and no longer says it requires it.
    const file = good('file payments.csv');
    expectFinding('a payment listed with nothing but its number', [{ ...file, records: { payments: file.records.payments.map((r, i) => (i ? r : { id: r.id })) } }], 'REPORT', 'MISSING_FIELD');
    const api = good('api tax');
    const dropped = { ...api, figures: { ...api.figures, outside_gross: undefined }, requires: api.requires.filter((k) => k !== 'outside_gross') };
    const unnoticed = reconcile(taken.source, [dropped], { 'api tax': EXPECTED['api tax'] });
    assert.ok(unnoticed.some((x) => x.code === 'MISSING_VALUE' && x.key === 'outside_gross'), describeFindings(unnoticed));
    caught.push(`a figure dropped from an answer\n${describeFindings(unnoticed)}\n`);
    fs.writeFileSync(path.join(OUT, 'negative-broken-copies.txt'), caught.join('\n'));
    for (const answer of ['', '{"error":"Not found"}', '<!DOCTYPE html>', '"a","b"\r\n']) assert.throws(() => readFile('filings', answer), /filings file/);
    const without = reconcile(taken.source, taken.surfaces.filter((s) => s.name !== 'screen tax'), EXPECTED);
    assert.ok(without.some((x) => x.code === 'MISSING_SURFACE'));
  });

  it('with a Georgia sale and a sale retained twice added, every surface still agrees', async () => {
    parts = taken.source.figures;
    const georgia = await location('Synthetic Georgia venue', 'GA');
    await sell('49.00', {}, georgia);
    const twice = await hold('50.00');
    await pay(twice, '30.00');
    // The second agreement covers the total retained.
    for (const total of ['10.00', '20.00']) {
      await ok('POST', `/api/sales/${twice.id}/forfeit`, { client_request_id: requestId(), amount: '10.00', reason: 'Synthetic: never collected', override_terms: true,
        customer_agreement: { agreed_on: today, channel: 'EMAIL', amount: total, words: 'Synthetic: I agree that you keep this amount' }, confirm: true });
    }
    // The same change seen against the first capture: the records moved, and the check says so.
    const moved = await sourceNow();
    assert.ok(reconcile(moved, [taken.surfaces.find((s) => s.name === 'screen profit')], []).some((x) => x.code === 'SNAPSHOT_MISMATCH'));
    const again = await capture('with-georgia-sale');
    const findings = reconcile(again.source, again.surfaces, EXPECTED);
    report('with-georgia-sale', again.source, again.surfaces, findings);
    // A retention dropped from the worksheet is reported although the sale still has another listed.
    const sheet = again.surfaces.find((s) => s.name === 'screen tax');
    const short = { ...sheet, records: { ...sheet.records, kept: sheet.records.kept.map((k) => (k.id === `${twice.id}-PENDING` ? { ...k, cents: 1000 } : k)) } };
    assert.ok(reconcile(again.source, [short], []).some((x) => x.code === 'RECORD_MISMATCH'), 'one of two retentions dropped');
    assert.equal(findings.length, 0, `\n${describeFindings(findings)}`);
    const f = again.source.figures;
    assert.deepEqual([f.ga_gross, f.ga_tax_collected, f.received - parts.received, f.net_sales - parts.net_sales], [4900, 343, 8243, 4900]);
    assert.deepEqual([f.kept_count - parts.kept_count, f.kept_amount - parts.kept_amount, f.held - parts.held], [2, 2000, 1000]);
  });

  it('capturing wrote nothing, reached nothing but this machine and raised no page error', () => {
    assert.deepEqual(writes, []);
    assert.deepEqual(blocked, []);
    assert.deepEqual(pageErrors, []);
  });
});
