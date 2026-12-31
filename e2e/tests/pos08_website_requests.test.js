'use strict';
// ARCH-POS-01 (POS-8) on the screens: a confirmed website request becomes a sale, on a desktop and on a phone. Every
// name, price and rate is invented. Disposable environment only: sales records can never be deleted.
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
const ORDERS = '/ckk-secure-admin/order-requests';
const RUN = `${process.pid}-${Date.now()}`;
const PLACE = `POS8 synthetic fair ${RUN}`;
const EXCEPTION_PLACE = `POS8 synthetic exception hall ${RUN}`;
const STAFF = { id: `e2e-pos8-${RUN}`, username: `e2e-pos8-seller-${RUN}` };
const PHONE = 390;
const DESKTOP = 1280;
const work = (code, name, price, status = 'IN_STOCK') => ({ id: `e2e-pos8-${code}-${RUN}`, title: `POS8 synthetic ${name}`, sku: `POS8-${code}-${RUN}`, price, status });
const PEACOCK = work('PEA', 'Peacock', '120.00');
const LOTUS = work('LOT', 'Lotus', '80.00');
const DANCE = work('DAN', 'Harvest dance', '300.00', 'MADE_TO_ORDER');
const RIVER = work('RIV', 'River', '60.00');
const HERON = work('HER', 'Heron', '70.00');
const KITE = work('KIT', 'Kite', '50.00');
const OWL = work('OWL', 'Owl', '90.00');
const SWAN = work('SWA', 'Swan', '40.00');
const GULL = work('GUL', 'Gull', '65.00');
const EGRET = work('EGR', 'Egret', '45.00');

