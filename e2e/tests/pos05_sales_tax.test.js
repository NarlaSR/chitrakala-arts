'use strict';
// ARCH-POS-01 (POS-5) on the screens: the owner sets up a location and its rates. Every rate here is invented.
// Disposable environment only: tax records can never be deleted, so the location it creates stays in that database.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');
// A date as the screens write it (Dec 30, 2026).
const inWords = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

const SCREEN = '/ckk-secure-admin/sales-tax';
const NAME = `POS5 synthetic venue ${process.pid}-${Date.now()}`;
const REPRICED = `POS4 synthetic venue ${process.pid}-${Date.now()}`;

describe('POS-5 screens', () => {
  let browser; let pool;
  before(async () => { requireDisposable(); pool = connect(); browser = await launch(); });
  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE name IN ($1, $2)', [NAME, REPRICED]);
      await pool.end();
    }
  });

  const section = (page) => page.locator('section.tax-location', { hasText: NAME });
  const stored = async () => (await pool.query(
    `SELECT r.state_rate, r.local_rate, r.effective_from::text f, r.effective_to::text t FROM tax_rates r
       JOIN tax_locations l ON l.id = r.tax_location_id WHERE l.name = $1 ORDER BY r.effective_from`, [NAME])).rows;

  it('the owner reaches the screen from the dashboard and adds a location and two rates', async () => {
    const { page, context, consoleErrors, blockedRequests } = await newPage(browser, { width: 1280, admin: true });
    try {
      await goto(page, '/ckk-secure-admin/dashboard');
      await page.getByRole('button', { name: 'Sales Tax' }).click();
      await page.waitForURL(`**${SCREEN}`);
      await page.getByRole('button', { name: 'Add location' }).click();
      await page.fill('#tax-name', NAME);
      await page.fill('#tax-state', 'wy');
      await page.selectOption('#tax-delivery', 'no');
      await page.fill('#tax-delivery-note', 'Invented: rule checked for the test');
      await page.getByRole('button', { name: 'Add location' }).click();
      await section(page).getByText('No rate is in force today').waitFor();

      for (const [state, local, from] of [['5.125', '1.375', '2020-01-01'], ['6', '2', '2035-01-01']]) {
        await section(page).getByRole('button', { name: 'Add rate' }).click();
        await page.fill('#tax-state-rate', state);
        await page.fill('#tax-local-rate', local);
        await page.fill('#tax-from', from);
        await page.fill('#tax-source', 'invented for testing');
        await section(page).locator('form').getByRole('button', { name: 'Add rate' }).click();
        await section(page).getByRole('cell', { name: inWords(from), exact: true }).waitFor();
      }
      assert.match(await section(page).innerText(), /WY · delivery charges not taxable \(exception\)/);
      assert.match(await section(page).innerText(), /Today: 5\.125% state \+ 1\.375% local = 6\.5%/);
      assert.deepEqual(await stored(), [
        { state_rate: '0.051250', local_rate: '0.013750', f: '2020-01-01', t: '2034-12-31' },
        { state_rate: '0.060000', local_rate: '0.020000', f: '2035-01-01', t: null },
      ]);
      await shot(page, 'POS5', 'sales-tax-desktop');

      // A second rate over the same days is refused on the screen, with the reason.
      await section(page).getByRole('button', { name: 'Add rate' }).click();
      await page.fill('#tax-state-rate', '1');
      await page.fill('#tax-local-rate', '0');
      await page.fill('#tax-from', '2021-01-01');
      await page.fill('#tax-to', '2021-12-31');
      await page.fill('#tax-source', 'invented for testing');
      await section(page).locator('form').getByRole('button', { name: 'Add rate' }).click();
      await section(page).getByRole('alert').waitFor();
      assert.match(await section(page).getByRole('alert').innerText(), /Two rates cannot cover the same day/);
      assert.equal((await stored()).length, 2);
      await shot(page, 'POS5', 'sales-tax-overlap-refused');
      assert.deepEqual(blockedRequests, []);
      assert.deepEqual(consoleErrors.filter((e) => !/409/.test(e) && !/favicon/i.test(e)), []);
    } finally { await context.close(); }
  });

  it('a past sale with no location is listed for tax reconciliation', async () => {
    const { token } = await adminLogin();
    const made = await fetch(`${BACK}/api/sales/historical`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_request_id: `e2e-pos5-${Date.now()}`, sale_date: '2025-11-02', already_reported: false, state_tax: '0', local_tax: '0',
        lines: [{ line_type: 'CUSTOM', title: 'Synthetic old stall sale', unit_price: '30.00' }], payments: [{ method: 'CASH', amount: '30.00' }],
      }),
    });
    assert.equal(made.status, 201);
    const { id } = await made.json();
    const { page, context } = await newPage(browser, { width: 1280, admin: true });
    try {
      await goto(page, SCREEN);
      const row = page.locator('section.tax-review tr', { has: page.getByRole('cell', { name: `#${id}`, exact: true }) });
      assert.match(await row.innerText(), /Nov 2, 2025.*No sales location recorded/s);
      await shot(page, 'POS5', 'sales-tax-reconciliation');
    } finally { await context.close(); }
  });

  it('a sale completed after the current rate was applied is listed with that reason', async () => {
    const { token } = await adminLogin();
    const post = async (url, body) => {
      const r = await fetch(`${BACK}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const json = await r.json();
      assert.ok(r.status === 200 || r.status === 201, `${url} ${r.status} ${JSON.stringify(json)}`);
      return json;
    };
    const { today, yesterday } = (await pool.query(
      "SELECT d::text AS today, (d - 1)::text AS yesterday FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x")).rows[0];
    const rate = (state, local, from) => ({ state_rate_percent: state, local_rate_percent: local, effective_from: from, source_note: 'invented for testing' });
    const place = await post('/api/admin/tax/locations', { name: REPRICED, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Invented: rule checked for the test' });
    const rated = await post(`/api/admin/tax/locations/${place.id}/rates`, rate('5', '2', '2020-01-01'));
    const sale = await post('/api/sales', {
      client_request_id: `e2e-pos4-${Date.now()}`, channel: 'EXHIBITION', tax_location_id: place.id,
      lines: [{ line_type: 'CUSTOM', title: 'Synthetic repriced work', unit_price: '100.00' }],
    });
    // Set aside yesterday: the server clock cannot be moved, so the held state is written as the sales code writes it.
    await pool.query(
      `UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                          tax_rate_id = r.id, tax_date = $3, version = s.version + 1
         FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [sale.id, rated.rates[0].id, yesterday]);
    await post(`/api/admin/tax/locations/${place.id}/rates`, rate('6', '3', today));
    await post(`/api/sales/${sale.id}/reprice`, { reason: 'synthetic: new rate' });
    const taken = await post(`/api/sales/${sale.id}/payments`, { client_request_id: `e2e-pos4-pay-${Date.now()}`, method: 'CASH', amount: '109.00', entries_seen: 0 });
    await post(`/api/payments/${taken.payments[0].id}/verify`, {});
    await post(`/api/sales/${sale.id}/complete`, {});

    for (const [width, height, name] of [[1280, 900, 'repriced-desktop'], [390, 844, 'repriced-phone']]) {
      const { page, context, consoleErrors } = await newPage(browser, { width, height, admin: true });
      try {
        await goto(page, SCREEN);
        const row = page.locator('section.tax-review tr', { has: page.getByRole('cell', { name: `#${sale.id}`, exact: true }) });
        assert.match(await row.innerText(), /Current rate applied after the rate changed/);
        assert.doesNotMatch(await page.locator('section.tax-review').innerText(), /RATE_CHANGE|undefined/);
        const why = await row.locator('td').last().boundingBox();
        assert.ok(why.x >= 0 && why.x + why.width <= width, `the reason is off screen at ${width}px: ${JSON.stringify(why)}`);
        const health = await layoutHealth(page);
        assert.equal(health.horizontalOverflow, false, JSON.stringify(health));
        assert.deepEqual(health.overflowingElements, []);
        assert.deepEqual(consoleErrors.filter((e) => !/favicon/i.test(e)), []);
        await shot(page, 'POS4', name);
      } finally { await context.close(); }
    }
  });

  it('the screen fits a phone', async () => {
    const { page, context } = await newPage(browser, { width: 390, height: 844, admin: true });
    try {
      await goto(page, SCREEN);
      await section(page).getByRole('button', { name: 'Edit location' }).click();
      const health = await layoutHealth(page);
      assert.equal(health.horizontalOverflow, false, JSON.stringify(health));
      assert.deepEqual(health.overflowingElements, []);
      await shot(page, 'POS5', 'sales-tax-phone');
    } finally { await context.close(); }
  });

  it('a visitor who is not signed in is sent to the sign-in page', async () => {
    const { page, context } = await newPage(browser, { width: 1280 });
    try {
      await goto(page, SCREEN);
      await page.waitForSelector('#username');
      assert.match(page.url(), /\/ckk-secure-admin\/?$/);
    } finally { await context.close(); }
  });
});
