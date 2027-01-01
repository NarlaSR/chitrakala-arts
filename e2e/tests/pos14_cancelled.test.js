'use strict';
// ARCH-POS-14 (POS-9, owner decision 2026-12-22): a cancelled shipment on the real screens. No ordinary new cost, the
// owner's late cost with its date, reason and reference, money got back, and the figure shown by itself in profit.
// Every price, person and reference here is invented. Disposable environment only: these records cannot be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');
// A date as the screens write it (Dec 30, 2026).
const inWords = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

const ADMIN = '/ckk-secure-admin';
const RUN = `${process.pid}-${Date.now()}`;
const REFERENCE = `POS14-CX-${RUN}`;
const DESKTOP = 1440;
const PHONE = 390;

describe('ARCH-POS-14 cancelled shipment costs', () => {
  let browser; let pool; let token; let shipment; let unit; let today;

  const call = async (method, url, body) => {
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${method} ${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ');

  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS14', name);
    await page.setViewportSize(view);
  };
  const clean = (made) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !/favicon|net::ERR_FAILED/i.test(e)), []);
  };
  async function open(width, route) {
    const made = await newPage(browser, { width, height: 844, admin: true });
    await goto(made.page, route);
    return made;
  }
  // Section 4 of the invoicing card: shipping and import expenses.
  async function expensesSection(page) {
    const section = page.locator('[data-testid="shipment-invoicing"] .sinv-section').nth(3);
    const head = section.locator('.sinv-section-head');
    await head.waitFor();
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    await section.getByTestId('sinv-cancelled-costs').waitFor();
    return section;
  }
  const field = (page, scope, label) => scope.locator('label.sinv-field', { has: page.locator('.sinv-label', { hasText: label }) }).locator('input, select').first();

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token } = await adminLogin());
    today = (await rows("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today"))[0].today;
    const art = `e2e-pos14cx-${RUN}`;
    await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 4000, 50, $3, 'IN_STOCK', false)",
      [art, `POS14 synthetic cancelled work ${RUN}`, `P14CX-${RUN}`]);
    shipment = (await call('POST', '/api/admin/shipments', { reference_number: REFERENCE, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' })).id;
    await call('POST', `/api/admin/shipments/${shipment}/items`, { artwork_id: art, quantity: 1 });
    await call('POST', `/api/admin/shipments/${shipment}/expenses`, { category: 'SUPPLIER_PURCHASE', amount: '8300.00', currency: 'INR', inr_per_usd: '83', reference: `SUP-${RUN}` });
    await call('POST', `/api/admin/shipments/${shipment}/expenses`, { category: 'FREIGHT', treatment: 'SEPARATE', amount: '40.00', currency: 'USD', reference: `FR-${RUN}` });
    await call('PATCH', `/api/admin/shipments/${shipment}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    unit = (await rows('SELECT id FROM physical_inventory WHERE shipment_id = $1', [shipment]))[0].id;
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) await pool.end();
  });

  it('no ordinary new cost is offered; a late cost and money got back are recorded with what proves them (desktop)', async () => {
    const made = await open(DESKTOP, `${ADMIN}/shipments/${shipment}`);
    const { page, context } = made;
    try {
      const section = await expensesSection(page);
      assert.match(await textOf(section.getByTestId('sinv-cancelled-costs')), new RegExp(`cancelled on ${inWords(today)}`));
      assert.equal(await section.getByTestId('sinv-expense-form').count(), 0, 'no form for an ordinary new cost');
      assert.equal(await section.getByText('Counted as a loss').count(), 2);
      await picture(page, 'desktop-30-cancelled-shipment-expenses');

      await section.getByRole('button', { name: 'Record a late expense' }).click();
      const form = section.getByTestId('sinv-expense-form');
      await field(page, form, 'Amount').fill('25');
      await field(page, form, 'Currency paid').selectOption('USD');
      await field(page, form, "Is it already inside the supplier's price?").selectOption('SEPARATE');
      const record = form.getByRole('button', { name: 'Record late expense' });
      assert.equal(await record.isDisabled(), true, 'not without the date, the reason and the reference');
      await field(page, form, 'Date the cost was incurred').fill(today);
      await field(page, form, 'Why it is recorded after the cancellation').fill('Synthetic: the carrier billed the booking later');
      assert.equal(await record.isDisabled(), true, 'still no reference');
      await field(page, form, 'Expense invoice or payment reference').fill(`LATE-${RUN}`);
      await picture(page, 'desktop-31-late-cost-form');
      await record.click();
      await section.getByTestId('sinv-recorded-late').waitFor();
      assert.match(await textOf(section.getByTestId('sinv-recorded-late')), new RegExp(`incurred ${inWords(today)}\\. Synthetic: the carrier billed`));
      const audit = await rows("SELECT details FROM shipment_invoicing_audit WHERE shipment_id = $1 AND action = 'EXPENSE_ADDED_AFTER_CANCELLATION'", [shipment]);
      assert.equal(audit.length, 1);
      assert.equal(audit[0].details.incurred_on, today);

      const freight = section.locator('tr', { hasText: `FR-${RUN}` });
      await freight.getByRole('button', { name: 'Record recovery' }).click();
      const back = section.getByTestId('sinv-recovery-form');
      await field(page, back, 'Amount recovered').fill('30');
      assert.equal(await back.getByText('Exchange rate').count(), 0, 'a dollar recovery of a dollar cost asks for no rate');
      await field(page, back, 'Recovery reference').fill(`CLAIM-${RUN}`);
      await back.getByRole('button', { name: 'Record USD 30.00 recovery' }).click();
      await section.getByTestId('sinv-recovery').waitFor();
      assert.match(await textOf(section.getByTestId('sinv-recovery')), /Recovered USD 30\.00 on/);
      assert.match(await textOf(freight), /Partly recovered.*Amount recovered USD 30\.00 · Unrecovered amount USD 10\.00/);
      await picture(page, 'desktop-32-late-cost-and-money-got-back');

      // An entry made by mistake is cancelled with a reason, and recorded again.
      await section.getByRole('button', { name: /^Reverse recovery of USD 30\.00/ }).click();
      await section.getByLabel(/Reason \(required\)/).fill('Synthetic: entered before it arrived');
      await section.getByRole('button', { name: 'Reverse recovery', exact: true }).last().click();
      await section.getByTestId('sinv-recovery').waitFor({ state: 'detached' });
      await section.getByText('Recovery of USD 30.00 reversed. The original cost remains recorded.').waitFor();
      assert.equal(await freight.count(), 1, 'the original cost is still listed');
      await freight.getByRole('button', { name: 'Record recovery' }).click();
      await field(page, back, 'Amount recovered').fill('30');
      await field(page, back, 'Recovery reference').fill(`CLAIM2-${RUN}`);
      await back.getByRole('button', { name: 'Record USD 30.00 recovery' }).click();
      await section.getByTestId('sinv-recovery').waitFor();

      // A correction that would start counting a cost asks what a late cost asks, before it can be saved.
      await call('POST', `/api/admin/shipments/${shipment}/expenses`, { category: 'BROKERAGE', treatment: 'INCLUDED_IN_SUPPLIER_PRICE', amount: '7.00', currency: 'USD', reference: `INC-${RUN}`,
        after_cancellation: { incurred_on: today, reason: 'Synthetic: inside the price the supplier charged' } });
      await goto(page, `${ADMIN}/shipments/${shipment}`);
      const again = await expensesSection(page);
      await again.locator('tr', { hasText: `INC-${RUN}` }).getByRole('button', { name: 'Edit' }).click();
      const editing = again.getByTestId('sinv-expense-form');
      const treatment = field(page, editing, "Is it already inside the supplier's price?");
      assert.equal(await editing.getByTestId('sinv-late-cost').count(), 0);
      await treatment.selectOption('SEPARATE');
      await editing.getByTestId('sinv-late-cost').waitFor();
      assert.equal(await editing.getByRole('button', { name: 'Save changes' }).isDisabled(), true);
      await picture(page, 'desktop-35-correction-that-starts-counting');
      await treatment.selectOption('INCLUDED_IN_SUPPLIER_PRICE');
      await editing.getByTestId('sinv-late-cost').waitFor({ state: 'detached' });
      clean(made);
    } finally { await context.close(); }
  });

  it('the same screen on a phone', async () => {
    const made = await open(PHONE, `${ADMIN}/shipments/${shipment}`);
    try {
      const section = await expensesSection(made.page);
      await section.getByTestId('sinv-recovery').waitFor();
      await picture(made.page, 'phone-30-cancelled-shipment-expenses');
      clean(made);
    } finally { await made.context.close(); }
  });

  it('profit shows what was not got back, by itself and by shipment; Books shows it; the piece is not written off too (desktop and phone)', async () => {
    const report = await call('GET', `/api/admin/finance/report?from=${today.slice(0, 7)}-01&to=${today}`);
    const mine = report.operating.cancelled_shipments.shipments.find((s) => s.shipment_id === shipment);
    assert.deepEqual([mine.paid, mine.recovered, mine.not_recovered], ['165.00', '30.00', '135.00']);
    for (const width of [DESKTOP, PHONE]) {
      const made = await open(width, `${ADMIN}/pos/finance`);
      const { page, context } = made;
      try {
        await page.getByRole('tab', { name: 'Profit' }).click();
        const card = page.getByTestId('cancelled-costs');
        await card.waitFor();
        assert.match(await textOf(card.locator('li', { hasText: REFERENCE })), /amount paid \$165\.00, amount recovered \$30\.00, net loss \$135\.00/);
        assert.equal(await card.getByRole('link', { name: `Shipment ${REFERENCE}` }).getAttribute('class'), 'pos-link');
        assert.match(await textOf(page.getByTestId('profit-summary')), /Net loss on cancelled shipments\s*In this period: paid \$[\d,.]+, recovered \$[\d,.]+/);
        await picture(page, `${width === PHONE ? 'phone' : 'desktop'}-33-profit-with-cancelled-shipment-costs`);
        if (width === DESKTOP) {
          await page.getByRole('tab', { name: 'Books' }).click();
          await page.getByText('Net loss on cancelled shipments').waitFor();
          assert.match(await textOf(page.getByTestId('books-profit')), /Net loss on cancelled shipments/);
          await picture(page, 'desktop-34-books-cancelled-shipment-costs');
          await page.getByRole('tab', { name: 'Losses' }).click();
          const piece = page.locator('li', { hasText: `Piece #${unit} ` });
          await piece.getByText('It is not written off as well.').waitFor();
          assert.equal(await piece.getByRole('button', { name: /Write off/ }).count(), 0);
        }
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('the dates of a cancellation say when a cost was unconfirmed, an exchange gain was left out, and entries came later (desktop and phone)', async () => {
    const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
    const reference = `POS14-LATER-${RUN}`;
    const other = (await call('POST', '/api/admin/shipments', { reference_number: reference, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' })).id;
    const freight = await call('POST', `/api/admin/shipments/${other}/expenses`, { category: 'FREIGHT', treatment: 'UNCONFIRMED', amount: '8000.00', currency: 'INR', inr_per_usd: '80', reference: `FX-${RUN}` });
    await call('PATCH', `/api/admin/shipments/${other}`, { status: 'CANCELLED', cancellation_reason: 'Synthetic: the supplier could not ship' });
    // Cancelled forty days ago, so that what is recorded now comes after those dates.
    await pool.query('UPDATE shipments SET notes = $2 WHERE id = $1', [other, `Cancelled by owner at ${day(-40)}T16:00:00.000Z: Synthetic`]);
    await call('POST', `/api/admin/expenses/${freight.id}/recoveries`, { client_request_id: `pos14e2e-back-${RUN}`, amount: '4000.00', currency: 'INR', inr_per_usd: '75', received_on: day(-38), reference: `FXB-${RUN}` });
    for (const width of [DESKTOP, PHONE]) {
      const made = await open(width, `${ADMIN}/pos/finance`);
      const { page, context } = made;
      try {
        await page.getByRole('tab', { name: 'Profit' }).click();
        await page.getByLabel('From', { exact: true }).fill(day(-45));
        await page.getByLabel('To', { exact: true }).fill(day(-35));
        await page.getByRole('button', { name: 'Show', exact: true }).click();
        const card = page.getByTestId('cancelled-costs');
        const line = card.locator('li', { hasText: reference });
        await line.waitFor();
        assert.match(await textOf(line), /amount paid \$100\.00, amount recovered \$50\.00, net loss \$50\.00\. .*Provisional: 1 cost is not confirmed.*foreign exchange gain of \$3\.33 is excluded from profit/);
        await page.getByText('Cancelled-shipment costs revised after the period.').waitFor();
        await picture(page, `${width === PHONE ? 'phone' : 'desktop'}-36-cancelled-costs-changed-afterwards`);
        clean(made);
      } finally { await context.close(); }
    }
  });
});
