'use strict';
// ARCH-POS-14 on the screens: what happens when an answer is lost, and whether the result of an action is where the
// person is looking. Visibility is measured straight after the action, before anything scrolls or takes a picture.
// Every price, person and reference here is invented. Disposable environment only: sales records cannot be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');
// A date as the screens write it (Dec 30, 2026).
const inWords = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' });

const jwt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'jsonwebtoken'));
const ADMIN = '/ckk-secure-admin';
const POS = `${ADMIN}/pos`;
const RUN = `${process.pid}-${Date.now()}`;
const STAFF = { id: `e2e-pos14-${RUN}`, username: `e2e-pos14-seller-${RUN}` };
const STOP = 'Do not charge the customer again.';
const CHECK_MONEY = 'Check whether you already have the money.';
// The return form is closed until it is asked for; after an attempt that was not recorded it is still open.
async function openReturn(page) {
  const button = page.getByRole('button', { name: 'Record a return or correction' });
  await button.or(page.getByRole('form', { name: 'Record a return' })).first().waitFor();
  if (await button.count()) await button.click();
}
const PHONE = 390;
const ACCOUNT_NAME = 'Synthetic mapping account';
// A statement line may not carry a long number, so this run is told apart by letters.
const TAG = RUN.replace(/\d/g, (d) => 'abcdefghij'[d]);
const NARROW = 320;
const TABLET = 768;
const DESKTOP = 1440;