describe('POS-8 screens', () => {
  let browser; let pool; let ownerToken; let staffToken; let placeId; let hallId;

  const post = async (url, body, method = 'POST', token = ownerToken) => {
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const unitsOf = async (w) => (await pool.query('SELECT id, status FROM physical_inventory WHERE artwork_id = $1 ORDER BY id', [w.id])).rows;
  const saleFor = (requestId) => one("SELECT * FROM sales WHERE order_request_id = $1 AND status <> 'CANCELLED'", [requestId]);
  const orderStatus = async (id) => (await one('SELECT status FROM order_requests WHERE id = $1', [id])).status;

  async function request(customer, lines, message = null, country = 'US') {
    const { id } = await one("INSERT INTO order_requests (customer_name, customer_email, customer_phone, customer_message, status, quote_currency, quote_total) VALUES ($1, 'buyer@example.invalid', '555-0100', $2, 'CONFIRMED', $3, $4) RETURNING id",
      [customer, message, lines.every((l) => l.quoted) ? 'USD' : null, lines.every((l) => l.quoted) ? lines.reduce((t, l) => t + Number(l.quoted) * (l.quantity || 1), 0) : null]);
    const items = [];
    for (const l of lines) {
      const item = await one(
        `INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title, snapshot_sku, snapshot_price_usd, snapshot_availability,
                                          quoted_currency, quoted_unit_price, quoted_line_total, inquiry_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'ORDER') RETURNING id`,
        [id, l.work.id, l.quantity || 1, l.work.title, l.work.sku, l.work.price, l.work.status,
          l.quoted ? 'USD' : l.currency || null, l.quoted || l.other || null, l.quoted || l.other ? Number(l.quoted || l.other) * (l.quantity || 1) : null]);
      // Where the visitor connected from, as the website records it.
      await pool.query('UPDATE order_request_items SET quote_country_code = $2 WHERE id = $1', [item.id, country]);
      items.push(item.id);
    }
    return { id, items };
  }

  async function open(who, width, route) {
    const made = await newPage(browser, { width, height: 844, admin: who === 'owner' });
    if (who === 'staff') {
      await made.context.addInitScript(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); },
        [staffToken, JSON.stringify({ id: STAFF.id, username: STAFF.username, role: 'staff' })]);
    }
    await goto(made.page, route);
    return made;
  }
  const picture = async (page, name, { wide = false } = {}) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    // The order table of the older admin screen scrolls inside its own box; the sales screens never scroll sideways.
    if (!wide) assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.brokenImages, [], name);
    await shot(page, 'POS8', name);
  };
  const clean = (made) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !/favicon|409|403|net::ERR_FAILED/i.test(e)), []);
  };
  const choosePlace = (page) => page.getByLabel('Sales location').selectOption({ label: PLACE });
  const reserve = 'Reserve pieces and take payment';

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    for (const [w, pieces] of [[PEACOCK, 1], [LOTUS, 1], [DANCE, 0], [RIVER, 2], [HERON, 1], [KITE, 1], [OWL, 1], [SWAN, 1], [GULL, 1], [EGRET, 1]]) {
      await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 5000, $3, $4, $5, false)",
        [w.id, w.title, w.price, w.sku, w.status]);
      for (let i = 0; i < pieces; i += 1) await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE')", [w.id]);
    }
    // Our policy: delivery is taxed with the artwork, so a location says nothing and is taxed. 5% + 2% = 7% (invented).
    const place = await post('/api/admin/tax/locations', { name: PLACE, kind: 'VENUE', state: 'WY', county_code: '999' });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
    // An exception the owner has verified for one place (invented), with the note that proves it.
    const hall = await post('/api/admin/tax/locations', { name: EXCEPTION_PLACE, kind: 'VENUE', state: 'WY', county_code: '998', delivery_taxable: false, delivery_exception_note: 'Invented for testing: delivery is outside the tax here' });
    await post(`/api/admin/tax/locations/${hall.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' });
    hallId = hall.id;
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = ANY($1)', [[placeId, hallId]]);
      await pool.query('UPDATE users SET active = false WHERE id = $1', [STAFF.id]).catch(() => {});
      await pool.end();
    }
  });

  it('the owner turns sales recording on: it needs a note and a confirmation, and is then permanent (desktop)', async () => {
    const made = await open('owner', DESKTOP, `${POS}/owner`);
    const { page, context } = made;
    try {
      await page.getByRole('heading', { name: 'Point of Sale is not active yet' }).waitFor();
      const turnOn = page.getByRole('button', { name: 'Activate Point of Sale' });
      assert.equal(await turnOn.isDisabled(), true, 'nothing happens without a note and a confirmation');
      await picture(page, 'desktop-0a-activation-off');
      await page.getByLabel('What you checked before turning it on').fill('Invented: rates and payment methods checked for the test');
      assert.equal(await turnOn.isDisabled(), true, 'the confirmation is still needed');
      await page.getByLabel('I understand this cannot be switched off').check();
      await turnOn.click();
      await page.getByRole('heading', { name: 'Point of Sale is active' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Activate Point of Sale' }).count(), 0, 'no way back');
      await picture(page, 'desktop-0b-activation-on');
      assert.equal((await one('SELECT count(*)::int AS n FROM pos_activation')).n, 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('the owner records a request with a reserved piece from Order Requests, takes a deposit and the balance (desktop)', async () => {
    const r = await request('Synthetic Asha', [{ work: PEACOCK, quoted: '110.00' }, { work: DANCE, quoted: '300.00' }], 'Please keep the Peacock for me.');
    const [peacock] = await unitsOf(PEACOCK);
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[0], physical_inventory_id: peacock.id });
    const made = await open('owner', DESKTOP, ORDERS);
    const { page, context } = made;
    try {
      const row = page.locator('tr', { hasText: 'Synthetic Asha' }).first();
      await row.getByRole('button', { name: 'View' }).click();
      await page.getByRole('heading', { name: 'Sale and payment' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Fulfill Order' }).count(), 0, 'no fulfilment without a sale');
      await page.getByRole('columnheader', { name: 'Price shown to customer' }).waitFor();
      assert.equal((await row.getByTestId('list-price-shown').innerText()).trim(), '$410.00');
      assert.equal(await page.locator('.or-quote-meta').filter({ hasText: /^\s*[—·]|[—·]\s*$|undefined/ }).count(), 0, 'no empty separators on the quote lines');
      await picture(page, 'desktop-1-order-request', { wide: true });
      await page.getByRole('link', { name: 'Record the sale' }).click();

      await page.getByRole('button', { name: reserve }).waitFor();
      assert.equal(await page.getByLabel(`Piece #${peacock.id} (reserved for this request)`).isChecked(), true);
      assert.equal(await page.getByLabel('Made to order').inputValue(), '1');
      await page.getByText('Catalogue price now $120.00. The quoted price is charged.').waitFor();
      await choosePlace(page);
      assert.match(await page.locator('.pos-total').innerText(), /\$410\.00/);
      await picture(page, 'desktop-2-record-the-sale');
      await page.getByRole('button', { name: reserve }).click();

      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      await page.getByText(`Website request #${r.id}`).first().waitFor();
      assert.match(await page.locator('.pos-totals').innerText(), /Total to pay\s+\$438\.70/);
      await page.getByText('For a deposit, change the amount').waitFor();
      assert.equal((await unitsOf(PEACOCK))[0].status, 'RESERVED');
      await page.getByLabel(/Amount \(to collect/).fill('100');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('Partial payment', { exact: true }).waitFor();
      await picture(page, 'desktop-3-deposit-taken');

      // Order Requests while the sale is open: nothing there can pull the request apart from its sale.
      const sale = await saleFor(r.id);
      await goto(page, ORDERS);
      await page.locator('tr', { hasText: 'Synthetic Asha' }).first().getByRole('button', { name: 'View' }).click();
      await page.getByRole('link', { name: `Open sale #${sale.id}` }).waitFor();
      for (const name of ['Save Status', 'Release Reservation', 'Reserve a unit (optional)', 'Fulfill Order']) {
        assert.equal(await page.getByRole('button', { name }).count(), 0, name);
      }
      await picture(page, 'desktop-3b-request-on-a-sale', { wide: true });
      await page.getByRole('link', { name: `Open sale #${sale.id}` }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();

      await page.getByRole('button', { name: 'Record cash payment' }).click();
      const finish = page.getByRole('button', { name: 'Complete sale' });
      const handOver = page.getByLabel('The made-to-order artwork is finished and the customer has it');
      await handOver.waitFor();
      assert.equal(await finish.isDisabled(), true, 'made-to-order work is not completed without the hand-over confirmed');
      await picture(page, 'desktop-3c-confirm-the-handover');
      await handOver.check();
      await finish.and(page.locator(':enabled')).click();
      await page.getByText('Sale completed.').waitFor();
      await page.getByRole('region', { name: 'Receipts' }).waitFor();
      await picture(page, 'desktop-4-completed');
      assert.equal(await orderStatus(r.id), 'FULFILLED');
      assert.equal((await unitsOf(PEACOCK))[0].status, 'SOLD');

      await goto(page, ORDERS);
      await page.locator('tr', { hasText: 'Synthetic Asha' }).first().getByRole('button', { name: 'View' }).click();
      await page.getByText('The request was fulfilled by this sale.').waitFor();
      await picture(page, 'desktop-5-request-fulfilled', { wide: true });
      // From the sale back to the request, in one click.
      await page.getByRole('link', { name: `Open sale #${sale.id}` }).click();
      await page.getByRole('link', { name: `Website request #${r.id}` }).click();
      await page.getByRole('heading', { name: 'Sale and payment' }).waitFor();
      assert.match(await page.locator('.or-fulfill-section').first().innerText(), new RegExp(`Open sale #${sale.id}`));
      clean(made);
    } finally { await context.close(); }
  });

  it('a seller records a request with more pieces than stock, takes a deposit and cancels it (phone)', async () => {
    const r = await request('Synthetic Bharat', [{ work: LOTUS, quoted: '80.00', quantity: 2 }]);
    const [lotus] = await unitsOf(LOTUS);
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[0], physical_inventory_id: lotus.id });
    const made = await open('staff', PHONE, `${POS}/requests`);
    const { page, context } = made;
    try {
      await page.locator('a.pos-card', { hasText: 'Synthetic Bharat' }).waitFor();
      await picture(page, 'phone-1-requests');
      await page.locator('a.pos-card', { hasText: 'Synthetic Bharat' }).click();
      await page.getByRole('button', { name: reserve }).waitFor();
      assert.equal(await page.getByRole('button', { name: reserve }).isDisabled(), true, 'one of the two is not accounted for');
      await page.getByText('Only 1 of 2 POS8 synthetic Lotus can be given now. Tick “Leave 1 out” to sell without the rest.').waitFor();
      await picture(page, 'phone-2-short-of-stock');
      await page.getByLabel('Leave 1 out of this sale').check();
      await page.getByLabel('Why 1 is left out').waitFor();
      assert.equal(await page.getByRole('button', { name: reserve }).isDisabled(), true, 'a reason is needed for what is left out');
      await page.getByLabel('Why 1 is left out').fill('Invented: customer agreed to take one');
      await choosePlace(page);
      await picture(page, 'phone-3-ready');
      await page.getByRole('button', { name: reserve }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      assert.match(await page.locator('.pos-totals').innerText(), /Total to pay\s+\$85\.60/);
      await page.getByLabel(/Amount \(to collect/).fill('20');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('Partial payment', { exact: true }).waitFor();
      await picture(page, 'phone-4-deposit');

      const sale = await saleFor(r.id);
      // The deposit was handed back to the customer: that is money returned, not an entry made by mistake.
      const owner = await open('owner', PHONE, `${POS}/sales/${sale.id}`);
      try {
        await owner.page.getByText('If money was given back to the customer, use Record refund.').waitFor();
        await owner.page.getByText('Void is only for an entry made by mistake: no money moved.').waitFor();
        await owner.page.getByRole('button', { name: /^Record refund: / }).click();
        // POS-9: a refund states why it is made; the date it was sent is today.
        await owner.page.getByLabel(/^Why is it being returned/).fill('synthetic: the customer changed their mind');
        await picture(owner.page, 'phone-4b-owner-returns-the-deposit');
        await owner.page.getByRole('button', { name: 'Record this refund' }).click();
        await owner.page.getByText(/Money returned · Cash/).first().waitFor();
        assert.equal((await one("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [sale.id])).n, 1);
        assert.equal((await one("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND status = 'VOID'", [sale.id])).n, 0, 'returned money is not a void');
        await picture(owner.page, 'phone-4c-money-returned');
      } finally { await owner.context.close(); }
      await goto(page, `${POS}/sales/${sale.id}`);
      await page.getByRole('button', { name: 'Cancel sale' }).click();
      await page.getByLabel('Reason').fill('synthetic: customer will buy later');
      await page.getByRole('button', { name: 'Cancel this sale' }).click();
      await page.getByText('had reserved stay reserved for it', { exact: false }).waitFor();
      await picture(page, 'phone-5-cancelled');
      assert.equal((await unitsOf(LOTUS))[0].status, 'RESERVED');
      assert.equal(await orderStatus(r.id), 'CONFIRMED');
      await page.getByRole('link', { name: 'Record the request again' }).click();
      await page.getByRole('button', { name: reserve }).waitFor();
      clean(made);
    } finally { await context.close(); }
  });

  it('a request without a dollar quote waits for the owner, who enters the price (phone)', async () => {
    const r = await request('Synthetic Chitra', [{ work: RIVER, other: '5000.00', currency: 'INR' }]);
    const seller = await open('staff', PHONE, `${POS}/requests/${r.id}`);
    try {
      await seller.page.getByText('Only the owner can record this request', { exact: false }).waitFor();
      assert.equal(await seller.page.getByRole('button', { name: reserve }).isDisabled(), true);
      assert.doesNotMatch(await seller.page.locator('.pos-total').innerText(), /\$/, 'no figure is shown while a piece has no price');
      await picture(seller.page, 'phone-6-seller-needs-owner');
      clean(seller);
    } finally { await seller.context.close(); }

    const owner = await open('owner', PHONE, `${POS}/requests/${r.id}`);
    const { page, context } = owner;
    try {
      await page.getByText('No US dollar quote (quoted', { exact: false }).waitFor();
      await choosePlace(page);
      await page.getByText('Enter the US dollar price for POS8 synthetic River.').waitFor();
      await page.getByLabel('US dollar price each').fill('65');
      await page.getByLabel('To be delivered').check();
      await page.getByLabel('Delivery charge ($)').fill('10');
      await page.getByLabel('State (2 letters)').fill('wy');
      await page.getByLabel('Postal code').fill('00000');
      assert.match(await page.locator('.pos-total').innerText(), /\$75\.00/);
      await page.getByText('Delivery is taxed with the artwork here.').waitFor();
      await picture(page, 'phone-7-owner-prices-and-delivery');
      await page.getByRole('button', { name: reserve }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      // $65.00 artwork + $10.00 delivery = $75.00 taxed at 7% = $5.25: total $80.25 (not $4.55 on the artwork alone).
      const totals = await page.locator('.pos-totals').innerText();
      assert.match(totals, /Total to pay\s+\$80\.25/);
      assert.match(totals, /\$5\.25/);
      await picture(page, 'phone-8-held-with-delivery');
      clean(owner);
    } finally { await context.close(); }
  });

  it('delivery at a place with a recorded exception is not taxed, and the screen says why (phone)', async () => {
    const r = await request('Synthetic Esha', [{ work: RIVER, quoted: '65.00' }]);
    const made = await open('staff', PHONE, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await page.getByLabel('Sales location').selectOption({ label: EXCEPTION_PLACE });
      await page.getByLabel('To be delivered').check();
      await page.getByLabel('Delivery charge ($)').fill('10');
      await page.getByLabel('State (2 letters)').fill('wy');
      await page.getByLabel('Postal code').fill('00000');
      await page.getByText('Delivery is not taxed at this location. The owner recorded: Invented for testing', { exact: false }).waitFor();
      await picture(page, 'phone-8b-delivery-exception');
      await page.getByRole('button', { name: reserve }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      // Tax on the $65.00 artwork alone: $4.55, total $79.55.
      assert.match(await page.locator('.pos-totals').innerText(), /Total to pay\s+\$79\.55/);
      await page.getByText('Delivery is not taxed at this location (a recorded exception)').waitFor();
      await picture(page, 'phone-8c-exception-on-the-sale');
      clean(made);
    } finally { await context.close(); }
  });

  it('the owner records a sale that already happened with its real dates: the unit is sold once (desktop)', async () => {
    const r = await request('Synthetic Farid', [{ work: KITE, quoted: '50.00' }]);
    const [kite] = await unitsOf(KITE);
    const made = await open('owner', DESKTOP, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await choosePlace(page);
      await page.getByLabel(`Piece #${kite.id} (in stock)`).check();
      await page.getByLabel('Already paid and delivered: record it as a past sale').check();
      await page.getByLabel('Date of the sale').fill('2026-02-14');
      await page.getByLabel('State tax collected ($)').fill('2.50');
      await page.getByLabel('Local tax collected ($)').fill('1.00');
      const first = page.getByRole('group', { name: 'Payment 1' });
      await first.getByLabel('Amount ($)').fill('20');
      await first.getByLabel('Date received').fill('2026-02-14');
      await page.getByRole('button', { name: 'Add a payment' }).click();
      const second = page.getByRole('group', { name: 'Payment 2' });
      await second.getByLabel('Method').selectOption('ZELLE');
      await second.getByLabel('Amount ($)').fill('33.50');
      await second.getByLabel('Date received').fill('2026-02-20');
      await second.getByLabel('Reference').fill('INVENTED-ZELLE-1');
      await page.getByText('payments entered $53.50').waitFor();
      await page.getByText('Sales tax is the tax actually collected, entered above ($3.50 so far), not today’s rate', { exact: false }).waitFor();
      assert.equal(await page.getByText('here today', { exact: false }).count(), 0, 'no current rate is shown for a past sale');
      await picture(page, 'desktop-6-past-sale-form');
      await page.getByRole('button', { name: 'Record the past sale' }).click();
      await page.getByText('Sale completed', { exact: false }).first().waitFor({ timeout: 15000 }).catch(() => {});
      const sale = await saleFor(r.id);
      const recorded = await one('SELECT channel, status, sale_date::text AS day, total::text AS total FROM sales WHERE id = $1', [sale.id]);
      assert.deepEqual([recorded.channel, recorded.status, recorded.day, recorded.total], ['HISTORICAL', 'COMPLETED', '2026-02-14', '53.50']);
      const days = await pool.query("SELECT (received_at AT TIME ZONE 'America/New_York')::date::text AS day FROM payments WHERE sale_id = $1 ORDER BY id", [sale.id]);
      assert.deepEqual(days.rows.map((d) => d.day), ['2026-02-14', '2026-02-20'], 'the real payment dates are kept');
      assert.equal((await unitsOf(KITE))[0].status, 'SOLD');
      assert.equal((await pool.query("SELECT 1 FROM inventory_movements WHERE physical_inventory_id = $1 AND movement_type = 'SOLD'", [kite.id])).rowCount, 1, 'one sale movement');
      assert.equal(await orderStatus(r.id), 'FULFILLED');
      await picture(page, 'desktop-7-past-sale-recorded');
      clean(made);
    } finally { await context.close(); }
  });

  it('a piece the customer does not take can be kept; the owner closes the request later and the record shows why (desktop)', async () => {
    const r = await request('Synthetic Gita', [{ work: OWL, quoted: '90.00' }, { work: SWAN, quoted: '40.00' }]);
    const [owl] = await unitsOf(OWL); const [swan] = await unitsOf(SWAN);
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[0], physical_inventory_id: owl.id });
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[1], physical_inventory_id: swan.id });
    const made = await open('owner', DESKTOP, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await choosePlace(page);
      await page.getByLabel(`Piece #${swan.id} (reserved for this request)`).uncheck();
      await page.getByLabel('Leave 1 out of this sale').check();
      assert.equal(await page.getByRole('button', { name: reserve }).isDisabled(), true, 'a reason and a decision about the reserved piece are needed');
      await page.getByLabel('Why 1 is left out').fill('Invented: the customer only wants the Owl for now');
      await page.getByLabel('Keep it reserved: the request stays open until the owner closes it').check();
      await picture(page, 'desktop-8-leave-out-and-keep');
      await page.getByRole('button', { name: reserve }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByRole('button', { name: 'Complete sale' }).and(page.locator(':enabled')).click();
      await page.getByText('Sale completed.').waitFor();
      await page.getByRole('region', { name: 'Website request outcome' }).waitFor();
      assert.deepEqual([(await unitsOf(OWL))[0].status, (await unitsOf(SWAN))[0].status, await orderStatus(r.id)], ['SOLD', 'RESERVED', 'CONFIRMED']);
      await picture(page, 'desktop-9-part-sold');

      await page.getByRole('button', { name: 'Let the kept piece go and close the request' }).click();
      await page.getByLabel('Why is it being let go?').fill('Invented: customer will not take the Swan');
      await page.getByRole('button', { name: 'Release it and close the request' }).click();
      await page.getByText('Closed by the owner', { exact: false }).waitFor();
      assert.deepEqual([(await unitsOf(SWAN))[0].status, await orderStatus(r.id)], ['AVAILABLE', 'FULFILLED']);
      await picture(page, 'desktop-10-request-closed');

      await goto(page, ORDERS);
      await page.locator('tr', { hasText: 'Synthetic Gita' }).first().getByRole('button', { name: 'View' }).click();
      await page.getByText('Not sold, with the customer’s agreement: 1 × POS8 synthetic Swan', { exact: false }).waitFor();
      await picture(page, 'desktop-11-request-shows-what-was-left-out', { wide: true });
      clean(made);
    } finally { await context.close(); }
  });

  it('the customer later buys the piece that was kept: one follow-on sale, the reservation carried over, nothing counted twice (desktop)', async () => {
    const r = await request('Synthetic Hana', [{ work: GULL, quoted: '65.00' }, { work: EGRET, quoted: '45.00' }]);
    const [gull] = await unitsOf(GULL); const [egret] = await unitsOf(EGRET);
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[0], physical_inventory_id: gull.id });
    await post(`/api/admin/order-requests/${r.id}/reserve`, { item_id: r.items[1], physical_inventory_id: egret.id });
    const made = await open('owner', DESKTOP, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await choosePlace(page);
      await page.getByLabel(`Piece #${egret.id} (reserved for this request)`).uncheck();
      await page.getByLabel('Leave 1 out of this sale').check();
      await page.getByLabel('Why 1 is left out').fill('Invented: the customer will take the Egret after the next payday');
      await page.getByLabel('Keep it reserved: the request stays open until the owner closes it').check();
      await page.getByRole('button', { name: reserve }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      // Before completing, the screen says this sale will not fulfil the request.
      await page.getByText(`Completing this sale does not fulfil website request #${r.id}`, { exact: false }).waitFor();
      await picture(page, 'desktop-12-before-completing-part-sale');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByRole('button', { name: 'Complete sale' }).and(page.locator(':enabled')).click();
      await page.getByText(`Website request #${r.id} is not fulfilled yet`, { exact: false }).waitFor();
      await page.getByRole('link', { name: 'Sell the kept piece to this customer' }).waitFor();
      assert.deepEqual([(await unitsOf(GULL))[0].status, (await unitsOf(EGRET))[0].status, await orderStatus(r.id)], ['SOLD', 'RESERVED', 'CONFIRMED']);
      await picture(page, 'desktop-13-part-sold-not-fulfilled');
      const firstSale = await one("SELECT id, total::text AS total FROM sales WHERE order_request_id = $1", [r.id]);

      // The older request screen and the list say the same and link to the follow-on.
      await goto(page, ORDERS);
      await page.locator('tr', { hasText: 'Synthetic Hana' }).first().getByRole('button', { name: 'View' }).click();
      await page.getByRole('link', { name: 'Sell the kept piece' }).waitFor();
      await page.getByText(`Sold: PI #${gull.id}`).waitFor();
      await page.getByText(`Reserved: PI #${egret.id}`).waitFor();
      assert.equal(await page.getByText(`Reserved: PI #${gull.id}`).count(), 0, 'a sold piece is not shown as reserved');
      await picture(page, 'desktop-14-order-requests-part-sold', { wide: true });
      await goto(page, `${POS}/requests`);
      await page.getByText('a piece is kept reserved', { exact: false }).first().waitFor();
      await picture(page, 'desktop-15-request-list-part-sold');

      // The follow-on offers only the kept piece, says what was already sold, and carries the reservation over.
      await page.getByRole('link', { name: new RegExp(`#${r.id} · Synthetic Hana`) }).click();
      await page.getByText('Buying the kept piece.', { exact: false }).waitFor();
      assert.equal(await page.getByLabel(`Piece #${gull.id}`).count(), 0, 'what was sold is not offered again');
      assert.equal(await page.getByLabel('Already paid and delivered: record it as a past sale').count(), 0, 'a past sale cannot be recorded for the rest of a part-sold request');
      await choosePlace(page);
      await picture(page, 'desktop-16-buy-the-kept-piece');
      await page.getByRole('button', { name: 'Sell the kept piece and take payment' }).click();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      await page.getByText('buys the piece kept reserved from', { exact: false }).waitFor();
      assert.equal((await unitsOf(EGRET))[0].status, 'RESERVED', 'still reserved until the sale is completed');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByRole('button', { name: 'Complete sale' }).and(page.locator(':enabled')).click();
      await page.getByText(`Website request #${r.id} is fulfilled.`, { exact: false }).waitFor();
      assert.deepEqual([(await unitsOf(GULL))[0].status, (await unitsOf(EGRET))[0].status, await orderStatus(r.id)], ['SOLD', 'SOLD', 'FULFILLED']);
      const sales = await pool.query("SELECT id, total::text AS total FROM sales WHERE order_request_id = $1 ORDER BY id", [r.id]);
      assert.equal(sales.rowCount, 2);
      assert.equal(sales.rows[0].total, firstSale.total, 'the first sale did not change');
      assert.equal((await pool.query('SELECT 1 FROM payments WHERE sale_id = ANY($1)', [sales.rows.map((s) => s.id)])).rowCount, 2, 'one payment each, none repeated');
      assert.equal((await pool.query("SELECT 1 FROM inventory_movements WHERE physical_inventory_id = $1 AND movement_type = 'RESERVED'", [egret.id])).rowCount, 1, 'reserved once');
      await picture(page, 'desktop-17-kept-piece-sold');

      await goto(page, `${POS}/sales/${firstSale.id}`);
      await page.getByText('The kept piece was bought later on', { exact: false }).waitFor();
      assert.equal(await page.getByText('is fulfilled.', { exact: false }).count(), 0, 'the earlier sale does not claim to have fulfilled the request');
      await picture(page, 'desktop-18-earlier-sale-points-to-the-follow-on');
      clean(made);
    } finally { await context.close(); }
  });

  it('a double tap makes one sale, and a lost answer is safe to repeat', async () => {
    const r = await request('Synthetic Devi', [{ work: HERON, quoted: '70.00' }]);
    const made = await open('staff', PHONE, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await choosePlace(page);
      // The sale is made but the answer never arrives.
      await page.route(`**/api/sales/requests/${r.id}`, async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        await fetch(`${BACK}/api/sales/requests/${r.id}`, { method: 'POST', headers: { Authorization: `Bearer ${staffToken}`, 'Content-Type': 'application/json' }, body: route.request().postData() });
        return route.abort('failed');
      }, { times: 1 });
      await page.getByRole('button', { name: reserve }).click();
      await page.getByText('No answer from the server. Press the button again', { exact: false }).waitFor();
      await picture(page, 'phone-9-no-answer');
      await page.getByRole('button', { name: reserve }).dblclick();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      assert.equal((await pool.query('SELECT 1 FROM sales WHERE order_request_id = $1', [r.id])).rowCount, 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('a request from an unconfirmed location asks for the United States statement, and the history keeps it (phone, desktop)', async () => {
    const r = await request('Synthetic Noor', [{ work: DANCE, quoted: null }], null, 'ZZ');
    const phone = await open('owner', PHONE, `${POS}/requests`);
    try {
      await phone.page.getByText('Location not confirmed: record only a sale made in the United States').first().waitFor();
      await picture(phone.page, 'phone-20-list-location-not-confirmed');
    } finally { await phone.context.close(); }
    for (const [width, name] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
      const made = await open('owner', width, `${POS}/requests/${r.id}`);
      const { page, context } = made;
      try {
        await page.getByText('Location not confirmed: it is not known where this request came from.', { exact: false }).waitFor();
        await choosePlace(page);
        await page.getByLabel(/price/i).first().fill('300.00');
        assert.equal(await page.getByRole('button', { name: 'Record the sale and take payment' }).isDisabled(), true, 'the statement comes first');
        await page.getByText('Confirm that this sale is being made in the United States.').waitFor();
        await picture(page, `${name}-21-location-not-confirmed`);
        if (name === 'desktop') {
          await page.getByLabel('This sale is being made in the United States').check();
          await page.getByRole('button', { name: 'Record the sale and take payment' }).click();
          await page.getByRole('form', { name: 'Take payment' }).waitFor();
          await page.getByRole('button', { name: 'Show history' }).click();
          await page.getByText('Confirmed as a United States sale (website connection: location not confirmed)', { exact: false }).waitFor();
          await picture(page, 'desktop-22-history-keeps-the-statement');
        }
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('a request quoted for another country says that the price is the international one (desktop)', async () => {
    const r = await request('Synthetic Elin', [{ work: DANCE, quoted: '345.00' }], null, 'GB');
    const made = await open('owner', DESKTOP, `${POS}/requests/${r.id}`);
    const { page, context } = made;
    try {
      await page.getByText('The quoted price is the international price, which is higher than the United States price.', { exact: false }).waitFor();
      await picture(page, 'desktop-23-quoted-outside-the-united-states');
      clean(made);
    } finally { await context.close(); }
  });
});
