'use strict';
// ARCH-POS-01 (POS-10) on the screens: shipment costs with documented exchange rates, a sale without a cost, expenses, a
// written-off piece and the profitability report, on a desktop and on a phone. Every name, figure and rate is invented.
// Disposable environment only: sales and cost records can never be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');

const jwt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'jsonwebtoken'));
const POS = '/ckk-secure-admin/pos';
const RUN = `${process.pid}-${Date.now()}`;
const STAFF = { id: `e2e-pos11-${RUN}`, username: `e2e-pos11-seller-${RUN}` };
const PHONE = 390;
const DESKTOP = 1280;
const usd = (v) => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

describe('POS-10 screens', () => {
  let browser; let pool; let ownerToken; let staffToken; let placeId; let shipment; let today;
  let n = 0;
  const made = {};
  const call = async (method, url, body, token = ownerToken) => {
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${method} ${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const post = (url, body, token) => call('POST', url, body, token);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

  async function artwork(title) {
    const id = `e2e-pos11-${n++}-${RUN}`;
    await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 5000, 100, $3, 'IN_STOCK', false)",
      [id, title, `POS11-${n}-${RUN}`]);
    return id;
  }
  async function sell(lines) {
    const draft = await post('/api/sales', { client_request_id: `pos11e2e-${RUN}-${n++}`, channel: 'EXHIBITION', tax_location_id: placeId, lines });
    const held = await post(`/api/sales/${draft.id}/hold`, {});
    const paid = await post(`/api/sales/${draft.id}/payments`, { client_request_id: `pos11e2e-pay-${RUN}-${n++}`, method: 'CASH', amount: held.money.to_collect, entries_seen: 0 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {}, staffToken);
    await post(`/api/sales/${draft.id}/complete`, {}, staffToken);
    return draft.id;
  }

  async function open(who, width, route) {
    const session = await newPage(browser, { width, height: 844, admin: who === 'owner' });
    if (who === 'staff') {
      await session.context.addInitScript(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); },
        [staffToken, JSON.stringify({ id: STAFF.id, username: STAFF.username, role: 'staff' })]);
    }
    await goto(session.page, route);
    return session;
  }
  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], name);
    assert.deepEqual(health.brokenImages, [], name);
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS11', name);
    await page.setViewportSize(view);
  };
  const clean = (session) => {
    assert.deepEqual(session.blockedRequests, []);
    assert.deepEqual(session.consoleErrors.filter((e) => !/favicon|400|409|403|net::ERR_FAILED/i.test(e)), []);
  };
  const tab = (page, name) => page.getByRole('tab', { name }).click();

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    ({ today } = await one("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"));
    const place = await post('/api/admin/tax/locations', { name: `POS11 synthetic fair ${RUN}`, kind: 'VENUE', state: 'WY', county_code: '996' });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;

    // A delivered shipment with three of one work and one of another, supplier cost and freight entered on the shipment.
    made.peacock = await artwork('Synthetic Peacock Panel');
    made.elephant = await artwork('Synthetic Elephant Scroll');
    shipment = await post('/api/admin/shipments', { reference_number: `POS11-E2E-${RUN}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' });
    const items = [];
    for (const [art, quantity] of [[made.peacock, 3], [made.elephant, 1]]) items.push((await post(`/api/admin/shipments/${shipment.id}/items`, { artwork_id: art, quantity })).shipmentItem.id);
    for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) {
      await call('PATCH', `/api/admin/shipments/${shipment.id}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) });
    }
    await pool.query("UPDATE physical_inventory SET status = 'AVAILABLE' WHERE shipment_id = $1", [shipment.id]);
    for (const [itemId, cost] of [[items[0], '830.00'], [items[1], '1660.00']]) {
      const view = await call('GET', `/api/admin/shipments/${shipment.id}/costing`);
      const current = view.lines.find((l) => l.shipment_item_id === itemId);
      await call('PUT', `/api/admin/shipments/${shipment.id}/costing/lines/${itemId}`, { ...current, purchase_unit_cost: cost, version: current.version });
    }
    const freight = await post(`/api/admin/shipments/${shipment.id}/expenses`, { category: 'FREIGHT', treatment: 'SEPARATE', currency: 'INR', amount: '1000.00', reference: `SYN-AWB-${RUN}`, payment_date: '2025-02-03' });
    const split = await post(`/api/admin/expenses/${freight.id}/allocation/preview`, { method: 'UNITS' });
    await post(`/api/admin/expenses/${freight.id}/allocation`, { method: 'UNITS', expense_version: freight.version, expected_run_no: null,
      expected: Object.fromEntries(split.lines.map((l) => [l.shipment_item_id, l.amount])) });
    made.freight = freight.id;
    const units = (await pool.query('SELECT id, artwork_id FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [shipment.id])).rows;
    made.units = units.filter((u) => u.artwork_id === made.peacock).map((u) => u.id);
    made.elephantUnit = units.find((u) => u.artwork_id === made.elephant).id;

    // Sold before any cost was recorded: one piece, and one made-to-order work.
    made.pieceSale = await sell([{ line_type: 'UNIT', physical_inventory_id: made.units[0], unit_price: '120.00' }]);
    made.customSale = await sell([{ line_type: 'CUSTOM', title: `Synthetic commission ${RUN}`, unit_price: '300.00' }]);
    await pool.query("UPDATE physical_inventory SET status = 'DAMAGED' WHERE id = $1", [made.units[2]]);
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = $1', [placeId]);
      await pool.query('UPDATE users SET active = false WHERE id = $1', [STAFF.id]).catch(() => {});
      await pool.end();
    }
  });

  // The owner records that cash carries no fee (until then each cash payment is listed as unknown).
  const cashIsFree = () => post('/api/admin/payments/fee-rates', { method: 'CASH', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'invented for testing: cash carries no fee' });

  it('before costs are recorded the report says it is provisional and shows no margin (desktop and phone)', async () => {
    for (const [width, label] of [[DESKTOP, 'desktop'], [PHONE, 'phone']]) {
      const session = await open('owner', width, `${POS}/finance`);
      const { page, context } = session;
      try {
        await page.getByText('Provisional. These figures can still change.').waitFor();
        const summary = await page.getByTestId('profit-summary').innerText();
        // Neither sold work has a cost yet, so no profit or margin is stated at all.
        assert.match(summary, /no profit or margin is worked out/);
        const figure = (label) => page.getByTestId('profit-summary').locator('dt', { hasText: new RegExp(`^${label}`) }).locator('xpath=following-sibling::dd[1]').innerText();
        for (const label of ['Gross profit', 'Gross margin']) assert.equal(await figure(label), 'Unavailable', label);
        const report = await call('GET', `/api/admin/finance/report?from=${today.slice(0, 7)}-01&to=${today}`);
        assert.ok(summary.includes(usd(report.sales.net_sales)), 'the screen shows the server’s net sales');
        assert.match(summary, /Operating profit\s+Unavailable/);
        await page.getByRole('heading', { name: 'Sales without a cost' }).waitFor();
        assert.match(summary, /Known cost of goods sold/);
        assert.match(summary, /Overall profit\s+Unavailable/);
        assert.match(summary, /operating expenses[\s\S]*processing fees/i); // what is known is still listed
        await page.getByText('Valuation review needed:').waitFor();
        // ARCH-POS-14 (F-01): was "... cash payment(s) from <date> are not known to be free of fees".
        await page.getByText(/(The processing fee is|Processing fees are) unknown for \d+ cash payments?.*dated [A-Z][a-z]{2} \d{1,2}, \d{4}/).waitFor();
        await page.getByText(/Each figure counts on its own date/).waitFor();
        await picture(page, `${label}-1-report-provisional`);
        clean(session);
      } finally { await context.close(); }
    }
  });

  it('the owner gives the exchange rates, previews the cost of each piece and records it (desktop)', async () => {
    await cashIsFree();
    const session = await open('owner', DESKTOP, `${POS}/finance`);
    const { page, context } = session;
    try {
      await tab(page, 'Costs');
      await page.getByRole('heading', { name: /^Sold without a cost/ }).waitFor();
      const row = page.getByRole('listitem').filter({ hasText: `POS11-E2E-${RUN}` }).filter({ hasText: 'piece(s)' });
      await row.getByRole('button', { name: 'Costs' }).click();
      const panel = page.getByTestId('shipment-costs');
      await panel.getByText('What makes up the cost').waitFor();
      await panel.getByText('Dollar amount unknown until').first().waitFor();
      await picture(page, 'desktop-2-shipment-costs-rates-missing');

      await panel.getByLabel('Supplier purchase cost rupees for one dollar').fill('83');
      await panel.getByLabel('Supplier purchase cost rate date').fill('2025-02-01');
      await panel.getByLabel('Supplier purchase cost rate source').fill('Synthetic bank advice');
      await panel.getByLabel('freight rupees for one dollar').fill('100');
      await panel.getByLabel('freight rate date').fill('2025-02-03');
      await panel.getByLabel('freight rate source').fill('Synthetic bank advice');
      assert.equal(await panel.getByRole('button', { name: /^Record these costs/ }).isDisabled(), true, 'not before a preview of what was typed');
      await panel.getByLabel('Every cost of this shipment is recorded').check();
      await panel.getByRole('button', { name: 'Preview costs' }).click();
      // Purchase 4,150 rupees = $50.00; freight 1,000 rupees = $10.00 shared over four pieces.
      await panel.getByText(`Piece #${made.units[0]}: $12.50`).waitFor();
      await panel.getByText(`Piece #${made.elephantUnit}: $22.50`).waitFor();
      await panel.getByText(/cost unknown → \$12\.50/).waitFor();
      assert.equal((await one('SELECT count(*)::int AS n FROM unit_costs WHERE physical_inventory_id = $1', [made.units[0]])).n, 0, 'a preview records nothing');
      await picture(page, 'desktop-3-shipment-cost-preview');
      await panel.getByRole('button', { name: /^Record these costs \(4 piece/ }).click();
      await panel.getByText('Costs recorded for 4 piece(s).').waitFor();
      assert.equal((await one('SELECT amount FROM unit_costs WHERE physical_inventory_id = $1', [made.units[0]])).amount, '12.50');
      await picture(page, 'desktop-4-shipment-costs-recorded');

      // The made-to-order work has its own cost.
      const missing = page.getByTestId('missing-costs');
      const commission = missing.getByRole('listitem').filter({ hasText: `Synthetic commission ${RUN}` });
      await commission.getByRole('button', { name: 'Enter cost' }).click();
      await commission.getByLabel('This figure is').selectOption('ESTIMATED');
      await commission.getByLabel('Total cost').fill('80.00');
      await commission.getByLabel('What it is based on').fill('Synthetic: the artist’s quotation');
      await picture(page, 'desktop-5-made-to-order-cost');
      await commission.getByRole('button', { name: 'Record cost' }).click();
      await page.getByText(/^Recorded: Cost of/).waitFor();
      // The estimate can be found again, to be replaced when the invoice arrives.
      const recorded = page.getByTestId('recorded-costs').getByRole('listitem').filter({ hasText: `Synthetic commission ${RUN}` });
      await recorded.getByText('Cost $80.00').waitFor();
      await recorded.getByRole('button', { name: 'Change' }).click();
      await recorded.getByTestId('cost-entry').waitFor();
      await picture(page, 'desktop-5b-recorded-cost-change');
      clean(session);
    } finally { await context.close(); }
  });

  it('a phone: the shipment screen keeps every figure readable', async () => {
    const session = await open('owner', PHONE, `${POS}/finance`);
    const { page, context } = session;
    try {
      await tab(page, 'Costs');
      const row = page.getByRole('listitem').filter({ hasText: `POS11-E2E-${RUN}` }).filter({ hasText: 'piece(s)' });
      await row.getByRole('button', { name: 'Costs' }).click();
      await page.getByTestId('shipment-costs').getByText('These are the costs on record.').waitFor();
      await picture(page, 'phone-2-shipment-costs');
      clean(session);
    } finally { await context.close(); }
  });

  it('expenses: dollars, rupees without a rate, a likely duplicate, and a reversal (desktop and phone)', async () => {
    const session = await open('owner', DESKTOP, `${POS}/finance`);
    const { page, context } = session;
    const form = page.getByTestId('expense-form');
    const enter = async ({ category, amount, description, currency, vendor }) => {
      await form.getByLabel('Category').selectOption(category);
      if (currency) await form.getByLabel('Currency').selectOption(currency);
      await form.getByLabel('Amount').fill(amount);
      await form.getByLabel('Description').fill(description);
      await form.getByLabel('Paid to').fill(vendor);
      await form.getByRole('button', { name: 'Record' }).click();
    };
    try {
      await tab(page, 'Expenses');
      await enter({ category: 'EXHIBITION', amount: '45.00', description: `Synthetic booth ${RUN}`, vendor: 'Synthetic Fair' });
      await form.getByText('Recorded.').waitFor();
      await enter({ category: 'EXHIBITION', amount: '45.00', description: `Synthetic booth again ${RUN}`, vendor: 'Synthetic Fair' });
      await form.getByText(/is already recorded/).waitFor();
      await form.getByLabel('Why this is a different payment').waitFor();
      await picture(page, 'desktop-6-likely-duplicate-stopped');
      assert.equal((await one("SELECT count(*)::int AS n FROM finance_entries WHERE description LIKE $1", [`Synthetic booth%${RUN}`])).n, 1);

      await page.reload({ waitUntil: 'networkidle' });
      await tab(page, 'Expenses');
      await enter({ category: 'SOFTWARE', amount: '500.00', currency: 'INR', description: `Synthetic software ${RUN}`, vendor: 'Synthetic Vendor' });
      await form.getByText('Recorded.').waitFor();
      await page.getByText('exchange rate not yet known').first().waitFor();
      await picture(page, 'desktop-7-expenses-list');

      const item = page.getByRole('listitem').filter({ hasText: `Synthetic software ${RUN}` });
      await item.getByRole('button', { name: 'Reverse' }).click();
      await item.getByLabel('Why is it being reversed?').fill('Synthetic: entered on the wrong card');
      await item.getByRole('button', { name: 'Reverse it' }).click();
      await page.getByText(/stays in the records with its reversal/).waitFor();
      clean(session);
    } finally { await context.close(); }

    const phone = await open('owner', PHONE, `${POS}/finance`);
    try {
      await tab(phone.page, 'Expenses');
      await phone.page.getByText(`Synthetic booth ${RUN}`).waitFor();
      await picture(phone.page, 'phone-3-expenses');
      clean(phone);
    } finally { await phone.context.close(); }
  });

  it('a damaged piece is written off, and the report then carries every part of the profit (desktop and phone)', async () => {
    const session = await open('owner', DESKTOP, `${POS}/finance`);
    const { page, context } = session;
    try {
      await tab(page, 'Losses');
      const row = page.getByRole('listitem').filter({ hasText: `Piece #${made.units[2]} ·` });
      await row.getByRole('button', { name: 'Write off' }).click();
      await row.getByLabel('What happened').fill('Synthetic: water damage beyond repair');
      await picture(page, 'desktop-8-write-off');
      await row.getByRole('button', { name: 'Write off' }).click();
      await page.getByText(`Piece #${made.units[2]} written off.`).waitFor();

      await tab(page, 'Profit');
      await page.getByTestId('profit-summary').waitFor();
      const report = await call('GET', `/api/admin/finance/report?from=${today.slice(0, 7)}-01&to=${today}`);
      const summary = await page.getByTestId('profit-summary').innerText();
      for (const figure of [report.sales.net_sales, report.sales.cogs, report.operating.expenses, report.operating.inventory_losses]) {
        assert.ok(summary.includes(usd(figure)), `the screen shows ${figure}`);
      }
      await page.getByText('By shipment').click();
      await page.getByText('By artwork').click();
      await picture(page, 'desktop-9-report-after-costs');

      // Narrowed to the shipment: one sold piece, $120.00 for $12.50 of cost; expenses are not split across shipments.
      await page.getByText('Narrow to an artwork, category or shipment').click();
      await page.getByLabel('Shipment').selectOption(String(shipment.id));
      await page.getByRole('button', { name: 'Show' }).click();
      await page.getByText('a narrowed report stops at gross profit').waitFor();
      const narrowed = await page.getByTestId('profit-summary').innerText();
      assert.match(narrowed, /Net sales[\s\S]*\$120\.00/);
      assert.match(narrowed, /Gross profit\s+\$107\.50/);
      assert.match(narrowed, /Gross margin[\s\S]*89\.58%/);
      await page.getByText('Complete for what is recorded').waitFor();
      await picture(page, 'desktop-10-report-one-shipment-final');
      clean(session);
    } finally { await context.close(); }

    const phone = await open('owner', PHONE, `${POS}/finance`);
    try {
      await phone.page.getByTestId('profit-summary').waitFor();
      await picture(phone.page, 'phone-4-report');
      await tab(phone.page, 'Losses');
      await phone.page.getByText(/written off [A-Z][a-z]{2} \d{1,2}, \d{4}/).first().waitFor();
      await picture(phone.page, 'phone-5-losses');
      clean(phone);
    } finally { await phone.context.close(); }
  });

  it('returned work sold again, a recovered piece, a kept deposit and a duplicate fee removed (desktop and phone)', async () => {
    const work = async (title, amount) => {
      const sale = await sell([{ line_type: 'CUSTOM', title, unit_price: amount }]);
      return { sale, line: (await one('SELECT id FROM sale_lines WHERE sale_id = $1', [sale])).id };
    };
    // A mural with a cost comes back; the same work is sold to someone else.
    const first = await work(`Synthetic mural ${RUN}`, '200.00');
    await post(`/api/admin/finance/costs/lines/${first.line}`, { client_request_id: `pos11e2e-cost-${RUN}`, expected_version: 0, status: 'COMPLETE', amount: '60.00', currency: 'USD', reason: 'Synthetic: artist invoice' });
    const seen = async (sale) => (await call('GET', `/api/sales/${sale}`)).entry_count;
    await post(`/api/sales/${first.sale}/returns`, { client_request_id: `pos11e2e-ret-${RUN}`, reason: 'Synthetic: brought back', items: [{ line_id: first.line, quantity: 1 }], entries_seen: await seen(first.sale) });
    const second = await work(`Synthetic mural ${RUN}`, '180.00');

    // A card payment whose fee is entered twice: as an expense, then on the payment.
    const cardDraft = await post('/api/sales', { client_request_id: `pos11e2e-card-${RUN}`, channel: 'EXHIBITION', tax_location_id: placeId, lines: [{ line_type: 'CUSTOM', title: `Synthetic card sale ${RUN}`, unit_price: '100.00' }] });
    const cardHeld = await post(`/api/sales/${cardDraft.id}/hold`, {});
    const paid = await post(`/api/sales/${cardDraft.id}/payments`, { client_request_id: `pos11e2e-cardpay-${RUN}`, method: 'CHASE', chase_channel: 'TAP_TO_PAY', reference: `SYN-CARD-${RUN}`, amount: cardHeld.money.to_collect, entries_seen: 0 });
    const card = paid.payments.at(-1).id;
    await post(`/api/payments/${card}/verify`, {}, staffToken);
    await post('/api/admin/finance/expenses', { client_request_id: `pos11e2e-fee-${RUN}`, nature: 'OPERATING', category: 'PAYMENT_PROCESSING', currency: 'USD', amount: '3.33', expense_date: today, description: `Synthetic processor bill ${RUN}`, vendor: 'Synthetic Processor', reference: `SYN-CARD-${RUN}`, not_on_a_payment: true });
    await call('PUT', `/api/admin/payments/${card}/fees`, { fee_actual: '3.33' });

    // A deposit kept, its tax reviewed.
    const held = await post('/api/sales', { client_request_id: `pos11e2e-dep-${RUN}`, channel: 'EXHIBITION', tax_location_id: placeId, lines: [{ line_type: 'CUSTOM', title: `Synthetic never collected ${RUN}`, unit_price: '100.00' }] });
    await post(`/api/sales/${held.id}/hold`, {});
    const deposit = await post(`/api/sales/${held.id}/payments`, { client_request_id: `pos11e2e-deppay-${RUN}`, method: 'CASH', amount: '40.00', entries_seen: 0 });
    await post(`/api/payments/${deposit.payments.at(-1).id}/verify`, {}, staffToken);
    await post(`/api/sales/${held.id}/forfeit`, { client_request_id: `pos11e2e-forfeit-${RUN}`, amount: '40.00', reason: 'Synthetic: never collected', override_terms: true, customer_agreement: { agreed_on: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), channel: 'PHONE', amount: '40.00', words: 'Synthetic: you may keep this amount' }, confirm: true, entries_seen: await seen(held.id) });
    const kept = await one('SELECT id FROM deposit_forfeitures WHERE sale_id = $1', [held.id]);
    await post(`/api/admin/forfeitures/${kept.id}/tax-review`, { note: 'Synthetic: tax due on part of it', tax_adjustment: '2.80' });

    const session = await open('owner', DESKTOP, `${POS}/finance`);
    const { page, context } = session;
    try {
      // The same work again: the screen asks, and records no second cost.
      await tab(page, 'Costs');
      const row = page.getByTestId('missing-costs').getByRole('listitem').filter({ hasText: `Synthetic mural ${RUN}` });
      await row.getByRole('button', { name: 'Enter cost' }).click();
      await row.getByLabel('Total cost').fill('60.00');
      await row.getByLabel('What it is based on').fill('Synthetic: the returned mural sold again');
      await row.getByRole('button', { name: 'Record cost' }).click();
      await row.getByLabel('Reason it is different work').waitFor();
      await picture(page, 'desktop-12-returned-work-asked');
      await row.getByLabel('Returned work sold again?').selectOption(String(first.line));
      await row.getByText('Its cost stays on the first sale').waitFor();
      await picture(page, 'desktop-13-returned-work-chosen');
      await row.getByRole('button', { name: 'Record cost' }).click();
      await page.getByText(/^Recorded: Cost of/).waitFor();
      assert.equal((await one("SELECT sum(amount)::text AS t FROM finance_entries WHERE sale_line_id = $1 AND kind = 'COST_ADJUSTMENT'", [second.line])).t, '0.00');

      // The written-off piece is repaired.
      await tab(page, 'Losses');
      const piece = page.getByRole('listitem').filter({ hasText: `Piece #${made.units[2]} ·` });
      await piece.getByRole('button', { name: 'Reverse the write-off' }).click();
      await piece.getByLabel('Which is it?').selectOption('RECOVERED');
      await piece.getByLabel('Why reverse it?').fill('Synthetic: restored by the artist');
      await picture(page, 'desktop-14-write-off-recovered');
      await piece.getByRole('button', { name: 'Reverse', exact: true }).click();
      await piece.getByRole('button', { name: 'Write off' }).waitFor();

      // The fee counted twice is removed, and the kept deposit is in overall profit only.
      await tab(page, 'Profit');
      await page.getByText('looks like a processing fee already recorded').waitFor();
      await picture(page, 'desktop-15-duplicate-fee-and-overall-profit');
      await page.getByRole('button', { name: 'It is the same money: remove the duplicate' }).click();
      await page.getByRole('button', { name: 'Reverse expense' }).click();
      await page.getByText('looks like a processing fee already recorded').waitFor({ state: 'detached' });
      const report = await call('GET', `/api/admin/finance/report?from=${today.slice(0, 7)}-01&to=${today}`);
      const summary = await page.getByTestId('profit-summary').innerText();
      for (const figure of [report.operating.eligible_kept_deposits, report.operating.overall_profit, report.operating.processing_fees]) {
        assert.ok(summary.includes(usd(figure).replace('$-', '−$')), `the screen shows ${figure}`);
      }
      assert.equal(report.possible_double_counts.length, 0);
      await picture(page, 'desktop-16-report-duplicate-removed');
      clean(session);
    } finally { await context.close(); }

    const phone = await open('owner', PHONE, `${POS}/finance`);
    try {
      await phone.page.getByTestId('profit-summary').waitFor();
      await picture(phone.page, 'phone-6-report-overall-profit');
      clean(phone);
    } finally { await phone.context.close(); }
  });

  it('a seller has no profit link and is turned away from the screen', async () => {
    const session = await open('staff', DESKTOP, `${POS}/finance`);
    const { page, context } = session;
    try {
      await page.waitForURL((url) => url.pathname === POS);
      assert.equal(await page.getByRole('link', { name: 'Profit' }).count(), 0);
      assert.equal(await page.getByText('Profit and costs').count(), 0);
      await picture(page, 'desktop-11-seller-turned-away');
    } finally { await context.close(); }
  });
});