// D-1: fills in the customer's recorded agreement on the form that retains a deposit.
async function agreementFor(within, amount) {
  await within.getByLabel('Date the customer agreed').fill(new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
  await within.getByLabel('How the customer agreed').selectOption('PHONE');
  await within.getByLabel('Amount the customer agreed to ($)').fill(amount);
  await within.getByLabel('What the customer said (in their words)').fill('Synthetic: you may keep this amount');
}

describe('ARCH-POS-14 corrections', () => {
  let browser; let pool; let token; let owner; let staffToken; let placeId; let today;
  let n = 0;
  const shipments = [];

  const call = async (method, url, body) => {
    const terms = method === 'POST' && /^\/api\/sales\/(\d+)\/deposit-terms$/.exec(url);
    if (terms) body = { entries_seen: (await call('GET', `/api/sales/${terms[1]}`)).entry_count, ...body };
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${method} ${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const post = (url, body) => call('POST', url, body);
  const id = () => `pos14e2e-${RUN}-${n++}`;
  const count = async (sql, params) => (await pool.query(sql, params)).rows[0].n;

  async function work(price = '50.00') {
    const key = `e2e-pos14-${n++}-${RUN}`;
    await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 4000, $3, $4, 'IN_STOCK', false)",
      [key, `POS14 synthetic work ${n} ${RUN}`, price, `P14-${n}-${RUN}`]);
    const unit = (await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [key])).rows[0].id;
    return { id: key, unit, title: `POS14 synthetic work ${n} ${RUN}` };
  }
  async function held(lines) {
    const draft = await post('/api/sales', { client_request_id: id(), channel: 'EXHIBITION', tax_location_id: placeId, lines });
    return post(`/api/sales/${draft.id}/hold`, {});
  }
  const unitSale = async () => { const piece = await work(); return { piece, sale: await held([{ line_type: 'UNIT', physical_inventory_id: piece.unit }]) }; };
  async function completed(...amounts) {
    const sale = await held(amounts.map((amount) => ({ line_type: 'CUSTOM', title: `POS14 synthetic custom ${n++} ${RUN}`, unit_price: amount })));
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: sale.money.to_collect, entries_seen: 0 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    await post(`/api/sales/${sale.id}/complete`, {});
    return sale.id;
  }

  // A signed-in session without a token put back on every load, so that signing out and losing the server are real.
  async function session(width, { who = 'owner', route, height = width < 600 ? 700 : 900 } = {}) {
    const made = await newPage(browser, { width, height });
    const saved = who === 'owner' ? [owner.token, owner.user] : who === 'staff' ? [staffToken, { id: STAFF.id, username: STAFF.username, role: 'staff' }] : null;
    if (saved) {
      await goto(made.page, ADMIN);
      await made.page.evaluate(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); }, [saved[0], JSON.stringify(saved[1])]);
    }
    if (route) await goto(made.page, route);
    return made;
  }

  // Where it is now, on a screen nothing has been scrolled for: wholly or (if taller) from its top, and not covered.
  async function inView(page, locator, what) {
    await locator.waitFor();
    await page.waitForTimeout(400);
    const seen = await locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + Math.min(r.width / 2, 30);
      const y = r.top + Math.min(r.height / 2, 8);
      const hit = document.elementFromPoint(x, y);
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height, vh: window.innerHeight, vw: window.innerWidth, hit: !!hit && (el === hit || el.contains(hit) || hit.contains(el)) };
    });
    assert.ok(seen.top >= -1 && seen.top < seen.vh - 8, `${what}: not on the screen (top ${seen.top} of ${seen.vh})`);
    assert.ok(seen.height > seen.vh || seen.bottom <= seen.vh + 1, `${what}: cut off below (${seen.bottom} of ${seen.vh})`);
    assert.ok(seen.left >= -1 && seen.right <= seen.vw + 1, `${what}: off to the side`);
    assert.equal(seen.hit, true, `${what}: something lies over it`);
  }
  const focusedLabel = (page) => page.evaluate(() => (document.activeElement && (document.activeElement.getAttribute('aria-label') || document.activeElement.id)) || '');
  const noSideways = async (page, what) => {
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${what}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
  };
  const clean = (made, allowed = /favicon|400|401|403|404|409|500|net::ERR|Failed to load resource/i) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !allowed.test(e)), []);
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    const signed = await adminLogin();
    token = signed.token; owner = signed;
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    ({ today } = (await pool.query("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today")).rows[0]);
    const place = await post('/api/admin/tax/locations', { name: `POS14 synthetic fair ${RUN}`, kind: 'VENUE', state: 'WY', county_code: '994', delivery_taxable: true });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
    // A second place, so that none is chosen for the seller.
    await post('/api/admin/tax/locations', { name: `POS14 synthetic hall ${RUN}`, kind: 'VENUE', state: 'WY', county_code: '993', delivery_taxable: true });
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE name LIKE $1', [`POS14 synthetic %${RUN}`]);
      await pool.query('UPDATE users SET active = false WHERE id = $1', [STAFF.id]).catch(() => {});
      await pool.end();
    }
  });

  // ── UX-02: one payment at most, whatever happens to the answer ────────────────────────────────────────────────

  const payments = (saleId) => count('SELECT count(*)::int AS n FROM payments WHERE sale_id = $1', [saleId]);
  const movements = (unit) => count('SELECT count(*)::int AS n FROM inventory_movements WHERE physical_inventory_id = $1', [unit]);
  const cors = { 'access-control-allow-origin': '*' };
  const payUrl = (saleId) => `**/api/sales/${saleId}/payments`;
  const outcomeUrl = (saleId) => `**/api/sales/${saleId}/payments/outcome*`;
  const onPost = (handler) => (route) => (route.request().method() === 'POST' ? handler(route) : route.fallback());
  const serverError = (route) => route.fulfill({ status: 500, headers: cors, contentType: 'application/json', body: JSON.stringify({ code: 'SERVER_ERROR', error: 'The request failed. Nothing was changed.' }) });
  const lostRequest = (route) => route.abort('connectionfailed');
  const lostReply = async (route) => { await route.fetch(); await route.abort('connectionfailed'); };
  const take = (page) => page.getByRole('form', { name: 'Take payment' });
  const press = (page) => take(page).getByRole('button', { name: 'Record cash payment' }).click();

  async function settled(sale, piece, moved) {
    assert.equal(await payments(sale.id), 1, 'exactly one payment');
    assert.equal(await movements(piece.unit), moved, 'no further stock movement');
    const money = (await call('GET', `/api/sales/${sale.id}`)).money;
    assert.equal(money.to_collect, '0.00');
    assert.equal(money.recorded, sale.money.to_collect);
    assert.equal(await count('SELECT count(*)::int AS n FROM (SELECT snapshot->\'payments\' FROM receipts WHERE sale_id = $1 GROUP BY 1 HAVING count(*) > 1) d', [sale.id]), 0, 'no receipt twice');
  }

  for (const [width, label] of [[PHONE, 'a phone'], [NARROW, 'a narrow phone']]) {
    for (const [name, fail] of [['the server answers with an error', serverError], ['the request never arrives', lostRequest]]) {
      it(`${label}: ${name}; the screen says it was not recorded, where the button was, and the same attempt is recorded once`, async () => {
        const { piece, sale } = await unitSale();
        const moved = await movements(piece.unit);
        const made = await session(width, { route: `${POS}/sales/${sale.id}` });
        const { page, context } = made;
        try {
          await page.route(payUrl(sale.id), onPost(fail));
          await press(page);
          const result = page.getByRole('region', { name: 'Payment result' });
          await result.getByText(/Not recorded so far: \$53\.50 Cash/).waitFor();
          await inView(page, result, 'the result');
          await inView(page, result.getByText(CHECK_MONEY), 'the warning');
          assert.equal(await result.getByText(STOP).count(), 0);
          assert.equal(await focusedLabel(page), 'Payment result');
          assert.equal(await payments(sale.id), 0);
          await noSideways(page, 'absent');
          await shot(page, 'POS14', `${width}-ux02-${fail === serverError ? 'server-error' : 'lost-request'}`);
          await page.unroute(payUrl(sale.id));
          await press(page);
          await take(page).waitFor({ state: 'detached' });
          await settled(sale, piece, moved);
          clean(made);
        } finally { await context.close(); }
      });
    }

    it(`${label}: the reply is lost after the payment was saved; it is found and not taken again`, async () => {
      const { piece, sale } = await unitSale();
      const moved = await movements(piece.unit);
      const made = await session(width, { route: `${POS}/sales/${sale.id}` });
      const { page, context } = made;
      try {
        await page.route(payUrl(sale.id), onPost(lostReply));
        await press(page);
        const result = page.getByRole('region', { name: 'Payment result' });
        await result.getByText(/The payment was saved/).waitFor();
        await inView(page, result, 'the result');
        await inView(page, result.getByText(STOP), 'the warning');
        assert.equal(await take(page).count(), 0, 'no second payment is offered');
        await shot(page, 'POS14', `${width}-ux02-lost-reply-found`);
        await settled(sale, piece, moved);
        clean(made);
      } finally { await context.close(); }
    });

    it(`${label}: neither the reply nor the check comes back; the payment stays unknown through a reload, then is found once`, async () => {
      const { piece, sale } = await unitSale();
      const moved = await movements(piece.unit);
      const made = await session(width, { route: `${POS}/sales/${sale.id}` });
      const { page, context } = made;
      try {
        await page.route(payUrl(sale.id), onPost(lostReply));
        await page.route(outcomeUrl(sale.id), lostRequest);
        await press(page);
        const unknown = page.getByRole('region', { name: 'Payment not confirmed' });
        await unknown.getByText(/Still no answer/).waitFor();
        await inView(page, unknown, 'the unknown state');
        await inView(page, unknown.getByText(STOP), 'the warning');
        await inView(page, unknown.getByRole('button', { name: 'Check payment status' }), 'the check button');
        assert.equal(await take(page).count(), 0, 'no payment form while it is unknown');
        await shot(page, 'POS14', `${width}-ux02-unknown`);
        await unknown.getByRole('button', { name: 'Check payment status' }).click();
        await unknown.getByText(/Still no answer/).waitFor();
        await page.reload({ waitUntil: 'networkidle' });
        await unknown.getByText(/Still no answer/).waitFor();
        await inView(page, unknown.getByText(STOP), 'the warning after a reload');
        assert.equal(await take(page).count(), 0, 'a reload does not offer it again');
        await page.unroute(outcomeUrl(sale.id));
        await unknown.getByRole('button', { name: 'Check payment status' }).click();
        const result = page.getByRole('region', { name: 'Payment result' });
        await result.getByText(/The payment was saved/).waitFor();
        await inView(page, result.getByText(STOP), 'the found payment');
        await settled(sale, piece, moved);
        clean(made);
      } finally { await context.close(); }
    });
  }

  it('a double tap while the answer is slow records one payment', async () => {
    const { piece, sale } = await unitSale();
    const moved = await movements(piece.unit);
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      let sent = 0;
      await page.route(payUrl(sale.id), onPost(async (route) => { sent += 1; await new Promise((r) => setTimeout(r, 1200)); await route.continue(); }));
      await take(page).getByRole('button', { name: 'Record cash payment' }).dblclick();
      await take(page).waitFor({ state: 'detached' });
      assert.equal(sent, 1);
      await settled(sale, piece, moved);
      clean(made);
    } finally { await context.close(); }
  });

  // ── Results where the person is looking ───────────────────────────────────────────────────────────────────────

  it('a missing sales location is said beside its field, which is brought into view and focused (phone, narrow)', async () => {
    const piece = await work();
    for (const width of [PHONE, NARROW]) {
      const made = await session(width, { route: POS });
      const { page, context } = made;
      try {
        await page.evaluate(() => window.sessionStorage.clear());
        await goto(page, POS);
        await page.getByRole('searchbox', { name: 'Find artwork' }).fill(piece.title);
        await page.locator('li.pos-result', { hasText: piece.title }).getByRole('button', { name: /^Add / }).click();
        await page.getByRole('region', { name: 'Cart' }).getByText(piece.title).waitFor();
        await page.getByRole('button', { name: 'Hold pieces and take payment' }).click();
        await inView(page, page.locator('#no-place'), 'the message');
        await inView(page, page.getByLabel('Sales location'), 'the field');
        assert.equal(await page.getByLabel('Sales location').getAttribute('aria-invalid'), 'true');
        assert.equal(await page.evaluate(() => document.activeElement.tagName), 'SELECT');
        await shot(page, 'POS14', `${width}-ux01-location`);
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('verifying, returning and refunding each confirm beside the list, without overstating what is owed (phone, tablet)', async () => {
    for (const width of [PHONE, TABLET]) {
      const saleId = await completed('100.00', '100.00');
      const made = await session(width, { route: `${POS}/sales/${saleId}` });
      const { page, context } = made;
      try {
        await page.getByRole('button', { name: 'Record a return or correction' }).click();
        await page.getByLabel(/How many come back/).first().fill('1');
        const banner = page.getByText(/Sale completed\. \$214\.00 received\./);
        await page.getByLabel(/^Why \(kept in the record/).fill('Synthetic: changed their mind');
        await page.getByRole('button', { name: 'Preview refund' }).click();
        await page.getByText('This comes to').waitFor();
        await page.getByRole('button', { name: 'Record the return' }).click();
        const result = page.getByRole('region', { name: 'Returns result' });
        await result.getByText('Return recorded. $107.00 is now owed to the customer. No money has moved.').waitFor();
        await inView(page, result, 'the return confirmation');
        assert.match(await banner.innerText(), /Returns came to \$107\.00\. Refunded: \$0\.00\. Still owed to the customer: \$107\.00\./);
        await shot(page, 'POS14', `${width}-ux05-return`);
        await page.getByLabel(/^Note about this refund/).fill('Synthetic: handed back in cash');
        await page.getByLabel('I have sent this money to the customer').check();
        await page.getByRole('button', { name: /^Record refund of \$107\.00/ }).click();
        await result.getByText(/Refund recorded and verified: \$107\.00 by Cash\. Still owed to the customer: \$0\.00\./).waitFor();
        await inView(page, result, 'the refund confirmation');
        assert.match(await banner.innerText(), /Returns came to \$107\.00\. Refunded: \$107\.00\. Still owed to the customer: \$0\.00\./);
        await shot(page, 'POS14', `${width}-ux05-refund`);
        clean(made);
      } finally { await context.close(); }
    }
  });

  // ── A settled attempt is spent: the same figures entered again are never reported as saved when they are not ────
  const rows = (saleId, kind) => count('SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND kind = $2', [saleId, kind]);
  const refundUrl = '**/api/payments/*/refund';

  async function returnOne(page) {
    await openReturn(page);
    await page.getByLabel(/How many come back/).first().fill('1');
    await page.getByLabel(/^Why \(kept in the record/).fill('Synthetic: changed their mind');
    await page.getByRole('button', { name: 'Preview refund' }).click();
    await page.getByText('This comes to').waitFor();
    await page.getByRole('button', { name: 'Record the return' }).click();
  }
  async function refundAll(page) {
    await page.getByLabel(/^Note about this refund/).fill('Synthetic: handed back in cash');
    await page.getByLabel('I have sent this money to the customer').check();
    await page.getByRole('button', { name: /^Record refund of \$107\.00/ }).click();
  }

  it('a part payment found saved, then the same amount again: the second is asked about, not reported as recorded', async () => {
    const { sale } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await take(page).getByLabel(/^Amount \(to collect/).fill('20.00');
      await page.route(payUrl(sale.id), onPost(lostReply));
      await press(page);
      await page.getByRole('region', { name: 'Payment result' }).getByText(/The payment was saved/).waitFor();
      await page.unroute(payUrl(sale.id));
      await take(page).getByLabel(/^Amount \(to collect/).fill('20.00');
      await press(page);
      await take(page).getByLabel('What shows this is a second payment?').waitFor();
      assert.equal(await page.getByText(/Recorded, not verified yet: \$20\.00 Cash/).count(), 0, 'nothing new was recorded, so nothing says it was');
      assert.equal(await payments(sale.id), 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('a refund found saved after a lost reply, then an equal refund for a second return: two refunds, each real', async () => {
    const saleId = await completed('100.00', '100.00');
    const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    const { page, context } = made;
    try {
      const result = page.getByRole('region', { name: 'Returns result' });
      await returnOne(page);
      await result.getByText(/Return recorded\. \$107\.00 is now owed/).waitFor();
      await page.route(refundUrl, onPost(lostReply));
      await refundAll(page);
      await result.getByText(/The refund was saved: \$107\.00 by Cash/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 1);
      await page.unroute(refundUrl);
      await returnOne(page);
      await result.getByText(/Return recorded\. \$107\.00 is now owed/).waitFor();
      await refundAll(page);
      await result.getByText(/Refund recorded and verified: \$107\.00 by Cash\. Still owed to the customer: \$0\.00\./).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 2, 'the second refund is really there');
      clean(made);
    } finally { await context.close(); }
  });

  it('a refund that never arrives, or that the server fails, says so and is recorded once; a void removes the old message', async () => {
    for (const fail of [lostRequest, serverError]) {
      const saleId = await completed('100.00', '100.00');
      const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
      const { page, context } = made;
      try {
        const result = page.getByRole('region', { name: 'Returns result' });
        await returnOne(page);
        await result.getByText(/Return recorded/).waitFor();
        await page.route(refundUrl, onPost(fail));
        await refundAll(page);
        await result.getByText(/Not recorded so far: \$107\.00 by Cash/).waitFor();
        await inView(page, result.getByText('Do not send the refund again.'), 'the warning');
        assert.equal(await rows(saleId, 'REFUND'), 0);
        await page.unroute(refundUrl);
        await refundAll(page);
        await result.getByText(/Refund recorded and verified/).waitFor();
        assert.equal(await rows(saleId, 'REFUND'), 1);
        await page.getByRole('button', { name: 'Void: no money was sent' }).click();
        await page.getByLabel('What was wrong with this entry?').fill('Synthetic: typed by mistake');
        await page.getByLabel(/^What shows that no money moved/).fill('Synthetic: the cash box was counted');
        await page.getByLabel('I confirm that no money was actually sent for this refund').check();
        await page.getByRole('button', { name: 'Void this refund' }).click();
        await page.getByRole('region', { name: 'Payments result' }).waitFor();
        await result.waitFor({ state: 'detached' });
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('a return whose reply is lost is answered beside the list, and one that never arrived can be entered again once', async () => {
    const returnsUrl = (saleId) => `**/api/sales/${saleId}/returns`;
    for (const [fail, expected, after] of [[lostReply, /It was saved: the return\./, 1], [lostRequest, /Not recorded so far: the return\./, 0], [serverError, /Not recorded so far: the return\./, 0]]) {
      const saleId = await completed('100.00', '100.00');
      const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
      const { page, context } = made;
      try {
        await page.route(returnsUrl(saleId), onPost(fail));
        await returnOne(page);
        const result = page.getByRole('region', { name: 'Returns result' });
        await result.getByText(expected).waitFor();
        await inView(page, result, 'what became of the return');
        assert.equal(await count('SELECT count(*)::int AS n FROM sale_returns WHERE sale_id = $1', [saleId]), after);
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('two equal amounts returned from the payments list are two refunds, not one reported twice', async () => {
    const { sale } = await unitSale();
    await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '30.00', entries_seen: 0 });
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Confirm payment received' }).click();
      await page.getByRole('region', { name: 'Payments result' }).getByText(/Verified/).waitFor();
      for (const expected of [1, 2]) {
        await page.getByRole('button', { name: /^Record refund: / }).first().click();
        const form = page.locator('form', { has: page.getByRole('button', { name: 'Record this refund' }) });
        await form.getByLabel('Amount').fill('10.00');
        await form.getByLabel('Why is it being returned? (kept in the record)').fill('Synthetic: part given back');
        await form.getByRole('button', { name: 'Record this refund' }).click();
        await form.waitFor({ state: 'detached' });
        await page.getByRole('region', { name: 'Payments result' }).getByText(/Refund recorded and verified: \$10\.00/).waitFor();
        assert.equal(await rows(sale.id, 'REFUND'), expected);
      }
      clean(made);
    } finally { await context.close(); }
  });

  it('when another device has taken the money, a lost attempt is not told to collect it', async () => {
    const { sale } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.route(payUrl(sale.id), onPost(lostRequest));
      await press(page);
      await page.getByRole('region', { name: 'Payment result' }).getByText(/Not recorded so far/).waitFor();
      await page.unroute(payUrl(sale.id));
      await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: sale.money.to_collect, entries_seen: 0 });
      await page.reload();
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Nothing is left to collect on this sale, so do not collect it\./).waitFor();
      assert.equal(await result.getByText(/collect it, then enter it/).count(), 0);
      clean(made);
    } finally { await context.close(); }
  });

  it('a cost typed for one piece is not dropped by changing money tabs or opening another without asking', async () => {
    const made = await session(PHONE, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      const { piece } = await unitSale();
      const other = await work();
      await page.getByRole('tab', { name: 'Costs', exact: true }).click();
      await page.getByLabel('Piece number').fill(String(piece.unit));
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const entry = page.getByTestId('cost-entry');
      await entry.getByLabel('Total cost').fill('12.50');
      const asked = [];
      let answer = false;
      page.on('dialog', (d) => { asked.push(d.message()); return answer ? d.accept() : d.dismiss(); });
      await page.getByRole('tab', { name: 'Profit', exact: true }).click();
      await page.getByLabel('Piece number').fill(String(other.unit));
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      assert.equal(await entry.getByLabel('Total cost').inputValue(), '12.50', 'still there after saying no');
      assert.equal(asked.length, 2);
      answer = true;
      await page.getByRole('tab', { name: 'Profit', exact: true }).click();
      await entry.waitFor({ state: 'detached' });
      assert.equal(asked.length, 3);
      await page.getByRole('tab', { name: 'Costs', exact: true }).click();
      await page.getByRole('tab', { name: 'Books', exact: true }).click();
      assert.equal(asked.length, 3, 'nothing typed, nothing asked');
      clean(made);
    } finally { await context.close(); }
  });

  it('a held sale whose tax rate has since changed: no one-tap completion, the two are compared, and today’s rate is applied with a reason', async () => {
    const day = (back) => new Date(Date.now() - back * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const rate = (state, from) => ({ state_rate_percent: state, local_rate_percent: '3', effective_from: from, source_note: 'invented for testing' });
    const place = await post('/api/admin/tax/locations', { name: `POS14 synthetic repriced ${RUN}`, kind: 'VENUE', state: 'WY', county_code: '993', delivery_taxable: true });
    const first = await post(`/api/admin/tax/locations/${place.id}/rates`, rate('4', '2020-01-01'));
    const draft = await post('/api/sales', { client_request_id: id(), channel: 'EXHIBITION', tax_location_id: place.id, lines: [{ line_type: 'CUSTOM', title: 'Synthetic repriced work', unit_price: '100.00' }] });
    // Held yesterday: the server clock cannot be moved, so the held state is written as the sales code writes it.
    await pool.query(
      `UPDATE sales s SET status = 'OPEN', state_rate = r.state_rate, local_rate = r.local_rate, county_code = l.county_code,
                          tax_rate_id = r.id, tax_date = $3, version = s.version + 1
         FROM tax_rates r JOIN tax_locations l ON l.id = r.tax_location_id WHERE s.id = $1 AND r.id = $2`, [draft.id, first.rates[0].id, day(1)]);
    await post(`/api/admin/tax/locations/${place.id}/rates`, rate('6', day(0)));
    const made = await session(PHONE, { route: `${POS}/sales/${draft.id}` });
    const { page, context } = made;
    try {
      const card = page.getByRole('region', { name: 'Tax rate changed' });
      await card.getByRole('button', { name: 'Compare the two' }).click();
      await card.getByRole('button', { name: 'Apply today’s rate' }).click();
      await card.getByLabel('Reason').fill('Synthetic: the new rate applies');
      await card.getByRole('button', { name: 'Apply today’s rate' }).click();
      await card.waitFor({ state: 'detached' });
      const now = await call('GET', `/api/sales/${draft.id}`);
      assert.deepEqual([now.status, now.total, now.tax_rate_changed], ['OPEN', '109.00', false]);
      await noSideways(page, 'repriced');
      clean(made);
    } finally { await context.close(); }
  });

  it('an attempt that arrives late stops reading as not recorded as soon as anything else refreshes the sale', async () => {
    const { sale } = await unitSale();
    await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', entries_seen: 0 });
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      let held_;
      await page.route(payUrl(sale.id), onPost((route) => { held_ = route.request().postDataJSON(); return route.abort('connectionfailed'); }));
      await take(page).getByLabel(/^Amount \(to collect/).fill('20.00');
      await press(page);
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Not recorded so far: \$20\.00 Cash/).waitFor();
      await post(`/api/sales/${sale.id}/payments`, held_);
      await page.getByRole('button', { name: 'Confirm payment received' }).first().click();
      await result.getByText(/\(\$20\.00 Cash\)/).waitFor();
      assert.equal(await page.getByText(/Not recorded so far/).count(), 0);
      assert.equal(await payments(sale.id), 2);
      clean(made);
    } finally { await context.close(); }
  });

  it('a lost attempt on a sale whose deposit has since been kept is not told to collect', async () => {
    const { sale } = await unitSale();
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', entries_seen: 0 });
    await post(`/api/payments/${paid.payments[0].id}/verify`, {});
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.route(payUrl(sale.id), onPost(lostRequest));
      await take(page).getByLabel(/^Amount \(to collect/).fill('5.00');
      await press(page);
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Not recorded so far: \$5\.00 Cash/).waitFor();
      await page.unroute(payUrl(sale.id));
      const now = await call('GET', `/api/sales/${sale.id}`);
      await post(`/api/sales/${sale.id}/forfeit`, { client_request_id: id(), entries_seen: now.entry_count, amount: '10.00', reason: 'Synthetic: kept on another device', confirm: true, override_terms: true, customer_agreement: { agreed_on: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), channel: 'PHONE', amount: '10.00', words: 'Synthetic: you may keep this amount' } });
      await page.reload();
      await result.getByText(/Nothing is left to collect on this sale, so do not collect it\./).waitFor();
      assert.equal(await result.getByText(/collect it, then enter it/).count(), 0);
      clean(made);
    } finally { await context.close(); }
  });

  it('a refund or return the server refuses is said beside the list, even though the form is redrawn', async () => {
    const saleId = await completed('100.00', '100.00');
    const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    const { page, context } = made;
    try {
      const result = page.getByRole('region', { name: 'Returns result' });
      await returnOne(page);
      await result.getByText(/Return recorded/).waitFor();
      const now = await call('GET', `/api/sales/${saleId}`);
      const first = now.payments.find((p) => p.kind === 'PAYMENT');
      await post(`/api/payments/${first.id}/refund`, { client_request_id: id(), entries_seen: now.entry_count, amount: '50.00', method: 'CASH', reason: 'Synthetic: handed back on another device', confirm_sent: true });
      await refundAll(page);
      await result.getByText(/Not recorded: \$107\.00 by Cash\..*nothing was recorded/).waitFor();
      await inView(page, result, 'the refusal');
      assert.equal(await rows(saleId, 'REFUND'), 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('"Check what was recorded" settles a refund and a return that could not be checked at once', async () => {
    const saleId = await completed('100.00', '100.00');
    const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    const { page, context } = made;
    try {
      const result = page.getByRole('region', { name: 'Returns result' });
      const returnsUrl = `**/api/sales/${saleId}/returns`;
      const returnCheck = `**/api/sales/${saleId}/returns/outcome*`;
      await page.route(returnsUrl, onPost(lostReply));
      await page.route(returnCheck, lostRequest);
      await returnOne(page);
      const pendingReturn = page.getByRole('region', { name: 'Return not confirmed' });
      await pendingReturn.waitFor();
      await page.unroute(returnCheck);
      await pendingReturn.getByRole('button', { name: 'Check what was recorded' }).click();
      await result.getByText(/It was saved: the return\./).waitFor();
      await page.route(refundUrl, onPost(lostReply));
      await page.route(outcomeUrl(saleId), lostRequest);
      await refundAll(page);
      const pending = page.getByRole('region', { name: 'Refund not confirmed' });
      await pending.waitFor();
      await page.unroute(outcomeUrl(saleId));
      await pending.getByRole('button', { name: 'Check refund status' }).click();
      await result.getByText(/The refund was saved: \$107\.00 by Cash/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('a cost typed for a sold work stays when a different cost is recorded', async () => {
    const saleId = await completed('40.00');
    const { piece } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      await page.getByRole('tab', { name: 'Costs', exact: true }).click();
      await page.getByRole('button', { name: new RegExp(`^Enter cost for .*, sale #${saleId}$`) }).click();
      const line = page.getByTestId('missing-costs').getByTestId('cost-entry');
      await line.getByLabel('Total cost').fill('7.25');
      await page.getByLabel('Piece number').fill(String(piece.unit));
      await page.getByRole('button', { name: 'Open', exact: true }).click();
      const other = page.getByTestId('cost-entry').filter({ hasText: `Cost of piece #${piece.unit}` });
      await other.getByLabel('Total cost').fill('3.00');
      await other.getByLabel('What it is based on').fill('Synthetic supplier receipt');
      await other.getByRole('button', { name: 'Record cost' }).click();
      await page.getByText(`Recorded: Cost of piece #${piece.unit}.`).waitFor();
      assert.equal(await line.getByLabel('Total cost').inputValue(), '7.25');
      clean(made);
    } finally { await context.close(); }
  });

  it('a sale paid in full offers no deposit action', async () => {
    const full = await held([{ line_type: 'CUSTOM', title: `POS14 full ${RUN}`, unit_price: '40.00' }]);
    await post(`/api/sales/${full.id}/payments`, { client_request_id: id(), method: 'CASH', amount: full.money.to_collect, entries_seen: 0 });
    const made = await session(PHONE, { route: `${POS}/sales/${full.id}` });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Confirm payment received' }).click();
      const note = page.getByRole('region', { name: 'Payments result' });
      await note.getByText('Verified: $42.80 Cash.').waitFor();
      await inView(page, note, 'the verification');
      assert.equal(await page.getByRole('button', { name: 'Retain the deposit' }).count(), 0, 'no keeping of a sale paid in full');
      assert.equal(await page.getByText('The customer is not going ahead?').count(), 0);
      clean(made);
    } finally { await context.close(); }
  });

  it('a sale paid in full whose non-refundable terms were agreed late: the owner is asked for their own decision, and can give it', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 late terms ${RUN}`, unit_price: '40.00' }]);
    await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: sale.money.to_collect, entries_seen: 0 });
    await post(`/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: agreed after paying', agreed_on: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), confirm_customer_agreed: true, evidence: 'Synthetic: the customer’s signed note' });
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Confirm payment received' }).click();
      await page.getByText(/^Verified: \$42\.80 Cash\./).waitFor();
      await page.getByText('The customer is not going ahead?').click();
      // The words do not rule out what the button beneath them does.
      await page.getByText(/Complete it, or return the money and cancel it\. .*retaining it is also possible/).waitFor();
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      const form = page.getByRole('form', { name: 'Retain the deposit' });
      await form.getByLabel('Reason for retaining the deposit').fill('Synthetic: the customer did not collect');
      await form.getByLabel('I am retaining this money').check();
      await agreementFor(form, '42.80');
      assert.equal(await form.getByRole('button', { name: /^Retain \$/ }).isDisabled(), true, 'needs the owner’s approval as well');
      await form.getByLabel('The non-refundable terms were recorded after money was paid. I approve retaining this money').check();
      await form.getByRole('button', { name: /^Retain \$/ }).click();
      await page.getByLabel('Deposit retained', { exact: true }).first().waitFor();
      assert.equal(await count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1 AND overrides_terms', [sale.id]), 1);
      clean(made);
    } finally { await context.close(); }
  });

  // ARCH-POS-14 F-14: the terms are changed in a second tab while the keep form is filled in in the first.
  it('a keep form left open while the terms change in another tab records nothing and asks for the confirmations again', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 two tabs ${RUN}`, unit_price: '93.46' }]);
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '30.00', entries_seen: 0 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    const kept = () => count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]);
    const made = await session(DESKTOP, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.getByText('The customer is not going ahead?').click();
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      const form = page.getByRole('form', { name: 'Retain the deposit' });
      await form.getByLabel('Reason for retaining the deposit').fill('Synthetic: the customer did not collect');
      await agreementFor(form, '30.00');
      const mine = form.getByLabel('No deposit terms are recorded for this sale. I approve retaining this money');
      await mine.check();
      await form.getByLabel('I am retaining this money').check();

      const second = await context.newPage();
      await goto(second, `${POS}/sales/${sale.id}`);
      await second.getByText('The customer is not going ahead?').click();
      await second.getByRole('button', { name: 'Record what the customer was told' }).click();
      await second.getByLabel('What did the customer agree to, and how was it agreed?').fill('Synthetic: told by telephone that it is refundable');
      await second.getByLabel('The customer agreed to this').check();
      await second.getByRole('button', { name: 'Save' }).click();
      await second.getByRole('button', { name: 'Change what the customer was told' }).waitFor();
      await second.close();

      await form.getByRole('button', { name: /^Retain \$/ }).click();
      await form.getByText('This sale changed while the entry was being made, so nothing was recorded.', { exact: false }).waitFor();
      assert.equal(await kept(), 0);
      const override = form.getByLabel('This deposit is recorded as refundable. I approve retaining this money despite those terms');
      await override.waitFor();
      assert.deepEqual([await override.isChecked(), await form.getByLabel('I am retaining this money').isChecked()], [false, false]);
      assert.equal(await form.getByRole('button', { name: /^Retain \$/ }).isDisabled(), true);

      await shot(page, 'POS14', '1440-f14-keep-refused-after-terms-changed');

      await override.check();
      await form.getByLabel('I am retaining this money').check();
      await form.getByRole('button', { name: /^Retain \$/ }).click();
      await page.getByLabel('Deposit retained', { exact: true }).first().waitFor();
      await page.getByText('recorded as refundable; retained on the owner’s approval, despite those terms', { exact: false }).waitFor();
      assert.equal(await kept(), 1);
    } finally { await context.close(); }
  });

  it('a payment of a sale once paid in full is voided only with the confirmation and what shows nothing arrived (60.00 + 40.00)', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 sixty forty ${RUN}`, unit_price: '93.46' }]);
    assert.equal(sale.total, '100.00');
    const taken = [];
    for (const [seen, amount] of ['60.00', '40.00'].entries()) {
      const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount, entries_seen: seen * 2 }); // each payment and its confirmation are entries
      taken.push(paid.payments.at(-1).id);
      await post(`/api/payments/${taken.at(-1)}/verify`, {});
    }
    // Sent directly, with only a reason: refused for either part, and nothing changes.
    for (const payment of taken) {
      const r = await fetch(`${BACK}/api/payments/${payment}/void`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'Synthetic: by mistake' }) });
      assert.deepEqual([r.status, (await r.json()).code], [400, 'CONFIRM_NO_MONEY_MOVED']);
    }
    const seller = await session(PHONE, { who: 'staff', route: `${POS}/sales/${sale.id}` });
    try {
      await seller.page.getByRole('region', { name: 'Payments', exact: true }).waitFor();
      assert.equal(await seller.page.getByRole('button', { name: /^Void/ }).count(), 0, 'staff are offered no void of a verified payment');
      clean(seller);
    } finally { await seller.context.close(); }
    for (const width of [PHONE, DESKTOP]) {
      const made = await session(width, { route: `${POS}/sales/${sale.id}` });
      const { page, context } = made;
      try {
        await page.getByRole('button', { name: `Void: no money was received: $40.00 Cash, payment #${taken[1]}` }).click();
        await page.getByText(/This sale was paid in full, so voiding the entry also requires evidence that no money arrived/).first().waitFor();
        const form = page.locator('form.pos-ask');
        await form.getByLabel('What was wrong with this entry?').fill('Synthetic: entered twice');
        await form.getByRole('button', { name: 'Void this payment' }).click();
        assert.equal(await count("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND status = 'VOID'", [sale.id]), 0, 'the form is not sent without them');
        await form.getByLabel(/^What shows that no money was received/).fill('Synthetic: the till count shows nothing extra');
        await form.getByRole('button', { name: 'Void this payment' }).click();
        assert.equal(await count("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND status = 'VOID'", [sale.id]), 0, 'nor without the confirmation');
        await noSideways(page, `void form at ${width}`);
        await shot(page, 'POS14', `${width < 600 ? 'phone' : 'desktop'}-40-void-paid-in-full`);
        if (width === DESKTOP) {
          await form.getByLabel('I confirm that no money was actually received for this payment').check();
          await form.getByRole('button', { name: 'Void this payment' }).click();
          await page.getByText('Voided: the entry of $40.00 Cash. No money moved.').waitFor();
          // What is left is a part payment: the owner's own exception is offered again.
          await page.getByText('The customer is not going ahead?').waitFor();
          assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'PAYMENT_VOIDED' AND details->>'sale_was_paid_in_full' = 'true'", [sale.id]), 1);
          await shot(page, 'POS14', 'desktop-41-voided-with-evidence');
        }
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('terms agreed after payment with nothing on record that shows it: retaining asks for the customer’s agreement', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 dated payment ${RUN}`, unit_price: '40.00' }]);
    await post(`/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' });
    const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', received_date: yesterday, entries_seen: 1 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.getByText(/Refund due to the customer if this sale is cancelled: \$10\.00/).waitFor();
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      const form = page.getByRole('form', { name: 'Retain the deposit' });
      await form.getByLabel('Reason for retaining the deposit').fill('Synthetic: the customer did not collect');
      await form.getByLabel('The non-refundable terms were recorded after money was paid. I approve retaining this money').check();
      await form.getByLabel('I am retaining this money').check();
      await form.getByRole('button', { name: /^Retain \$/ }).click();
      assert.equal(await form.getByLabel('Date the customer agreed').evaluate((e) => e.validity.valueMissing), true, 'the browser asks for the agreement');
      assert.equal(await count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]), 0);
      await agreementFor(form, '10.00');
      await noSideways(page, 'keep form with the customer’s agreement');
      await shot(page, 'POS14', 'phone-42-retain-needs-agreement');
      await form.getByRole('button', { name: /^Retain \$/ }).click();
      await page.getByLabel('Deposit retained', { exact: true }).first().waitFor();
      await page.getByText(/The customer agreed to \$10\.00 on /).waitFor();
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_KEPT' AND details->'customer_agreement' IS NOT NULL", [sale.id]), 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('a part payment with nothing saying it is non-refundable is retained only with a reason, the customer’s agreement and the owner’s approval (phone and desktop)', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 untold part ${RUN}`, unit_price: '40.00' }]);
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', entries_seen: 0 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    const kept = () => count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]);
    for (const width of [PHONE, DESKTOP]) {
      const made = await session(width, { route: `${POS}/sales/${sale.id}` });
      const { page, context } = made;
      try {
        await page.getByText('The customer is not going ahead?').click();
        await page.getByRole('button', { name: 'Retain the deposit' }).click();
        const form = page.getByRole('form', { name: 'Retain the deposit' });
        await form.getByText(/Needed because non-refundable terms were not agreed before payment\. Without it, \$10\.00 is due back/).waitFor();
        await form.getByLabel('Reason for retaining the deposit').fill('Synthetic: the customer is not going ahead');
        await form.getByLabel('I am retaining this money').check();
        const submit = form.getByRole('button', { name: /^Retain \$/ });
        assert.equal(await submit.isDisabled(), true, 'needs the owner’s own decision');
        await form.getByLabel(/I approve retaining this money/).check();
        await submit.click();
        assert.equal(await form.getByLabel('Date the customer agreed').evaluate((e) => e.validity.valueMissing), true, 'the browser asks for the agreement');
        assert.equal(await kept(), 0, 'the form is not sent without it');
        // An agreement to another amount is not an agreement to this one.
        await agreementFor(form, '9.00');
        await submit.click();
        await form.getByText('The customer agreed to $9.00, and $10.00 would be retained.', { exact: false }).waitFor();
        assert.equal(await kept(), 0);
        await agreementFor(form, '10.00');
        await noSideways(page, `keep form at ${width}`);
        await shot(page, 'POS14', `${width < 600 ? 'phone' : 'desktop'}-44-retain-part-payment-needs-agreement`);
        if (width === DESKTOP) {
          await submit.click();
          await page.getByLabel('Deposit retained', { exact: true }).first().waitFor();
          assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'DEPOSIT_KEPT' AND details->'customer_agreement' IS NOT NULL", [sale.id]), 1);
          await shot(page, 'POS14', 'desktop-45-part-payment-retained');
          await page.getByRole('button', { name: 'Show history' }).click();
          await page.getByText(/Their words: “Synthetic: you may keep this amount”/).first().waitFor();
        }
        clean(made);
      } finally { await context.close(); }
    }
    assert.equal(await kept(), 1);
  });

  it('the owner can say on screen that a mistyped part payment never arrived', async () => {
    const sale = await held([{ line_type: 'CUSTOM', title: `POS14 mistyped ${RUN}`, unit_price: '40.00' }]);
    await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', entries_seen: 0 });
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: /^Void payment: \$10\.00 Cash/ }).click();
      const form = page.locator('form.pos-ask');
      await form.getByLabel('What was wrong with this entry?').fill('Synthetic: the wrong amount was typed');
      await form.getByLabel(/^If no money arrived at all/).fill('Synthetic: the till count shows nothing extra');
      await form.getByLabel(/No money arrived: do not count this as paid/).check();
      await noSideways(page, 'void form with the optional boxes');
      await shot(page, 'POS14', 'phone-43-void-part-payment-never-arrived');
      await form.getByRole('button', { name: 'Void this entry' }).click();
      await page.getByText('Voided: the entry of $10.00 Cash. No money moved.').waitFor();
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'PAYMENT_VOIDED' AND details->>'confirmed_no_money_moved' = 'true'", [sale.id]), 1);
      clean(made);
    } finally { await context.close(); }
  });

  it('the cost of a shipment opens under its own row, first, middle and last, and unsaved figures are not dropped silently', async () => {
    for (let i = 0; i < 8; i += 1) {
      const art = await work();
      const shipment = await post('/api/admin/shipments', { reference_number: `P14-${i}-${RUN}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' });
      await post(`/api/admin/shipments/${shipment.id}/items`, { artwork_id: art.id, quantity: 1 });
      for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) {
        await call('PATCH', `/api/admin/shipments/${shipment.id}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) });
      }
      const view = await call('GET', `/api/admin/shipments/${shipment.id}/costing`);
      await call('PUT', `/api/admin/shipments/${shipment.id}/costing/lines/${view.lines[0].shipment_item_id}`, { ...view.lines[0], purchase_unit_cost: '830.00', version: view.lines[0].version });
      shipments.push(`P14-${i}-${RUN}`);
    }
    for (const width of [PHONE, DESKTOP]) {
      const made = await session(width, { route: `${POS}/finance` });
      const { page, context } = made;
      try {
        await page.getByRole('tab', { name: 'Costs', exact: true }).click();
        const list = page.getByRole('button', { name: /^Costs for P14-/ });
        await list.first().waitFor();
        const names = await list.evaluateAll((all) => all.map((b) => b.getAttribute('aria-label').replace('Costs for ', '')));
        assert.ok(names.length >= 8, 'a long list');
        for (const reference of [names[0], names[Math.floor(names.length / 2)], names[names.length - 1]]) {
          await page.getByRole('button', { name: `Costs for ${reference}`, exact: true }).click();
          const heading = page.getByRole('heading', { name: `${reference}: costs` });
          await inView(page, heading, `the costs of ${reference}`);
          const row = page.locator('li', { has: page.getByRole('button', { name: `Close costs for ${reference}`, exact: true }) });
          assert.equal(await row.getByTestId('shipment-costs').count(), 1, 'under its own row');
          if (reference === names[names.length - 1]) await shot(page, 'POS14', `${width}-ux04-costs`);
          await page.getByRole('button', { name: 'Close these costs' }).click();
          assert.equal(await focusedLabel(page), `Costs for ${reference}`, 'focus returns to the row');
        }
        // Something typed and not recorded: the question is asked, and "no" keeps it.
        await page.getByRole('button', { name: `Costs for ${names[0]}`, exact: true }).click();
        await page.getByLabel('Every cost of this shipment is recorded').check();
        let asked = '';
        page.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
        await page.getByRole('button', { name: `Costs for ${names[1]}`, exact: true }).click();
        await page.waitForTimeout(300);
        assert.match(asked, /not recorded yet/);
        assert.equal(await page.getByRole('heading', { name: `${names[0]}: costs` }).count(), 1);
        await noSideways(page, 'costs');
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('on a phone the shipment tables show every column of a row, with its name, and nothing off to the side', async () => {
    const art = await work();
    const shipment = await post('/api/admin/shipments', { reference_number: `P14-T-${RUN}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' });
    await post(`/api/admin/shipments/${shipment.id}/items`, { artwork_id: art.id, quantity: 1 });
    await call('PATCH', `/api/admin/shipments/${shipment.id}`, { status: 'READY_TO_SHIP' });
    for (const width of [PHONE, NARROW]) {
      const made = await session(width, { route: `/ckk-secure-admin/shipments/${shipment.id}` });
      const { page, context } = made;
      try {
        await page.locator('.asd-table td').first().waitFor();
        const wraps = await page.locator('.asd-table-wrap').evaluateAll((all) => all.map((el) => el.scrollWidth - el.clientWidth));
        assert.ok(wraps.length >= 1 && wraps.every((hidden) => hidden <= 1), `hidden to the side: ${wraps}`);
        assert.equal(await page.locator('.asd-table tbody td:first-child').first().getAttribute('data-label'), 'Item ID');
        const bare = await page.locator('.asd-table td[data-label]:not([data-label=""])').evaluateAll((all) => all.filter((el) => !el.textContent.trim() && !el.firstElementChild).length);
        assert.equal(bare, 0, 'no column name is printed beside nothing');
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('delivery is shown once, inside gross sales, so the worksheet column adds up', async () => {
    // The worksheet counts Georgia sales only.
    const georgia = await post('/api/admin/tax/locations', { name: `POS14 synthetic Georgia ${RUN}`, kind: 'VENUE', state: 'GA', county_code: '121', delivery_taxable: true });
    await post(`/api/admin/tax/locations/${georgia.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented for testing' });
    const draft = await post('/api/sales', { client_request_id: id(), channel: 'EXHIBITION', tax_location_id: georgia.id, ship_to: { state: 'GA', postal: '30301' },
      lines: [{ line_type: 'CUSTOM', title: `POS14 synthetic delivered ${RUN}`, unit_price: '30.00' }, { line_type: 'DELIVERY', title: 'Delivery', unit_price: '12.00' }] });
    const sale = await post(`/api/sales/${draft.id}/hold`, {});
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: sale.money.to_collect, entries_seen: 0 });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    await post(`/api/sales/${sale.id}/complete`, {});
    const made = await session(PHONE, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      await page.getByRole('tab', { name: 'Tax', exact: true }).click();
      // The worksheet opens on last month; this sale is in the current one.
      const month = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7);
      await page.getByLabel('First month').fill(month);
      await page.getByLabel('Last month').fill(month);
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      const sheet = page.getByTestId('tax-worksheet');
      await sheet.getByText(/Of which delivery charges: \$12\.00 \(already in this figure\)/).waitFor();
      assert.equal(await sheet.getByText('Delivery charges included').count(), 0, 'not a row of its own in the column');
      await noSideways(page, 'tax worksheet');
      clean(made);
    } finally { await context.close(); }
  });

  it('a keyboard user can see where they are on the sale, sales and sales tax screens', async () => {
    for (const route of [POS, `${POS}/sales`, '/ckk-secure-admin/sales-tax']) {
      const made = await session(DESKTOP, { route });
      const { page, context } = made;
      try {
        await page.getByRole('heading').first().waitFor();
        await page.waitForLoadState('networkidle');
        const rings = [];
        for (let i = 0; i < 10; i += 1) {
          await page.keyboard.press('Tab');
          rings.push(await page.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return el === document.body ? null : { el: `${el.tagName} ${el.textContent.trim().slice(0, 20)}`, style: s.outlineStyle, width: parseFloat(s.outlineWidth) }; }));
        }
        const without = rings.filter((r) => r && (r.style === 'none' || r.width < 2));
        assert.deepEqual(without, [], route);
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('profit is not stated while a cost is missing: the coverage comes first and no margin is shown', async () => {
    await completed('75.00');
    await post('/api/admin/finance/expenses', { client_request_id: id(), nature: 'OPERATING', category: 'PACKAGING', currency: 'INR', amount: '900.00', expense_date: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), description: `Synthetic rupee packing ${RUN}` });
    for (const width of [PHONE, DESKTOP]) {
      const made = await session(width, { route: `${POS}/finance` });
      const { page, context } = made;
      try {
        const summary = page.getByTestId('profit-summary');
        await summary.waitFor();
        const text = await summary.innerText();
        assert.ok(text.startsWith('Profit unavailable until missing costs are recorded.'), text.slice(0, 80));
        assert.match(text, /\d+ of \d+ sold items? (has|have) no cost: \$[\d,.]+ of \$[\d,.]+ net sales have no cost taken off\./);
        const marginOf = await summary.locator('dt', { hasText: /^Gross margin/ }).locator('xpath=following-sibling::dd[1]').innerText();
        assert.ok(['Not shown', 'Unavailable'].includes(marginOf), `a margin is stated: ${marginOf}`);
        assert.doesNotMatch(text, /Margin on sales with a known cost|100%/);
        await page.getByRole('tab', { name: 'Books', exact: true }).click();
        await page.getByText('Profit unavailable until missing costs are recorded.').waitFor();
        // What is left out is said beside the figure, and an amount nobody knows is not shown as $0.00.
        await page.getByText(/rupee expenses? without an exchange rate (is|are) not in it/).waitFor();
        const spent = page.locator('dt', { hasText: /^(Known o|O)perating expenses/ }).locator('xpath=following-sibling::dd[1]');
        await spent.waitFor();
        const known = await page.getByText(/^Known operating expenses/).count();
        // Called "known" only beside a known amount; with nothing known the row reads Unknown.
        assert.equal((await spent.innerText()).trim() === 'Unknown', known === 0, 'the label and the figure disagree');
        await noSideways(page, 'books');
        clean(made);
      } finally { await context.close(); }
    }
  });

  // ── Sign-in, redirects and addresses ──────────────────────────────────────────────────────────────────────────

  it('an unreachable server is not an invalid sign-in: nothing protected is shown, and trying again recovers', async () => {
    for (const fail of [lostRequest, serverError]) {
      const made = await session(PHONE);
      const { page, context } = made;
      try {
        const asked = [];
        page.on('request', (r) => { if (/\/api\/(sales|admin)\b/.test(r.url())) asked.push(r.url()); });
        await page.route('**/api/auth/verify', fail);
        await goto(page, POS);
        await page.getByRole('heading', { name: 'Cannot check your sign-in' }).waitFor();
        assert.equal(await page.getByRole('navigation').getByRole('link', { name: 'New sale' }).count(), 0);
        assert.equal(await page.getByRole('searchbox').count(), 0);
        assert.deepEqual(asked, [], 'nothing protected is asked for while the sign-in is unverified');
        assert.ok(await page.evaluate(() => localStorage.getItem('authToken')), 'still signed in on the device');
        await shot(page, 'POS14', `390-ux16-${fail === lostRequest ? 'offline' : 'server-error'}`);
        await page.getByRole('button', { name: 'Try again' }).click();
        await page.getByRole('heading', { name: 'Cannot check your sign-in' }).waitFor();
        await page.unroute('**/api/auth/verify');
        await page.getByRole('button', { name: 'Try again' }).click();
        await page.getByRole('searchbox', { name: 'Find artwork' }).waitFor();
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('a refused sign-in ends; sign out works while unverified; a seller is told why they were moved', async () => {
    const refused = await session(PHONE);
    try {
      await refused.page.evaluate(() => localStorage.setItem('authToken', 'not-a-token'));
      await goto(refused.page, POS);
      await refused.page.getByLabel(/password/i).waitFor();
      assert.equal(await refused.page.evaluate(() => localStorage.getItem('authToken')), null);
    } finally { await refused.context.close(); }

    const out = await session(PHONE);
    try {
      await out.page.route('**/api/auth/verify', lostRequest);
      await goto(out.page, `${ADMIN}/dashboard`);
      await out.page.getByRole('button', { name: 'Sign out' }).click();
      await out.page.getByLabel(/password/i).waitFor();
      assert.equal(await out.page.evaluate(() => localStorage.getItem('authToken')), null);
    } finally { await out.context.close(); }

    for (const route of [`${ADMIN}/dashboard`, `${POS}/finance`]) {
      const seller = await session(PHONE, { who: 'staff' });
      try {
        const asked = [];
        seller.page.on('request', (r) => { if (/\/api\/admin\//.test(r.url())) asked.push(r.url()); });
        await goto(seller.page, route);
        await seller.page.getByText('That screen is for the owner only, so you are on this one instead.').waitFor();
        assert.deepEqual(asked, [], `nothing of the owner’s is asked for from ${route}`);
      } finally { await seller.context.close(); }
    }
  });

  it('a missing sale leads back to the list, and an unknown administration address says so', async () => {
    const made = await session(PHONE, { route: `${POS}/sales/99999999` });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Try again' }).waitFor();
      await page.getByRole('link', { name: 'Back to sales' }).click();
      await page.getByRole('heading', { name: 'Sales' }).waitFor();
      for (const [route, back] of [[`${ADMIN}/no-such-page`, 'Back to the dashboard'], [`${POS}/no/such/page`, 'Back to the dashboard']]) {
        await goto(page, route);
        await page.getByRole('heading', { name: 'Page not found' }).waitFor();
        await page.getByRole('link', { name: back }).waitFor();
      }
    } finally { await context.close(); }
    const stranger = await session(PHONE, { who: null, route: `${ADMIN}/no-such-page` });
    try {
      await stranger.page.getByRole('link', { name: 'Sign in' }).waitFor();
    } finally { await stranger.context.close(); }
  });

  // ── Repaired coverage: a mapping cleared, a filing withdrawn, a tax payment reversed ──────────────────────────

  it('a required column that is cleared blocks the preview and any approval; changing a column discards the preview', async () => {
    const made = await session(DESKTOP, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      await page.getByRole('tab', { name: 'Bank', exact: true }).click();
      await page.getByRole('tab', { name: 'Import', exact: true }).click();
      const file = page.getByTestId('import-file');
      await file.getByLabel('Statement from').selectOption('BANK');
      const known = file.getByLabel('Account', { exact: true });
      await page.waitForTimeout(600);
      if (await known.count()) await known.selectOption('new');
      await file.getByLabel('Account name').fill(ACCOUNT_NAME);
      await file.getByLabel(/Last 4 digits/).fill('9014');
      await file.getByLabel('CSV file').setInputFiles({ name: 'synthetic-pos14.csv', mimeType: 'text/csv', buffer: Buffer.from(`Date,Description,Amount\r\n${today},POS14 synthetic line ${TAG},12.34\r\n`, 'utf8') });
      await file.getByRole('button', { name: 'Load CSV file' }).click();
      const columns = page.getByTestId('import-columns');
      await columns.waitFor();
      const description = columns.getByLabel('Description', { exact: true });
      await description.selectOption('');
      assert.equal(await description.inputValue(), '', 'the required column is empty');
      await columns.getByRole('button', { name: 'Preview' }).click();
      await page.waitForTimeout(800);
      assert.equal(await page.getByTestId('import-preview').count(), 0, 'no preview');
      assert.equal(await page.getByRole('button', { name: /^Approve/ }).count(), 0, 'nothing to approve');
      assert.equal(await description.getAttribute('aria-invalid'), 'true');
      await shot(page, 'POS14', '1440-ux03-mapping-cleared');
      await description.selectOption('Description');
      await columns.getByRole('button', { name: 'Preview' }).click();
      const preview = page.getByTestId('import-preview');
      await inView(page, preview.getByRole('heading').first(), 'the preview heading');
      await columns.getByLabel('Amount', { exact: true }).selectOption('');
      assert.equal(await page.getByRole('button', { name: /^Approve/ }).count(), 0, 'a changed column discards the preview');
      assert.equal(await count('SELECT count(*)::int AS n FROM bank_transactions WHERE description = $1', [`POS14 synthetic line ${TAG}`]), 0);
      clean(made);
    } finally { await context.close(); }
  });

  it('a tax payment typed by mistake is reversed and the filing record withdrawn, both through the screen', async () => {
    const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 11, 1)).toISOString().slice(0, 7);
    const made = await session(DESKTOP, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      await page.getByRole('tab', { name: 'Tax', exact: true }).click();
      await page.getByLabel('First month').fill(first);
      await page.getByLabel('Last month').fill(first);
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      const filing = page.getByTestId('tax-filing');
      await filing.getByRole('button', { name: 'Record the return you filed' }).click();
      await filing.getByLabel('Amount due on the return ($)').fill('5.00');
      await filing.getByLabel('Filing confirmation number').fill(`SYN14-${RUN}`);
      await filing.getByLabel(/I confirm this return has been filed/).check();
      await filing.getByRole('button', { name: 'Record the filing' }).click();
      await filing.getByText('The filing is recorded with today’s worksheet.').waitFor();
      await filing.getByLabel('Paid for this period ($)').fill('5.00');
      await filing.getByLabel('Payment confirmation number').fill(`SYN14-PAY-${RUN}`);
      await filing.getByRole('button', { name: 'Record the payment' }).click();
      await filing.getByText('The payment is recorded.').waitFor();
      await filing.getByRole('button', { name: 'Reverse payment record' }).last().click();
      await filing.getByLabel('Reason for reversing the payment record').fill('Synthetic: typed for the test');
      await filing.getByRole('button', { name: 'Reverse payment record' }).click();
      await filing.getByText('Tax payment record reversed. No money has moved.').waitFor();
      assert.equal(await count('SELECT count(*)::int AS n FROM tax_payments WHERE reference = $1 AND reversed_at IS NOT NULL', [`SYN14-PAY-${RUN}`]), 1);
      await filing.getByRole('button', { name: 'This record is a mistake (revision 1)' }).click();
      await filing.getByLabel('Reason for withdrawing this record').fill('Synthetic: recorded for the test');
      await filing.getByRole('button', { name: 'Withdraw the record' }).click();
      await filing.getByRole('button', { name: 'Record the return you filed' }).waitFor();
      assert.equal(await count('SELECT count(*)::int AS n FROM tax_filings WHERE confirmation_reference = $1 AND withdrawn_at IS NOT NULL', [`SYN14-${RUN}`]), 1);
      await shot(page, 'POS14', '1440-filing-withdrawn');
      clean(made);
    } finally { await context.close(); }
  });

  it('money put in by the owner is matched to the deposit and changes no sales, expense or profit figure', async () => {
    const range = `from=${today.slice(0, 7)}-01&to=${today}`;
    const before_ = await call('GET', `/api/admin/finance/report?${range}`);
    const made = await session(PHONE, { route: `${POS}/finance` });
    const { page, context } = made;
    try {
      await page.getByRole('tab', { name: 'Expenses', exact: true }).click();
      const form = page.getByTestId('expense-form');
      const type = form.getByLabel('Transaction type');
      // There and back again: no category or "paid from" is carried across.
      await type.selectOption('OPERATING');
      await form.getByLabel('Category').selectOption('PAYMENT_PROCESSING');
      await form.getByLabel(/This charge is not on any payment/).check();
      await form.getByLabel('Paid from').selectOption('OWNER_PERSONAL');
      await type.selectOption('OWNER_FUNDING');
      assert.equal(await form.getByLabel('Paid from').count(), 0);
      assert.equal(await form.getByLabel('Category').count(), 0);
      await form.getByLabel('Date put in').fill(today);
      await form.getByLabel('Amount').fill('61.37');
      await form.getByLabel('Description').fill(`Synthetic owner money ${RUN}`);
      await form.getByLabel('Who put it in').fill('Synthetic owner');
      await shot(page, 'POS14', '390-e-owner-money-form');
      await form.getByRole('button', { name: 'Record', exact: true }).click();
      await form.getByText(`Recorded. Owner contribution, $61.37 on ${inWords(today)}.`).waitFor();
      await page.getByText(/money coming in/).first().waitFor();
      const { rows: [entry] } = await pool.query('SELECT id, nature, category, paid_from FROM finance_entries WHERE description = $1', [`Synthetic owner money ${RUN}`]);
      assert.deepEqual([entry.nature, entry.category, entry.paid_from], ['OWNER_FUNDING', null, 'BUSINESS']);
      const after_ = await call('GET', `/api/admin/finance/report?${range}`);
      assert.deepEqual([after_.sales, after_.operating], [before_.sales, before_.operating]);
      // The deposit on a statement is matched to it.
      const upload = { source: 'BANK', account: 'Synthetic owner money account', account_last4: '9015', new_account: true,
        content: `Date,Description,Amount\n${today},Synthetic owner deposit ${TAG},61.37\n`, mapping: { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'YMD' } };
      const seen = await post('/api/admin/finance/bank/imports/preview', upload);
      await post('/api/admin/finance/bank/imports', { ...upload, client_request_id: id(), expected_hash: seen.hash });
      const { rows: [line] } = await pool.query('SELECT id FROM bank_transactions WHERE description = $1', [`Synthetic owner deposit ${TAG}`]);
      const match = { kind: 'RECORDS', lines: [{ id: line.id }], payments: [], expenses: [{ id: entry.id }] };
      const shown = await post('/api/admin/finance/bank/matches/preview', match);
      await post('/api/admin/finance/bank/matches', { ...match, client_request_id: id(), expected_hash: shown.hash });
      const final = await call('GET', `/api/admin/finance/report?${range}`);
      assert.deepEqual([final.sales, final.operating], [before_.sales, before_.operating]);
      clean(made);
    } finally { await context.close(); }
  });

  it('the required mark is never broken mid-word, and links in the finance report look like links', async () => {
    const made = await session(NARROW, { route: '/ckk-secure-admin/sales-tax' });
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Add location' }).click();
      await page.getByRole('form', { name: 'Tax location' }).waitFor();
      const marks = await page.evaluate(() => [...document.querySelectorAll('.sales-tax-page label')]
        .filter((l) => l.offsetParent && l.querySelector(':scope > :required'))
        .map((l) => { const mark = getComputedStyle(l, '::after'); return { label: l.textContent.trim().slice(0, 30), said: mark.content.startsWith('"(required)"'), whole: mark.whiteSpace === 'nowrap' }; }));
      assert.ok(marks.length > 0, 'no required field was looked at');
      assert.deepEqual(marks.filter((m) => !m.said || !m.whole), []);
      await noSideways(page, 'sales tax form at 320');
      // The note with links is supplied here: what earlier files left behind decides whether the real report has one.
      await page.route('**/api/admin/finance/report*', async (route) => {
        const response = await route.fetch();
        const json = await response.json();
        json.operating.payments_without_fee.push({ payment_id: 0, sale_id: 1, method: 'CHASE', amount: '1.00', paid_on: '2026-01-01' });
        // A plain link inside a list, which the site's own style would show as ordinary text.
        json.open_items.reopened_sales.push({ sale_id: 2, status: 'OPEN', sale_date: '2026-01-01', total: '1.00', tax_total: '0.00' });
        await route.fulfill({ response, json });
      });
      await goto(page, `${POS}/finance`);
      await page.getByTestId('profit-summary').waitFor();
      const links = await page.evaluate(() => [...document.querySelectorAll('.pos-page li a, .pos-page li button.pos-link')]
        .map((a) => ({ text: a.textContent.trim(), line: getComputedStyle(a).textDecorationLine })));
      assert.ok(links.some((l) => l.text === 'sale #1'), 'the sale link was not looked at');
      assert.ok(links.some((l) => l.text === 'Sale #2'), 'the reopened sale link was not looked at');
      assert.ok(links.some((l) => l.text === 'Owner screen'), 'the Owner screen link was not looked at');
      assert.deepEqual(links.filter((l) => l.line !== 'underline'), []);
    } finally { await context.close(); }
  });
});
