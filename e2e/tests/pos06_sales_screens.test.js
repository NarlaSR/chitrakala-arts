'use strict';
// ARCH-POS-01 (POS-6) on the screens: selling at an exhibition on a phone and on a desktop, the money, the history and
// the owner's decisions. Every price, rate and person here is invented. Disposable environment only: sales records can
// never be deleted, so what this creates stays in that database.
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
const PLACE = `POS6 synthetic fair ${RUN}`;
const HALL = `POS6 synthetic hall ${RUN}`;
const DELIVERED = `POS6 synthetic delivery ${RUN}`;
const STAFF = { id: `e2e-pos6-${RUN}`, username: `e2e-pos6-seller-${RUN}` };
const PHONE = 390;
const DESKTOP = 1280;
const WORKS = [['Peacock', 'PEA', '120.00'], ['Lotus', 'LOT', '80.00'], ['Elephant', 'ELE', '200.00'], ['Sunrise', 'SUN', '45.00'], ['River', 'RIV', '60.00'], ['Banyan', 'BAN', '95.00'], ['Heron', 'HER', '70.00'], ['Crane', 'CRA', '50.00']]
  .map(([name, code, price]) => ({ id: `e2e-pos6-${code}-${RUN}`, title: `POS6 synthetic ${name}`, sku: `POS6-${code}`, price }));

const UNPRICED = { id: `e2e-pos6-UNP-${RUN}`, title: 'POS6 synthetic Unpriced', sku: 'POS6-UNP' };

