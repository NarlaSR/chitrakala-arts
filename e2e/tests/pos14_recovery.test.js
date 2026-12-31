// ARCH-POS-14: a payment, refund, return or kept deposit that got no answer, on the real screens: a reload, a closed
// browser, a late arrival, a second tab and a second sending. Its own file, so that each stays within the time allowed.
'use strict';
// Every price, person and reference here is invented. Disposable environment only: sales records cannot be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');

const jwt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'jsonwebtoken'));
const ADMIN = '/ckk-secure-admin';
const POS = `${ADMIN}/pos`;
const RUN = `${process.pid}-${Date.now()}`;
const STAFF = { id: `e2e-pos14-${RUN}`, username: `e2e-pos14-seller-${RUN}` };
const STOP = 'Do not charge the customer again.';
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

describe('ARCH-POS-14 recovery of unanswered money entries', () => {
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
  const id = () => `pos14rec-${RUN}-${n++}`;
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

  // ── Refunds, returns and kept deposits that got no answer are remembered on the device ─────────────────────────

  const storedAttempts = (page) => page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => /^pos(Pending|Unconfirmed)/.test(k))));
  // Nothing about the customer, no reason or note, no bank reference: only what is needed to ask again.
  async function onlyWhatIsNeeded(page, ...never) {
    const kept = await storedAttempts(page);
    for (const [key, text] of Object.entries(kept)) {
      const value = JSON.parse(text);
      const allowed = ['requestId', 'seen', 'sends', 'tried', 'amount', ...(key.startsWith('posUnconfirmed') ? ['method', 'chase_channel', 'ref'] : ['kind', 'method'])];
      assert.deepEqual([value, ...value.tried].flatMap((v) => Object.keys(v)).filter((k) => !allowed.includes(k)), [], key);
      for (const secret of never) assert.equal(text.includes(secret), false, `${key} holds ${secret}`);
    }
    return Object.keys(kept);
  }
  // The browser is closed: everything in memory goes; only what was written to the device comes back.
  async function reopened(made, route) {
    const disk = await made.page.evaluate(() => Object.entries(localStorage));
    await made.context.close();
    const next = await session(PHONE, { route: ADMIN });
    await next.page.evaluate((items) => items.forEach(([k, v]) => localStorage.setItem(k, v)), disk);
    await goto(next.page, route);
    return next;
  }
  // The request leaves the screen but is not delivered yet; `deliver` brings it to the server later, unchanged.
  async function delayed(page, url) {
    const held = [];
    await page.route(url, onPost((route) => { held.push({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() }); return route.abort('connectionfailed'); }));
    return {
      held,
      async deliver() {
        const [sent] = held;
        const r = await fetch(`${BACK}${sent.path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(sent.body) });
        return { status: r.status, body: await r.json() };
      },
    };
  }
  const returnsOf = (saleId) => count('SELECT count(*)::int AS n FROM sale_returns WHERE sale_id = $1', [saleId]);
  const returnsUrl = (saleId) => `**/api/sales/${saleId}/returns`;
  const returnCheck = (saleId) => `**/api/sales/${saleId}/returns/outcome*`;
  async function returnedSale() {
    const saleId = await completed('100.00', '100.00');
    await post(`/api/sales/${saleId}/returns`, { client_request_id: id(), kind: 'RETURN', returned_on: today, reason: 'Synthetic: changed their mind', entries_seen: 2,
      items: [{ line_id: (await call('GET', `/api/sales/${saleId}`)).lines[0].id, quantity: 1 }] });
    return saleId;
  }

  it('a refund with no answer and no check is remembered through a reload and a closed browser, then found once; the next equal one is another', async () => {
    const saleId = await returnedSale();
    const route = `${POS}/sales/${saleId}`;
    let made = await session(PHONE, { route });
    try {
      let { page } = made;
      await page.route(refundUrl, onPost(lostReply));
      await page.route(outcomeUrl(saleId), lostRequest);
      await refundAll(page);
      await page.getByRole('region', { name: 'Refund not confirmed' }).waitFor();
      assert.deepEqual(await onlyWhatIsNeeded(page, 'Synthetic', 'handed back'), [`posPending:${saleId}:refund`]);

      await page.reload({ waitUntil: 'networkidle' });
      let unknown = page.getByRole('region', { name: 'Refund not confirmed' });
      await unknown.getByText(/whether the refund of \$107\.00 by Cash was saved/).waitFor();
      await inView(page, unknown.getByText('Do not send the refund again.'), 'the warning after a reload');
      assert.equal(await page.getByRole('form', { name: 'Record a refund' }).count(), 0, 'it is not offered again while unknown');
      await shot(page, 'POS14', `${PHONE}-refund-unknown-after-reload`);

      made = await reopened(made, route);
      page = made.page;
      await page.getByRole('region', { name: 'Returns result' }).getByText(/The refund was saved: \$107\.00 by Cash/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 1);
      assert.deepEqual(await storedAttempts(page), {});
      // A second, equal return and refund afterwards are real ones.
      await returnOne(page);
      await page.getByRole('region', { name: 'Returns result' }).getByText(/\$107\.00 is now owed/).waitFor();
      await refundAll(page);
      await page.getByRole('region', { name: 'Returns result' }).getByText(/Refund recorded and verified: \$107\.00/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 2);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await made.context.close(); }
  });

  it('a refund still on its way after the browser is closed is saved once, whether it or the retry arrives first', async () => {
    for (const order of ['the delayed request first', 'the retry first', 'other figures after it landed']) {
      const saleId = await returnedSale();
      const route = `${POS}/sales/${saleId}`;
      let made = await session(PHONE, { route });
      try {
        const slow = await delayed(made.page, refundUrl);
        await refundAll(made.page);
        await made.page.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded so far: \$107\.00 by Cash/).waitFor();
        const [first] = Object.values(await storedAttempts(made.page)).map((v) => JSON.parse(v));
        assert.equal(first.requestId, slow.held[0].body.client_request_id);
        made = await reopened(made, route);
        const { page } = made;
        const result = page.getByRole('region', { name: 'Returns result' });
        await result.getByText(/Not recorded so far: \$107\.00 by Cash/).waitFor();
        await inView(page, result.getByText('Do not send the refund again.'), 'the warning after the browser was closed');
        await shot(page, 'POS14', `${PHONE}-refund-absent-after-closing`);
        if (order === 'the retry first') {
          await refundAll(page);
          await result.getByText(/Refund recorded and verified/).waitFor();
          const late = await slow.deliver();
          assert.equal(late.status, 200, JSON.stringify(late.body)); // the same request: answered with what it made
        } else {
          assert.equal((await slow.deliver()).status, 201);
          if (order === 'other figures after it landed') await page.getByLabel(/^Amount returned/).fill('50.00');
          await page.getByLabel(/^Note about this refund/).fill('Synthetic: handed back in cash');
          await page.getByLabel('I have sent this money to the customer').check();
          await page.getByRole('button', { name: /^Record refund of \$(107|50)\.00/ }).click();
          await result.getByText(order === 'other figures after it landed' ? /An earlier submission was recorded\. This entry was not added/ : /Refund recorded and verified: \$107\.00|already on record/).waitFor();
        }
        assert.equal(await rows(saleId, 'REFUND'), 1, order);
        assert.equal((await call('GET', `/api/sales/${saleId}`)).money.refunded_for_returns, '107.00', order);
        assert.deepEqual(await storedAttempts(page), {}, order);
      } finally { await made.context.close(); }
    }
  });

  it('once something else is on the sale, a lost refund is said to be unable to arrive, forgotten, and refused if it does', async () => {
    const saleId = await returnedSale();
    const route = `${POS}/sales/${saleId}`;
    const made = await session(PHONE, { route });
    const { page, context } = made;
    try {
      const slow = await delayed(page, refundUrl);
      await refundAll(page);
      await page.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded so far/).waitFor();
      const now = await call('GET', `/api/sales/${saleId}`);
      await post(`/api/payments/${now.payments[0].id}/refund`, { client_request_id: id(), entries_seen: now.entry_count, amount: '7.00', method: 'CASH', reason: 'Synthetic: handed over elsewhere', confirm_sent: true });
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded: \$107\.00 by Cash\. .*can no longer arrive/).waitFor();
      assert.deepEqual(await storedAttempts(page), {});
      const late = await slow.deliver();
      assert.deepEqual([late.status, late.body.code], [409, 'PAYMENTS_CHANGED']);
      assert.equal(await rows(saleId, 'REFUND'), 1);
    } finally { await context.close(); }
  });

  it('a return whose answer never came is asked about after the browser is closed, and entered once', async () => {
    for (const [fail, expected, after] of [[lostReply, /It was saved: the return\./, 1], [lostRequest, /Not recorded so far: the return\./, 0]]) {
      const saleId = await completed('100.00', '100.00');
      const route = `${POS}/sales/${saleId}`;
      let made = await session(PHONE, { route });
      try {
        await made.page.route(returnsUrl(saleId), onPost(fail));
        await made.page.route(returnCheck(saleId), lostRequest);
        await returnOne(made.page);
        await made.page.getByRole('region', { name: 'Return not confirmed' }).waitFor();
        await onlyWhatIsNeeded(made.page, 'Synthetic', 'changed their mind');
        made = await reopened(made, route);
        const { page } = made;
        await page.getByRole('region', { name: 'Returns result' }).getByText(expected).waitFor();
        assert.equal(await returnsOf(saleId), after);
        if (!after) {
          await returnOne(page);
          await page.getByRole('region', { name: 'Returns result' }).getByText(/Return recorded/).waitFor();
          assert.equal(await returnsOf(saleId), 1);
        }
        assert.deepEqual(await storedAttempts(page), {});
      } finally { await made.context.close(); }
    }
  });

  it('a refund from the payments list of a held sale is remembered the same way, and no other is offered while unknown', async () => {
    const { sale } = await unitSale();
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '30.00', entries_seen: 0 });
    await post(`/api/payments/${paid.payments[0].id}/verify`, {});
    const route = `${POS}/sales/${sale.id}`;
    let made = await session(PHONE, { route });
    const giveBack = async (page) => {
      await page.getByRole('button', { name: /^Record refund: / }).first().click();
      const form = page.locator('form', { has: page.getByRole('button', { name: 'Record this refund' }) });
      await form.getByLabel('Amount').fill('10.00');
      await form.getByLabel('Why is it being returned? (kept in the record)').fill('Synthetic: part given back');
      await form.getByRole('button', { name: 'Record this refund' }).click();
    };
    try {
      await made.page.route(refundUrl, onPost(lostReply));
      await made.page.route(outcomeUrl(sale.id), lostRequest);
      await giveBack(made.page);
      await made.page.getByRole('region', { name: 'Refund not confirmed' }).waitFor();
      await onlyWhatIsNeeded(made.page, 'Synthetic', 'part given back');
      await made.page.reload({ waitUntil: 'networkidle' });
      let unknown = made.page.getByRole('region', { name: 'Refund not confirmed' });
      await unknown.getByText(/whether the refund of \$10\.00 by Cash was saved/).waitFor();
      assert.equal(await made.page.getByRole('button', { name: /^Record refund: / }).count(), 0, 'no other refund while unknown');
      made = await reopened(made, route);
      const { page } = made;
      await page.getByRole('region', { name: 'Payments result' }).getByText(/The refund was saved: \$10\.00 by Cash/).waitFor();
      assert.equal(await rows(sale.id, 'REFUND'), 1);
      await giveBack(page);
      await page.getByRole('region', { name: 'Payments result' }).getByText(/Refund recorded and verified: \$10\.00/).waitFor();
      assert.equal(await rows(sale.id, 'REFUND'), 2);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await made.context.close(); }
  });

  it('a kept deposit with no answer is remembered too, and kept once', async () => {
    const { sale } = await unitSale();
    await post(`/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: told before paying' });
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '30.00', entries_seen: 1 });
    await post(`/api/payments/${paid.payments[0].id}/verify`, {});
    const route = `${POS}/sales/${sale.id}`;
    const kept = () => count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [sale.id]);
    let made = await session(PHONE, { route });
    try {
      await made.page.route(`**/api/sales/${sale.id}/forfeit`, onPost(lostReply));
      await made.page.route(returnCheck(sale.id), lostRequest);
      await made.page.getByRole('button', { name: 'Retain the deposit' }).click();
      await made.page.getByLabel(/^Amount retained/).fill('10.00');
      await made.page.getByLabel('Reason for retaining the deposit').fill('Synthetic: customer did not return');
      await made.page.getByLabel('I am retaining this money').check();
      await made.page.getByRole('button', { name: 'Retain $10.00' }).click();
      await made.page.getByRole('region', { name: 'Deposit not confirmed' }).waitFor();
      await onlyWhatIsNeeded(made.page, 'Synthetic', 'did not return');
      made = await reopened(made, route);
      await made.page.getByRole('region', { name: 'Deposit result' }).getByText(/It was saved: retaining \$10\.00 of the deposit/).waitFor();
      assert.equal(await kept(), 1);
      assert.deepEqual(await storedAttempts(made.page), {});
    } finally { await made.context.close(); }
  });

  it('an unconfirmed payment keeps no bank reference on the device', async () => {
    const { sale } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await page.route(payUrl(sale.id), onPost(lostReply));
      await page.route(outcomeUrl(sale.id), lostRequest);
      await take(page).getByRole('button', { name: 'Zelle', exact: true }).click();
      await take(page).getByLabel('Zelle reference').fill('ZLSYNTHETIC4471');
      await take(page).getByRole('button', { name: 'Record Zelle payment' }).click();
      await page.getByRole('region', { name: 'Payment not confirmed' }).waitFor();
      assert.deepEqual(await onlyWhatIsNeeded(page, 'ZLSYNTHETIC4471', '4471'), [`posUnconfirmed:${sale.id}`]);
    } finally { await context.close(); }
  });

  // ── Found by the separate review: what a second sending, a second tab or a late arrival must not get wrong ───────

  const sendRefund = async (page, amount) => {
    await page.getByLabel(/^Amount returned/).fill(amount);
    await page.getByLabel(/^Note about this refund/).fill('Synthetic: handed back in cash');
    await page.getByLabel('I have sent this money to the customer').check();
    await page.getByRole('button', { name: `Record refund of $${amount}` }).click();
  };
  const sendCash = async (page, amount) => {
    await take(page).getByLabel(/^Amount \(to collect/).fill(amount);
    await press(page);
  };
  // The first sending lands after all, and the answer to the second is lost too.
  async function firstLandsSecondUnanswered(page, url, slow) {
    await page.unroute(url);
    await page.route(url, onPost(async (route) => { assert.equal((await slow.deliver()).status, 201); await route.abort('connectionfailed'); }));
  }

  it('a retry that also gets no answer: what the server saved is named, not what was typed last', async () => {
    const saleId = await returnedSale();
    let made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    try {
      const { page } = made;
      const slow = await delayed(page, refundUrl);
      await sendRefund(page, '107.00');
      const result = page.getByRole('region', { name: 'Returns result' });
      await result.getByText(/Not recorded so far: \$107\.00 by Cash/).waitFor();
      await firstLandsSecondUnanswered(page, refundUrl, slow);
      await sendRefund(page, '50.00');
      await result.getByText(/The refund was saved: \$107\.00 by Cash\. Not recorded: \$50\.00 by Cash\./).waitFor();
      await inView(page, result.getByText('Check the list before sending or entering anything.'), 'what was saved');
      await shot(page, 'POS14', `${PHONE}-refund-saved-is-the-first`);
      assert.equal(await rows(saleId, 'REFUND'), 1);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await made.context.close(); }

    const { sale } = await unitSale();
    made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    try {
      const { page } = made;
      const slow = await delayed(page, payUrl(sale.id));
      await sendCash(page, '10.00');
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Not recorded so far: \$10\.00 Cash/).waitFor();
      await firstLandsSecondUnanswered(page, payUrl(sale.id), slow);
      await sendCash(page, '20.00');
      await result.getByText(/The payment was saved\..*\(\$10\.00 Cash\) Not recorded: \$20\.00 Cash\./).waitFor();
      assert.equal(await payments(sale.id), 1);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await made.context.close(); }
  });

  it('a second tab that is behind does not make a refund still on its way look impossible', async () => {
    const saleId = await returnedSale();
    const route = `${POS}/sales/${saleId}`;
    const made = await session(PHONE, { route });
    const { page: stale, context } = made;
    try {
      await stale.getByRole('form', { name: 'Record a refund' }).waitFor();
      // The sale moves on after that tab read it.
      const now = await call('GET', `/api/sales/${saleId}`);
      await post(`/api/payments/${now.payments[0].id}/refund`, { client_request_id: id(), entries_seen: now.entry_count, amount: '7.00', method: 'CASH', reason: 'Synthetic: handed over elsewhere', confirm_sent: true });
      const fresh = await context.newPage();
      await goto(fresh, route);
      const slow = await delayed(fresh, refundUrl);
      await sendRefund(fresh, '100.00');
      await fresh.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded so far: \$100\.00 by Cash/).waitFor();
      // The tab that is behind sends under the same request id and is refused.
      await sendRefund(stale, '107.00');
      await stale.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded: \$107\.00 by Cash\. This sale changed/).waitFor();
      await fresh.reload({ waitUntil: 'networkidle' });
      await fresh.getByRole('region', { name: 'Returns result' }).getByText(/Not recorded so far: \$100\.00 by Cash/).waitFor();
      assert.equal((await slow.deliver()).status, 201, 'it could still arrive');
      await fresh.reload({ waitUntil: 'networkidle' });
      await fresh.getByRole('region', { name: 'Returns result' }).getByText(/The refund was saved: \$100\.00 by Cash/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 2);
      assert.deepEqual(await storedAttempts(fresh), {});
    } finally { await context.close(); }
  });

  it('a payment that arrives late is noticed when another part of the sale is saved, not only when the list is used', async () => {
    const { sale } = await unitSale();
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '10.00', entries_seen: 0 });
    await post(`/api/payments/${paid.payments[0].id}/verify`, {});
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      const slow = await delayed(page, payUrl(sale.id));
      await sendCash(page, '20.00');
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Not recorded so far: \$20\.00 Cash/).waitFor();
      assert.equal((await slow.deliver()).status, 201);
      await page.getByRole('button', { name: 'Record what the customer was told' }).click();
      await page.getByLabel('What did the customer agree to, and how was it agreed?').fill('Synthetic: told at the stall');
      await page.getByLabel('The customer agreed to this').check();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await result.getByText(/The payment was saved/).waitFor();
      assert.equal(await page.getByText(/Not recorded so far/).count(), 0);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await context.close(); }
  });

  it('a lost payment that can no longer arrive is said so and forgotten', async () => {
    const { sale } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      const slow = await delayed(page, payUrl(sale.id));
      await sendCash(page, '10.00');
      await page.getByRole('region', { name: 'Payment result' }).getByText(/Not recorded so far/).waitFor();
      await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '5.00', entries_seen: 0 });
      await page.reload({ waitUntil: 'networkidle' });
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Not recorded: \$10\.00 Cash\. .*can no longer arrive/).waitFor();
      await result.getByText('Check whether you already have the money.').waitFor();
      assert.deepEqual(await storedAttempts(page), {});
      const late = await slow.deliver();
      assert.deepEqual([late.status, late.body.code], [409, 'PAYMENTS_CHANGED']);
    } finally { await context.close(); }
  });

  it('a lost payment on a sale paid in full meanwhile says not to take it again', async () => {
    const { sale } = await unitSale();
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await delayed(page, payUrl(sale.id));
      await sendCash(page, '10.00');
      await page.getByRole('region', { name: 'Payment result' }).getByText(/Not recorded so far/).waitFor();
      await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: sale.money.to_collect, entries_seen: 0 });
      await page.reload({ waitUntil: 'networkidle' });
      const result = page.getByRole('region', { name: 'Payment result' });
      await result.getByText(/Nothing is left to collect on this sale, so do not collect it/).waitFor();
      await result.getByText(STOP).waitFor();
      assert.equal(await result.getByText('Check whether you already have the money.').count(), 0);
    } finally { await context.close(); }
  });

  it('a kept deposit still unaccounted for is spoken of even when the sale no longer has a deposit panel to offer', async () => {
    const { sale } = await unitSale();
    await post(`/api/sales/${sale.id}/deposit-terms`, { terms: 'NON_REFUNDABLE', note: 'Synthetic: told before paying' });
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount: '30.00', entries_seen: 1 });
    await post(`/api/payments/${paid.payments[0].id}/verify`, {});
    const made = await session(PHONE, { route: `${POS}/sales/${sale.id}` });
    const { page, context } = made;
    try {
      await delayed(page, `**/api/sales/${sale.id}/forfeit`);
      await page.route(returnCheck(sale.id), lostRequest);
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      await page.getByLabel(/^Amount retained/).fill('10.00');
      await page.getByLabel('Reason for retaining the deposit').fill('Synthetic: customer did not return');
      await page.getByLabel('I am retaining this money').check();
      await page.getByRole('button', { name: 'Retain $10.00' }).click();
      await page.getByRole('region', { name: 'Deposit not confirmed' }).waitFor();
      // Meanwhile the money went back and the sale was cancelled: there is no deposit left to show.
      const now = await call('GET', `/api/sales/${sale.id}`);
      await post(`/api/payments/${now.payments[0].id}/refund`, { client_request_id: id(), entries_seen: now.entry_count, amount: '30.00', method: 'CASH', reason: 'Synthetic: given back', confirm_sent: true, override_non_refundable: true });
      await post(`/api/sales/${sale.id}/cancel`, { reason: 'Synthetic: the customer is not going ahead' });
      await page.unroute(returnCheck(sale.id));
      await page.reload({ waitUntil: 'networkidle' });
      await page.getByRole('region', { name: 'Deposit result' }).getByText(/Not recorded: retaining \$10\.00 of the deposit\. .*can no longer arrive/).waitFor();
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await context.close(); }
  });

  it('a second, different return that gets no answer is not reported as saved because the first one landed', async () => {
    const saleId = await completed('100.00', '60.00');
    const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    const { page, context } = made;
    try {
      const slow = await delayed(page, returnsUrl(saleId));
      await returnOne(page);
      const result = page.getByRole('region', { name: 'Returns result' });
      await result.getByText(/Not recorded so far: the return/).waitFor();
      await firstLandsSecondUnanswered(page, returnsUrl(saleId), slow);
      // The other piece of work this time.
      await page.getByLabel(/How many come back/).nth(0).fill('');
      await page.getByLabel(/How many come back/).nth(1).fill('1');
      await page.getByRole('button', { name: 'Preview refund' }).click();
      await page.getByRole('button', { name: 'Record the return' }).click();
      await result.getByText(/only one was saved: compare the list with what you last entered/).waitFor();
      await result.getByText('Check the list before entering anything.').waitFor();
      assert.equal(await result.getByText('Do not enter it again.').count(), 0);
      assert.equal(await returnsOf(saleId), 1);
    } finally { await context.close(); }
  });

  it('a retry refused as already used is still explained when another tab has let go of the attempt', async () => {
    const saleId = await returnedSale();
    const made = await session(PHONE, { route: `${POS}/sales/${saleId}` });
    const { page, context } = made;
    try {
      const slow = await delayed(page, refundUrl);
      await sendRefund(page, '107.00');
      const result = page.getByRole('region', { name: 'Returns result' });
      await result.getByText(/Not recorded so far/).waitFor();
      await page.unroute(refundUrl);
      // While the retry is on its way the first lands, and another tab finds it and forgets the attempt.
      await page.route(refundUrl, onPost(async (route) => {
        assert.equal((await slow.deliver()).status, 201);
        await page.evaluate((k) => localStorage.removeItem(k), `posPending:${saleId}:refund`);
        await route.fallback();
      }));
      await sendRefund(page, '50.00');
      await result.getByText(/An earlier submission was recorded\. This entry was not added\. .*Saved: \$107\.00 by Cash/).waitFor();
      assert.equal(await rows(saleId, 'REFUND'), 1);
      assert.deepEqual(await storedAttempts(page), {});
    } finally { await context.close(); }
  });
});