describe('POS-6 screens', () => {
  let browser; let pool; let ownerToken; let staffToken; let placeId; let hallId; let deliveryId; let dates;

  const post = async (url, body, token = ownerToken) => {
    const r = await fetch(`${BACK}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201 || r.status === 202, `${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const unitOf = async (work) => (await pool.query('SELECT id, status FROM physical_inventory WHERE artwork_id = $1', [work.id])).rows[0];
  const saleOfUnit = async (work) => (await pool.query(
    `SELECT s.* FROM sales s JOIN sale_lines l ON l.sale_id = s.id JOIN physical_inventory u ON u.id = l.physical_inventory_id
      WHERE u.artwork_id = $1 ORDER BY s.id DESC`, [work.id])).rows;
  const paymentsOf = async (saleId) => (await pool.query('SELECT kind, method, amount, status, change_given FROM payments WHERE sale_id = $1 ORDER BY id', [saleId])).rows;

  // A signed-in seller without the sign-in form: the form is covered by pos01_access, and sign-ins are rate limited.
  async function open(who, width, route) {
    const made = await newPage(browser, { width, height: 844, admin: who === 'owner' });
    if (who === 'staff') {
      await made.context.addInitScript(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); },
        [staffToken, JSON.stringify({ id: STAFF.id, username: STAFF.username, role: 'staff' })]);
    }
    await goto(made.page, route);
    return made;
  }
  const fits = async (page, what) => {
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${what}: the page scrolls sideways (${health.scrollWidth} > ${health.viewport}) ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], what);
  };
  // After the search has answered and buttons have finished fading in or out.
  const picture = async (page, name) => { await page.waitForTimeout(700); await fits(page, name); await shot(page, 'POS6', name); };
  const clean = (made) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !/favicon|409|403|net::ERR_FAILED/i.test(e)), []);
  };
  const addWork = async (page, work) => {
    await page.getByRole('searchbox', { name: 'Find artwork' }).fill(work.title);
    const result = page.locator('li.pos-result', { hasText: work.title });
    await result.getByRole('button', { name: /^Add / }).click();
    await page.getByRole('region', { name: 'Cart' }).getByText(work.title).waitFor();
  };
  const choosePlace = (page) => page.getByLabel('Sales location').selectOption({ label: PLACE });
  const holdSale = async (page) => {
    await page.getByRole('button', { name: 'Hold pieces and take payment' }).click();
    await page.getByRole('form', { name: 'Take payment' }).waitFor();
    return Number(/sales\/(\d+)/.exec(page.url())[1]);
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    for (const w of WORKS) {
      await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 5000, $3, $4, 'IN_STOCK', false)",
        [w.id, w.title, w.price, `${w.sku}-${RUN}`]);
      await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE')", [w.id]);
    }
    // One piece without a catalogue price.
    await pool.query("INSERT INTO artworks (id, title, category, price, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 0, $3, 'IN_STOCK', false)",
      [UNPRICED.id, UNPRICED.title, `${UNPRICED.sku}-${RUN}`]);
    await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE')", [UNPRICED.id]);
    dates = (await pool.query("SELECT d::text AS today, (d - 1)::text AS yesterday FROM (SELECT (now() AT TIME ZONE 'America/New_York')::date AS d) x")).rows[0];
    const rate = (state_, local, from) => ({ state_rate_percent: state_, local_rate_percent: local, effective_from: from, source_note: 'invented for testing' });
    const venue = async (name, delivered = false) => {
      const place = await post('/api/admin/tax/locations', { name, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: delivered, ...(delivered ? {} : { delivery_exception_note: 'Invented: rule checked for the test' }) });
      const rated = await post(`/api/admin/tax/locations/${place.id}/rates`, rate('5', '2', '2020-01-01'));
      return { id: place.id, rateId: rated.rates[0].id };
    };
    ({ id: placeId } = await venue(PLACE));
    ({ id: deliveryId } = await venue(DELIVERED, true));
    const hall = await venue(HALL);
    hallId = hall.id;
    dates.hallRate = hall.rateId;
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = ANY($1)', [[placeId, hallId, deliveryId].filter(Boolean)]);
      await pool.query('UPDATE users SET active = false WHERE id = $1', [STAFF.id]).catch(() => {});
      await pool.end();
    }
  });

  it('a seller completes a cash sale with change on a phone, and double taps create nothing twice', async () => {
    const [work] = WORKS;
    const made = await open('staff', PHONE, POS);
    const { page, context } = made;
    try {
      await choosePlace(page);
      await addWork(page, work);
      const cart = page.getByRole('region', { name: 'Cart' });
      assert.equal(await cart.getByText('Price and discount').count(), 0, 'a seller has no price or discount field');
      assert.equal(await page.getByRole('button', { name: '+ Custom item' }).count(), 0);
      assert.equal(await page.getByLabel('Tax exempt sale').count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Owner' }).count(), 0);
      assert.equal(await page.getByRole('alert').count(), 0, 'no empty error box');
      const bar = page.getByRole('button', { name: /^Cart \(1\)/ });
      await bar.waitFor({ state: 'detached' }); // the cart is on screen, so nothing floats over it
      await picture(page, 'phone-1-new-sale-staff');
      // With many results the cart is far below: the bar leads to it, then gets out of the way.
      await page.getByRole('searchbox', { name: 'Find artwork' }).fill('POS6 synthetic');
      await page.waitForFunction(() => document.querySelectorAll('li.pos-result').length >= 6);
      await page.evaluate(() => window.scrollTo(0, 0));
      await bar.waitFor();
      await page.waitForTimeout(700);
      const box = await bar.boundingBox();
      assert.ok(box && box.y + box.height <= 844, 'the cart is one tap away without scrolling');
      await page.screenshot({ path: path.join(require('../lib/env').EVIDENCE, 'POS6', 'phone-1b-new-sale-viewport.png') });
      await bar.click();
      await bar.waitFor({ state: 'detached' });
      const checkout = page.getByRole('button', { name: 'Hold pieces and take payment' });
      await checkout.scrollIntoViewIfNeeded();
      assert.equal(await checkout.evaluate((b) => {
        const r = b.getBoundingClientRect();
        return [r.top + 3, r.bottom - 3].every((y) => b.contains(document.elementFromPoint(r.x + r.width / 2, y)));
      }), true, 'nothing covers the checkout button');
      assert.match(await page.locator('.pos-total').innerText(), /Subtotal before tax\s+\$120\.00/);
      await page.screenshot({ path: path.join(require('../lib/env').EVIDENCE, 'POS6', 'phone-1c-checkout-viewport.png') });

      await page.getByRole('button', { name: 'Hold pieces and take payment' }).dblclick();
      await page.getByRole('form', { name: 'Take payment' }).waitFor();
      const id = Number(/sales\/(\d+)/.exec(page.url())[1]);
      assert.equal((await saleOfUnit(work)).length, 1);
      assert.match(await page.locator('.pos-totals').innerText(), /Total to pay\s+\$128\.40/);
      assert.equal(await page.getByRole('button', { name: 'Complete sale' }).isDisabled(), true);

      await page.getByLabel(/Cash tendered/).fill('140');
      assert.match(await page.locator('.pos-change').innerText(), /\$11\.60/);
      await picture(page, 'phone-2-cash-payment');
      await page.getByRole('button', { name: 'Record cash payment' }).dblclick();
      await page.getByRole('button', { name: 'Complete sale' }).and(page.locator(':enabled')).waitFor();
      assert.deepEqual(await paymentsOf(id), [{ kind: 'PAYMENT', method: 'CASH', amount: '128.40', status: 'VERIFIED', change_given: '11.60' }]);

      await page.getByRole('button', { name: 'Complete sale' }).click();
      await page.getByText('Sale completed.').waitFor();
      assert.equal((await unitOf(work)).status, 'SOLD');
      assert.doesNotMatch(await page.innerText('.pos-page'), /\bfee|\bcost|profit/i);
      // L5: the sale's own date and time, in business time, whatever the device's time zone.
      assert.match(await page.getByTestId('sale-dates').innerText(), /^Sold [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s[AP]M ET$/);
      await picture(page, 'phone-3-completed');
      clean(made);
    } finally { await context.close(); }
  });

  it('a piece without a catalogue price is the owner\'s to sell', async () => {
    for (const who of ['staff', 'owner']) {
      const made = await open(who, PHONE, POS);
      const { page, context } = made;
      try {
        await page.getByRole('searchbox', { name: 'Find artwork' }).fill(UNPRICED.title);
        const result = page.locator('li.pos-result', { hasText: UNPRICED.title });
        await page.waitForFunction(() => document.querySelectorAll('li.pos-result').length === 1);
        if (who === 'staff') {
          await result.getByText('no catalogue price: only the owner can sell it', { exact: false }).waitFor();
          assert.equal(await result.getByRole('button').count(), 0);
        } else {
          await result.getByRole('button', { name: /price needed/ }).click();
          await page.getByRole('region', { name: 'Cart' }).getByLabel('Price', { exact: true }).fill('30');
          assert.match(await page.locator('.pos-total').innerText(), /\$30\.00/);
        }
        await picture(page, `phone-14-unpriced-${who}`);
        if (who === 'owner') { // delivered: the charge is taxed where the location says so
          await page.getByLabel('Sales location').selectOption({ label: DELIVERED });
          await page.getByLabel('To be delivered').check();
          await page.getByLabel('Delivery charge ($)').fill('10');
          await page.getByLabel('State (2 letters)').fill('WY');
          await page.getByText('where the customer receives the artwork', { exact: false }).waitFor();
          assert.match(await page.locator('.pos-total').innerText(), /\$40\.00/);
          await picture(page, 'phone-15-delivery-cart');
          const id = await holdSale(page);
          assert.match(await page.locator('.pos-totals').innerText(), /Subtotal before tax\s+\$40\.00\s+Sales tax\s+\$2\.80\s+Total to pay\s+\$42\.80/);
          await picture(page, 'phone-16-delivery-held');
          // Chase: the way the card was taken must be said, because each has its own fee.
          await page.getByRole('button', { name: 'Chase', exact: true }).click();
          await page.getByLabel('Chase reference').fill(`SYN-${RUN}-C1`);
          assert.equal(await page.getByRole('button', { name: 'Record Chase payment' }).isDisabled(), true);
          await page.getByRole('button', { name: 'Card reader' }).click();
          await picture(page, 'phone-17-chase-card-types');
          await page.getByRole('button', { name: 'Record Chase payment' }).click();
          await page.getByRole('region', { name: 'Payments' }).getByText('Chase · Card reader', { exact: false }).waitFor();
          const taken = (await pool.query('SELECT id, chase_channel FROM payments WHERE sale_id = $1', [id])).rows;
          assert.deepEqual(taken.map((p) => p.chase_channel), ['CARD_READER']);
          await post(`/api/payments/${taken[0].id}/void`, { reason: 'synthetic: finished with it' });
          await post(`/api/sales/${id}/cancel`, { reason: 'synthetic: finished with it' });
        }
        clean(made);
      } finally { await context.close(); }
    }
    assert.equal((await unitOf(UNPRICED)).status, 'AVAILABLE');
  });

  it('the owner sells three artworks with a discount and a split payment on a phone', async () => {
    const works = WORKS.slice(1, 4);
    const made = await open('owner', PHONE, POS);
    const { page, context } = made;
    try {
      await choosePlace(page);
      for (const w of works) await addWork(page, w);
      const line = page.getByRole('region', { name: 'Cart' }).locator('li', { hasText: works[1].title });
      await line.getByText('Price and discount').click();
      await line.getByLabel('Discount ($)').fill('20');
      await line.getByLabel('Reason for discount').fill('synthetic exhibition offer');
      await page.getByText('Customer (optional)').click();
      await page.getByLabel('Name', { exact: true }).fill('Synthetic Visitor');
      await page.getByLabel('Phone').fill('555-0100');
      await picture(page, 'phone-4-cart-owner-discount');

      const id = await holdSale(page);
      // 80 + (200 - 20) + 45 = 305.00, tax 7% = 21.35
      assert.match(await page.locator('.pos-totals').innerText(), /Total to pay\s+\$326\.35/);
      await page.getByRole('button', { name: 'Zelle' }).click();
      await page.getByLabel(/Amount \(to collect/).fill('200');
      await page.getByLabel('Zelle reference').fill(`SYN-${RUN}-Z1`);
      await page.getByRole('button', { name: 'Record Zelle payment' }).click();
      await page.getByRole('button', { name: 'Confirm payment received' }).waitFor();
      await page.getByRole('button', { name: 'Cash' }).click();
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('Confirm first that the payments were received.').waitFor();
      await picture(page, 'phone-5-split-awaiting-verification');
      await page.getByRole('button', { name: 'Confirm payment received' }).click();
      await page.getByRole('button', { name: 'Complete sale' }).and(page.locator(':enabled')).click();
      await page.getByText('Sale completed.').waitFor();
      assert.equal(await page.getByRole('button', { name: /^Void( payment| refund)?(: \$|$)/ }).count(), 0, 'a completed sale is not voided');
      assert.deepEqual((await paymentsOf(id)).map((p) => [p.method, p.amount, p.status]), [['ZELLE', '200.00', 'VERIFIED'], ['CASH', '126.35', 'VERIFIED']]);
      for (const w of works) assert.equal((await unitOf(w)).status, 'SOLD');
      await page.getByRole('button', { name: 'Show history' }).click();
      await page.getByRole('region', { name: 'History' }).getByText('Sale completed').waitFor();
      await page.getByRole('region', { name: 'History' }).getByText(/Discount \$20\.00 on .+: synthetic exhibition offer/).first().waitFor();
      await picture(page, 'phone-6-three-works-completed-history');
      clean(made);
    } finally { await context.close(); }
  });

  it('a delayed first request and a changed retry record one payment, on the screen and after the tab is closed', async () => {
    const seller = await open('staff', PHONE, POS);
    try {
      let { page } = seller;
      await choosePlace(page);
      await addWork(page, WORKS[6]);
      const id = await holdSale(page);
      // The request is held on its way: the server has not seen it when the screen asks what became of it.
      let delayed;
      const hold = async () => {
        await page.route(`**/api/sales/${id}/payments`, async (route) => {
          delayed = { url: route.request().url(), headers: route.request().headers(), data: route.request().postData() };
          await route.abort('failed');
        }, { times: 1 });
        await page.getByLabel(/Amount \(to collect/).fill('20');
        await page.getByRole('button', { name: 'Record cash payment' }).click();
        await page.getByText('Not recorded so far: $20.00 Cash.', { exact: false }).waitFor();
      };
      const arrive = async () => {
        const r = await fetch(delayed.url, { method: 'POST', headers: delayed.headers, body: delayed.data });
        return [r.status, (await r.json()).code];
      };
      await hold();
      // The tab is closed and opened again: the attempt is still known.
      await page.close();
      page = await seller.context.newPage();
      await goto(page, `${POS}/sales/${id}`);
      await page.getByText('Not recorded so far: $20.00 Cash.', { exact: false }).waitFor();
      await page.getByRole('region', { name: 'Payment result' }).getByText('Check whether you already have the money.', { exact: true }).waitFor();
      // Staff type a different amount; the retry lands first.
      await page.getByLabel(/Amount \(to collect/).fill('25');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('The earlier attempt for $20.00 Cash was not recorded as well.', { exact: false }).waitFor();
      await picture(page, 'phone-19-changed-retry');
      assert.deepEqual(await arrive(), [409, 'IDEMPOTENCY_CONFLICT']);
      assert.deepEqual((await paymentsOf(id)).map((p) => p.amount), ['25.00']);

      // The other order: the delayed request lands first, then staff retry with a changed amount.
      await hold();
      assert.equal((await arrive())[0], 201);
      await page.getByLabel(/Amount \(to collect/).fill('15');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('An earlier submission was recorded', { exact: false }).waitFor();
      await picture(page, 'phone-20-original-arrived');
      assert.deepEqual((await paymentsOf(id)).map((p) => p.amount).sort(), ['20.00', '25.00']);
    } finally { await seller.context.close(); }
  });

  it('a split payment from two devices: the one behind is refused, keeps its figure and records it after looking', async () => {
    const seller = await open('staff', PHONE, POS);
    try {
      const { page } = seller;
      await choosePlace(page);
      await addWork(page, WORKS[7]);
      const id = await holdSale(page);
      await page.getByLabel(/Amount \(to collect/).fill('30');
      // Another device records a part payment while this one is still typing.
      await post(`/api/sales/${id}/payments`, { client_request_id: `e2e-pos6-other-${RUN}`, method: 'CASH', amount: '10.00', entries_seen: 0 }, staffToken);
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('The payments on this sale changed', { exact: false }).waitFor();
      assert.equal((await paymentsOf(id)).length, 1);
      assert.equal(await page.getByLabel(/Amount \(to collect/).inputValue(), '30', 'the figure typed is kept');
      await picture(page, 'phone-21-split-second-device');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByRole('region', { name: 'Payments' }).getByText('$30.00').waitFor();
      assert.deepEqual((await paymentsOf(id)).map((p) => p.amount), ['10.00', '30.00']);
    } finally { await seller.context.close(); }
  });

  it('a lost answer shows the true state, a second equal payment waits for the owner, and the owner decides on a phone', async () => {
    const work = WORKS[4];
    const seller = await open('staff', PHONE, POS);
    let id;
    try {
      const { page } = seller;
      await choosePlace(page);
      await addWork(page, work);
      id = await holdSale(page);
      const sending = `**/api/sales/${id}/payments`;
      const looking = `**/api/sales/${id}/payments/outcome**`;
      // The request never reaches the server: the check says so, and the payment can be taken again.
      await page.route(sending, (route) => route.abort('failed'), { times: 1 });
      await page.getByLabel(/Amount \(to collect/).fill('20');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByText('Not recorded so far: $20.00 Cash.', { exact: false }).waitFor();
      await page.getByRole('region', { name: 'Payment result' }).getByText('Check whether you already have the money.', { exact: true }).waitFor();
      assert.equal((await paymentsOf(id)).length, 0);
      await picture(page, 'phone-7a-not-saved');
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByText('Not recorded so far: $20.00 Cash.', { exact: false }).waitFor();
      // The server records the payment, but neither its answer nor the check gets through.
      await page.route(sending, async (route) => { await route.fetch(); await route.abort('failed'); }, { times: 1 });
      await page.route(looking, (route) => route.abort('failed'));
      await page.getByLabel(/Amount \(to collect/).fill('20');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      const unsure = page.getByRole('region', { name: 'Payment not confirmed' });
      await unsure.waitFor();
      const locked = async () => {
        assert.equal(await page.getByRole('form', { name: 'Take payment' }).count(), 0, 'no second attempt is offered');
        assert.equal(await page.getByRole('button', { name: 'Complete sale' }).isDisabled(), true);
        assert.equal(await page.getByRole('button', { name: 'Cancel sale' }).count(), 0);
      };
      await locked();
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByText('Still no answer.', { exact: false }).waitFor();
      await locked(); // a reload does not forget it
      await picture(page, 'phone-7-payment-not-confirmed');
      await page.unroute(looking);
      await page.getByRole('button', { name: 'Check payment status' }).click();
      await page.getByText('The payment was saved. Do not take it again', { exact: false }).waitFor();
      assert.equal(await unsure.count(), 0);
      assert.equal((await paymentsOf(id)).length, 1);
      await picture(page, 'phone-7b-payment-confirmed');
      await page.getByRole('button', { name: 'Confirm payment received' }).click();

      await page.getByLabel(/Amount \(to collect/).fill('20');
      await page.getByRole('button', { name: 'Record cash payment' }).click();
      await page.getByLabel('What shows this is a second payment?').fill('synthetic: a second note from the same visitor');
      await page.getByRole('button', { name: 'Record with this evidence' }).click();
      await page.getByText('Waiting for the owner:', { exact: false }).waitFor();
      assert.equal((await paymentsOf(id)).length, 1, 'nothing is recorded while it waits');
      assert.equal(await page.getByRole('button', { name: 'Complete sale' }).isDisabled(), true);
      await picture(page, 'phone-8-staff-waiting-for-owner');

      // The owner screen is not the seller's.
      await goto(page, `${POS}/owner`);
      await page.waitForURL(`**${POS}`);
    } finally { await seller.context.close(); }

    const owner = await open('owner', PHONE, `${POS}/owner`);
    try {
      const { page } = owner;
      const card = page.locator('li.pos-card', { hasText: `Sale #${id}` });
      await card.getByText('synthetic: a second note from the same visitor', { exact: false }).waitFor();
      assert.match(await card.innerText(), /Looks like:[\s\S]*\$20\.00 Cash, verified/);
      await picture(page, 'phone-9-owner-duplicate');
      await card.getByLabel('Your note (required)').fill('synthetic: both notes counted');
      await card.getByRole('button', { name: 'Approve: record it' }).click();
      await page.getByText('Approved and recorded.').waitFor();
      assert.equal((await paymentsOf(id)).length, 2);

      await page.getByLabel('Card taken by').selectOption({ label: 'Tap to Pay' });
      await page.getByLabel('Percent').fill('2.5');
      await page.getByLabel('Fixed fee ($)').fill('0.10');
      await page.getByLabel('Where the rate comes from').fill('synthetic statement');
      await page.getByRole('button', { name: 'Add rate' }).click();
      await page.getByText('Fee rate added.').waitFor();
      await page.getByText('Chase · Tap to Pay', { exact: false }).waitFor();
      await page.getByText('No Chase rate in force for: Card reader, Payment link, Manually keyed.', { exact: false }).waitFor();
      await picture(page, 'phone-10-owner-fee-rates');
      clean(owner);
    } finally { await owner.context.close(); }
  });

  it('a changed tax rate is compared and applied by the owner', async () => {
    const work = WORKS[5];
    const sale = await post('/api/sales', {
      client_request_id: `e2e-pos6-tax-${Date.now()}`, channel: 'EXHIBITION', tax_location_id: hallId,
      lines: [{ line_type: 'UNIT', physical_inventory_id: (await unitOf(work)).id }],
    }, staffToken);
    // Set aside yesterday: the server clock cannot be moved, so the held state is written as the sales code writes it.
    await pool.query(
      `UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                          tax_rate_id = r.id, tax_date = $3, version = s.version + 1
         FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [sale.id, dates.hallRate, dates.yesterday]);
    const client = await pool.connect(); // and its piece reserved, as holding does
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL pos.write = 'on'");
      await client.query("UPDATE physical_inventory SET status = 'RESERVED' WHERE artwork_id = $1", [work.id]);
      await client.query('COMMIT');
    } finally { client.release(); }
    await post(`/api/admin/tax/locations/${hallId}/rates`, { state_rate_percent: '6', local_rate_percent: '3', effective_from: dates.today, source_note: 'invented for testing' });

    const seller = await open('staff', PHONE, `${POS}/sales/${sale.id}`);
    try {
      await seller.page.getByText('Only the owner can complete it.', { exact: false }).waitFor();
      assert.equal(await seller.page.getByRole('button', { name: 'Complete sale' }).count(), 0);
      await picture(seller.page, 'phone-11-staff-rate-changed');
    } finally { await seller.context.close(); }

    const owner = await open('owner', PHONE, `${POS}/owner`);
    try {
      const { page } = owner;
      const card = page.locator('li.pos-card', { hasText: `Sale #${sale.id}` });
      await card.getByRole('button', { name: 'Compare held and today’s rate' }).click();
      assert.match(await card.locator('table').innerText(), /Total\s+\$101\.65\s+\$103\.55/);
      await card.getByLabel('Reason').fill('synthetic: new rate applies');
      await picture(page, 'phone-12-owner-tax-compare');
      await card.getByRole('button', { name: 'Apply today’s rate' }).click();
      await page.getByText(`Today’s rate applied to sale #${sale.id}.`).waitFor();
      assert.equal((await pool.query('SELECT total FROM sales WHERE id = $1', [sale.id])).rows[0].total, '103.55');
      clean(owner);
    } finally { await owner.context.close(); }
    await post(`/api/sales/${sale.id}/cancel`, { reason: 'synthetic: finished with it' }, staffToken);
  });

  it('unfinished sales and the history can be found and opened, on a desktop and a phone', async () => {
    const work = WORKS[5];
    const made = await open('staff', DESKTOP, POS);
    const { page, context } = made;
    try {
      await choosePlace(page);
      await addWork(page, work);
      await picture(page, 'desktop-1-new-sale');
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByRole('region', { name: 'Cart' }).getByText(work.title).waitFor();
      await page.getByRole('button', { name: 'Save as draft' }).click();
      await page.getByText('Draft: not reserved yet').waitFor();
      const id = Number(/sales\/(\d+)/.exec(page.url())[1]);
      await picture(page, 'desktop-6-draft');
      await page.setViewportSize({ width: PHONE, height: 844 });
      await picture(page, 'phone-18-draft');
      await page.setViewportSize({ width: DESKTOP, height: 844 });
      await page.getByRole('button', { name: 'Change the cart' }).click();
      await page.getByRole('heading', { name: `Change draft #${id}` }).waitFor();
      await page.getByRole('region', { name: 'Cart' }).getByText(work.title).waitFor();

      await page.getByRole('link', { name: 'Sales', exact: true }).click();
      await page.locator('ul.pos-sales li', { hasText: `#${id} ·` }).getByText('Not reserved yet', { exact: false }).waitFor();
      await picture(page, 'desktop-2-unfinished');
      await page.getByRole('searchbox', { name: 'Search' }).fill('555-0100');
      await page.locator('ul.pos-sales li', { hasText: 'Synthetic Visitor' }).waitFor();
      assert.equal(await page.locator('ul.pos-sales li').count(), 1);
      await picture(page, 'desktop-3-history-search');
      await page.locator('ul.pos-sales li a').click();
      await page.getByText('Sale completed.').waitFor();
      await picture(page, 'desktop-4-sale-detail');
      assert.doesNotMatch(await page.innerText('.pos-page'), /\bfee|\bcost|profit/i);
      assert.equal(await page.getByRole('button', { name: 'Show history' }).count(), 0);

      await goto(page, `${POS}/sales/${id}`);
      await page.getByRole('button', { name: 'Cancel sale' }).click();
      await page.getByLabel('Reason').fill('synthetic: not wanted');
      await page.getByRole('button', { name: 'Cancel this sale' }).click();
      await page.getByText('This sale was cancelled', { exact: false }).waitFor();
      assert.match(await page.getByRole('region', { name: 'Items' }).innerText(), new RegExp(`${work.title}[\\s\\S]*\\$95\\.00[\\s\\S]*Total\\s+\\$101\\.65`));
      assert.equal((await unitOf(work)).status, 'AVAILABLE');
      assert.match(await page.getByTestId('sale-dates').innerText(), /Cancelled [A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s[AP]M ET$/);
      await picture(page, 'desktop-5-cancelled-items-kept');
      clean(made);
    } finally { await context.close(); }

    const phone = await open('staff', PHONE, `${POS}/sales?view=all`);
    try {
      await phone.page.locator('ul.pos-sales li').first().waitFor();
      await picture(phone.page, 'phone-13-history');
    } finally { await phone.context.close(); }
  });
});
