'use strict';
// ARCH-POS-01 (POS-9) on the screens: returns, refunds, kept deposits, refund receipts and corrected receipts, on a desktop
// and on a phone. Every name, price and rate is invented. Disposable environment only: sales records can never be deleted.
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
const PLACE = `POS9 synthetic fair ${RUN}`;
const STAFF = { id: `e2e-pos9-${RUN}`, username: `e2e-pos9-seller-${RUN}` };
const PHONE = 390;
const DESKTOP = 1280;

describe('POS-9 screens', () => {
  let browser; let pool; let ownerToken; let staffToken; let placeId;
  let n = 0;
  const post = async (url, body, token = ownerToken) => {
    const r = await fetch(`${BACK}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const count = async (sql, params) => (await one(sql, params)).n;

  // A piece of stock: a work with one available piece.
  async function piece(price) {
    const id = `e2e-pos9-${n++}-${RUN}`;
    await pool.query("INSERT INTO artworks (id, title, category, price, price_usd, sku, status, show_on_website) VALUES ($1, $2, 'paintings', 5000, $3, $4, 'IN_STOCK', false)",
      [id, `POS9 synthetic work ${n}`, price, `POS9-${n}-${RUN}`]);
    return (await one("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE') RETURNING id", [id])).id;
  }
  // A sale made through the API (the selling screens have their own tests): held, paid in full and completed, or held with a deposit.
  async function sale(lines, { amount, complete = true, method = 'CASH', customer, terms } = {}) {
    const draft = await post('/api/sales', { client_request_id: `pos9e2e-${RUN}-${n++}`, channel: 'EXHIBITION', tax_location_id: placeId, lines, ...(customer ? { customer } : {}) });
    const held = await post(`/api/sales/${draft.id}/hold`, {});
    // The count the server gives: recording the terms is an entry of its own.
    const before = terms ? await post(`/api/sales/${draft.id}/deposit-terms`, { entries_seen: held.entry_count, ...terms }) : held;
    const paid = await post(`/api/sales/${draft.id}/payments`, { client_request_id: `pos9e2e-pay-${RUN}-${n++}`, method, amount: amount || held.money.to_collect, entries_seen: before.entry_count,
      ...(method === 'CASH' ? {} : { reference: `SYNPAY9${n}${RUN.replace(/\D/g, '')}` }) });
    await post(`/api/payments/${paid.payments[paid.payments.length - 1].id}/verify`, {}, staffToken);
    if (complete) await post(`/api/sales/${draft.id}/complete`, {}, staffToken);
    return draft.id;
  }
  async function twoPieces(method = 'CASH') {
    const a = await piece('120.00'); const b = await piece('80.00');
    return { id: await sale([{ line_type: 'UNIT', physical_inventory_id: a }, { line_type: 'UNIT', physical_inventory_id: b }], { method }), a, b };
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
  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], name);
    assert.deepEqual(health.brokenImages, [], name);
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS9', name);
    await page.setViewportSize(view);
  };
  const clean = (made) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !/favicon|409|403|net::ERR_FAILED/i.test(e)), []);
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    // 5% + 2% = 7% (invented).
    const place = await post('/api/admin/tax/locations', { name: PLACE, kind: 'VENUE', state: 'WY', county_code: '997' });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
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

  it('the owner takes one of two pieces back, sees what it comes to, and records the money returned by Zelle (desktop)', async () => {
    const { id, a, b } = await twoPieces('ZELLE');
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Returns and refunds' }).waitFor();
      await page.getByText('Sale completed. $214.00 received.').waitFor();
      // F-1: nothing is open for filling in until it is asked for; closing it records nothing and returns to the button.
      assert.equal(await page.getByRole('form', { name: 'Record a return' }).count(), 0);
      await picture(page, 'desktop-1-completed-sale-with-returns-form');
      await page.getByRole('button', { name: 'Record a return or correction' }).click();
      await page.getByRole('button', { name: 'Close without recording' }).click();
      assert.equal(await page.getByRole('form', { name: 'Record a return' }).count(), 0);
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Record a return or correction');
      await page.getByRole('button', { name: 'Record a return or correction' }).click();
      assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H3', 'focus follows to the form');
      const see = page.getByRole('button', { name: 'Preview refund' });
      assert.equal(await see.isDisabled(), true, 'nothing to preview until something is chosen');
      // Two pieces of one artwork carry the same title: the form says which is which before anything is chosen.
      const which = await page.getByRole('form', { name: 'Record a return' }).innerText();
      for (const piece of [a, b]) assert.match(which, new RegExp(`piece #${piece} · \\$\\d+\\.\\d{2} each`));
      await page.getByLabel(/How many come back/).first().fill('1');
      await page.getByLabel(/^Why \(kept in the record/).fill('Synthetic: the customer changed their mind');
      await see.click();
      await page.getByText('This comes to').waitFor();
      assert.match(await page.getByLabel('Refund summary').innerText(), /Price\s+\$120\.00[\s\S]*Sales tax with it\s+\$8\.40[\s\S]*Refund due to customer\s+\$128\.40/);
      await picture(page, 'desktop-2-return-preview');
      assert.equal(await count('SELECT count(*)::int AS n FROM sale_returns WHERE sale_id = $1', [id]), 0, 'a preview records nothing');
      await page.getByRole('button', { name: 'Record the return' }).click();
      await page.getByRole('form', { name: 'Record a return or correction' }).waitFor({ state: 'detached' });
      await page.locator('dt.due', { hasText: 'Refund due to customer' }).waitFor();
      await page.getByText(/waiting for inspection, not for sale/).first().waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [a])).status, 'INSPECTION_REQUIRED');
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [b])).status, 'SOLD');
      await picture(page, 'desktop-3-return-recorded-money-still-owed');

      // The money is sent by hand; the screen records what was sent, and only once the owner says it was sent.
      const record = page.getByRole('button', { name: /^Record refund of \$128\.40/ });
      assert.equal(await record.isDisabled(), true, 'not until the owner says the money was sent');
      await page.getByRole('button', { name: 'Zelle (as it came)' }).click();
      await page.getByLabel(/Zelle reference of the money sent/).fill('SYNZELLE9001');
      await page.getByLabel(/^Note about this refund/).fill('Synthetic: sent by Zelle to the customer');
      await page.getByLabel('I have sent this money to the customer').check();
      await record.click();
      await page.getByText('Refund receipt').first().waitFor();
      const refund = await one("SELECT * FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [id]);
      assert.deepEqual([refund.amount, refund.refund_tax_amount, refund.reference, refund.for_return, refund.status], ['128.40', '8.40', 'SYNZELLE9001', true, 'VERIFIED']);
      assert.equal((await one('SELECT status FROM sales WHERE id = $1', [id])).status, 'COMPLETED', 'one piece is still with the customer');
      await page.getByText('Money actually returned so far').waitFor();
      await picture(page, 'desktop-4-refunded-and-receipted');

      // The refund receipt, as the customer is given it.
      await page.getByRole('link', { name: /Refund receipt/ }).first().click();
      await page.getByRole('heading', { name: /^Refund receipt SCV-/ }).waitFor();
      const paper = await page.getByLabel('Receipt preview').innerText();
      assert.match(paper, /Refund amount\s*\$128\.40/);
      assert.match(paper, /Sales tax in this refund\s*\$8\.40/);
      assert.match(paper, /Thank you\./);
      assert.match(paper, /Original receipt SCV-/);
      assert.match(paper, /SYNZELLE9001/);
      assert.ok(!/changed their mind/.test(paper), 'the reason is not printed');
      await picture(page, 'desktop-5-refund-receipt');
      clean(made);
    } finally { await context.close(); }
  });

  it('a part of the price is refunded and the piece stays; the whole sale can then be returned (phone)', async () => {
    const unit = await piece('100.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }]);
    const made = await open('owner', PHONE, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Returns and refunds' }).waitFor();
      await page.getByRole('button', { name: 'Record a return or correction' }).click();
      await page.getByRole('button', { name: /Price adjustment/ }).click();
      await page.getByText(/Nothing comes back: the customer keeps the piece/).waitFor();
      await page.getByLabel(/Price to refund, before tax/).fill('10');
      await page.getByLabel(/^Why \(kept in the record/).fill('Synthetic: a small mark was found');
      await page.getByRole('button', { name: 'Preview refund' }).click();
      await page.getByText('This comes to').waitFor();
      assert.match(await page.getByLabel('Refund summary').innerText(), /Refund due to customer\s+\$10\.70/);
      await picture(page, 'phone-1-allowance-preview');
      await page.getByText(/No piece moves and no stock changes/).waitFor();
      await page.getByRole('button', { name: 'Record price adjustment' }).click();
      await page.locator('dt.due', { hasText: 'Refund due to customer' }).waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [unit])).status, 'SOLD', 'the customer keeps the piece');
      await page.getByLabel('I have sent this money to the customer').check();
      await page.getByLabel(/^Note about this refund/).fill('Synthetic: cash handed back');
      await page.getByRole('button', { name: /^Record refund of \$10\.70/ }).click();
      await page.getByRole('link', { name: /Refund receipt/ }).first().waitFor();
      await picture(page, 'phone-2-allowance-refunded');
      clean(made);
    } finally { await context.close(); }
  });

  it('a deposit the customer was told is non-refundable is kept only on the owner’s confirmation; its tax is reviewed, not changed (desktop and phone)', async () => {
    const unit = await piece('200.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { amount: '50.00', complete: false, terms: { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' } });
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Deposit' }).waitFor();
      await page.getByText('Non-refundable').first().waitFor();
      await picture(page, 'desktop-6-deposit-terms');
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      await page.getByText(/does not change any sales tax by itself/).waitFor();
      const keep = page.getByRole('button', { name: /^Retain \$50\.00/ });
      assert.equal(await keep.isDisabled(), true, 'needs the confirmation');
      await page.getByLabel(/^Reason for retaining the deposit/).fill('Synthetic: the customer withdrew the order');
      await page.getByLabel('I am retaining this money').check();
      await picture(page, 'desktop-7-keep-the-deposit');
      await keep.click();
      await page.getByText('Deposit retained: $50.00').waitFor();
      await page.getByText(/has not been reviewed/).waitFor();
      assert.equal(await count("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [id]), 0, 'nothing is returned');
      assert.equal(await count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [id]), 1);
      await page.getByText(/A deposit was retained, so no more money is taken on this sale/).waitFor();
      const kept = await page.getByLabel('Deposit retained', { exact: true }).first().innerText();
      assert.match(kept, /Deposit retained\s+\$50\.00/);
      assert.match(kept, /Refund due to customer\s+\$0\.00/);
      assert.equal(await page.getByText('Still to collect').count(), 0, 'nothing is to be collected on a sale whose deposit was kept');
      await page.getByText(/Cancelling the sale releases its pieces/).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Complete sale' }).count(), 0, 'a sale with a kept deposit is not completed');
      assert.equal(await page.getByRole('form', { name: 'Take payment' }).count(), 0, 'no more money is taken on it');
      await picture(page, 'desktop-8-deposit-kept-tax-not-reviewed');
      await page.getByRole('button', { name: 'Record the tax review' }).click();
      await page.getByLabel('What was decided').fill('Synthetic: reviewed; no change made to the tax');
      await page.getByRole('button', { name: 'Save the review' }).click();
      await page.getByText(/Tax reviewed by/).waitFor();
      await picture(page, 'desktop-9-tax-review-recorded');
      await page.getByRole('button', { name: 'Cancel sale' }).click();
      await page.getByLabel('Reason', { exact: true }).fill('Synthetic: the deposit was kept');
      await page.getByRole('button', { name: 'Cancel this sale' }).click();
      await page.getByText('This sale was cancelled').waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [unit])).status, 'AVAILABLE');
      clean(made);
    } finally { await context.close(); }

    // A refundable deposit, on a phone: it goes back with a reason, a reference and a date, and the sale is then cancelled.
    const second = await piece('90.00');
    const other = await sale([{ line_type: 'UNIT', physical_inventory_id: second }], { amount: '30.00', method: 'ZELLE', complete: false, terms: { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' } });
    const phone = await open('owner', PHONE, `${POS}/sales/${other}`);
    try {
      const { page: small } = phone;
      await small.getByRole('region', { name: 'Deposit' }).waitFor();
      await picture(small, 'phone-3-refundable-deposit');
      await small.getByRole('button', { name: /^Record refund: / }).click();
      await small.getByLabel(/^Reference \(Zelle or Chase\)/).fill('SYNREFUND9002');
      await small.getByLabel(/^Why is it being returned/).fill('Synthetic: the customer changed their mind');
      await picture(small, 'phone-4-return-the-deposit');
      await small.getByRole('button', { name: 'Record this refund' }).click();
      await small.getByText(/Money returned/).first().waitFor();
      const back = await one("SELECT * FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [other]);
      assert.deepEqual([back.amount, back.refund_tax_amount, back.for_return, back.status], ['30.00', '0.00', false, 'VERIFIED']);
      await picture(small, 'phone-5-deposit-returned');
      clean(phone);
    } finally { await phone.context.close(); }
  });

  it('staff see what was returned but cannot return, refund or keep anything (phone)', async () => {
    const { id } = await twoPieces();
    const made = await open('staff', PHONE, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Returns and refunds' }).waitFor();
      await page.getByText(/Only the owner records returns and refunds/).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Preview refund' }).count(), 0);
      assert.equal(await page.getByRole('form', { name: 'Record a return' }).count(), 0);
      assert.equal(await page.getByRole('button', { name: 'Record a return or correction' }).count(), 0);
      await picture(page, 'phone-6-staff-view');
      clean(made);
    } finally { await context.close(); }
  });

  it('the owner’s page lists returned pieces waiting for inspection and the refunds report (desktop)', async () => {
    const made = await open('owner', DESKTOP, `${POS}/owner`);
    const { page, context } = made;
    try {
      await page.getByRole('heading', { name: /^Returned pieces/ }).waitFor();
      await page.getByText(/Waiting for inspection/).first().waitFor();
      await page.getByRole('region', { name: 'Refunds report' }).getByRole('button', { name: 'Show' }).click();
      await page.getByText('Refunds paid', { exact: true }).first().waitFor();
      await page.getByText(/SYNZELLE9001/).waitFor();
      await picture(page, 'desktop-10-owner-page-returns-and-report');
      clean(made);
    } finally { await context.close(); }
  });

  it('a receipt whose English wording was confirmed is corrected by a new receipt that replaces it (desktop)', async () => {
    const unit = await piece('60.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { customer: { name: '张伟 (synthetic)' } });
    const first = (await (await fetch(`${BACK}/api/sales/${id}/receipts`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json()).receipts[0];
    await post(`/api/receipts/${first.id}/wording`, { wording: [{ original: '张伟 (synthetic)', english: 'Zhang Wai' }], confirmed: true }, staffToken);
    const made = await open('owner', DESKTOP, `${POS}/receipts/${first.id}`);
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Correct the English wording' }).click();
      await page.getByLabel(/was printed as “Zhang Wai”/).fill('Zhang Wei');
      await page.getByLabel(/^What was wrong/).fill('Synthetic: the spelling was wrong');
      await page.getByLabel('I have checked this English wording').check();
      await picture(page, 'desktop-11-correct-the-wording');
      await page.getByRole('button', { name: 'Issue the corrected receipt' }).click();
      await page.getByText(/This corrected receipt replaces/).waitFor();
      await page.getByText('Corrected receipt', { exact: true }).first().waitFor();
      assert.match(await page.getByLabel('Receipt preview').innerText(), /Zhang Wei/);
      await picture(page, 'desktop-12-corrected-receipt');
      await goto(page, `${POS}/receipts/${first.id}`);
      await page.getByText(/was replaced by corrected receipt/).waitFor();
      await page.getByText('Not for the customer', { exact: true }).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Download PDF' }).count(), 0, 'a replaced receipt offers no customer copy');
      await page.getByRole('button', { name: /Open the original PDF for the record/ }).waitFor();
      assert.equal(await page.getByRole('button', { name: /^Send/ }).count(), 0, 'a replaced receipt is not sent');
      assert.match(await page.getByLabel('Receipt preview').innerText(), /Zhang Wai/, 'the original still says what it said');
      await picture(page, 'desktop-13-original-marked-replaced');
      clean(made);
    } finally { await context.close(); }
  });

  it('a return entered by mistake is reversed with a reason, evidence and a confirmation; the original stays and the piece goes back (desktop)', async () => {
    const { id, a } = await twoPieces();
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Returns and refunds' }).waitFor();
      await page.getByRole('button', { name: 'Record a return or correction' }).click();
      await page.getByLabel(/How many come back/).first().fill('1');
      await page.getByLabel(/^Why \(kept in the record/).fill('Synthetic: the customer brought it back');
      await page.getByRole('button', { name: 'Preview refund' }).click();
      await page.getByRole('button', { name: 'Record the return' }).click();
      await page.getByRole('form', { name: 'Record a return or correction' }).waitFor({ state: 'detached' });
      await page.getByText(/waiting for inspection, not for sale/).first().waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [a])).status, 'INSPECTION_REQUIRED');
      await page.getByRole('button', { name: /This return was entered by mistake: reverse it/ }).click();
      const reverse = page.getByRole('button', { name: 'Reverse it' });
      assert.equal(await reverse.isDisabled(), true, 'needs the reason, the evidence and the confirmation');
      await page.getByLabel('Why was it a mistake?').fill('Synthetic: the customer kept it after all');
      await page.getByLabel(/^What shows it was a mistake/).fill('Synthetic: the customer confirmed by phone');
      await page.getByLabel('I confirm this was entered by mistake').check();
      await picture(page, 'desktop-14-reverse-a-return');
      await reverse.click();
      await page.getByText(/Reversed: entered by mistake/).waitFor();
      await page.getByText(/is back on this sale/).waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [a])).status, 'SOLD');
      assert.equal(await count('SELECT count(*)::int AS n FROM sale_returns WHERE sale_id = $1', [id]), 1, 'the original return is kept');
      assert.equal(await count('SELECT count(*)::int AS n FROM sale_return_reversals WHERE sale_id = $1', [id]), 1);
      await picture(page, 'desktop-15-return-reversed');
      clean(made);
    } finally { await context.close(); }
  });

  it('a refund entered by mistake is voided only with evidence and a confirmation that no money moved; its receipt is kept but not for the customer (desktop)', async () => {
    const { id } = await twoPieces('ZELLE');
    const line = (await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json()).lines[0].id;
    const seen = async () => (await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json()).entry_count;
    await post(`/api/sales/${id}/returns`, { client_request_id: `pos9e2e-ret-${RUN}-${n++}`, entries_seen: await seen(), reason: 'Synthetic: returned', items: [{ line_id: line, quantity: 1 }] });
    const paymentId = (await one("SELECT id FROM payments WHERE sale_id = $1 AND kind = 'PAYMENT'", [id])).id;
    await post(`/api/payments/${paymentId}/refund`, { client_request_id: `pos9e2e-ref-${RUN}-${n++}`, entries_seen: await seen(), method: 'ZELLE', amount: '50.00', reference: `SYNVOID9${n}${RUN.replace(/\D/g, '')}`, reason: 'Synthetic: sent by Zelle' });
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Returns and refunds' }).waitFor();
      await page.getByRole('button', { name: 'Void: no money was sent' }).click();
      const confirm = page.getByRole('button', { name: 'Void this refund' });
      await page.getByLabel('What was wrong with this entry?').fill('Synthetic: the transfer was never sent');
      await page.getByLabel(/^What shows that no money moved/).fill('Synthetic: the account shows nothing sent');
      await picture(page, 'desktop-16-void-a-refund');
      await confirm.click();
      assert.equal(await one("SELECT status FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [id]).then((r) => r.status), 'VERIFIED', 'not voided without the confirmation');
      await page.getByLabel('I confirm that no money was actually sent for this refund').check();
      await confirm.click();
      await page.getByText(/Its receipt is kept for the record but is not to be given to the customer/).waitFor();
      assert.equal((await one("SELECT status FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [id])).status, 'VOID');
      await page.getByText(/Refund voided: do not give it out/).waitFor();
      await picture(page, 'desktop-17-refund-voided');
      await page.getByRole('link', { name: /Refund receipt/ }).first().click();
      await page.getByRole('heading', { name: /^Refund receipt SCV-/ }).waitFor();
      await page.getByText('Not for the customer', { exact: true }).first().waitFor();
      assert.equal(await page.getByRole('button', { name: 'Download PDF' }).count(), 0, 'no customer copy is offered');
      assert.equal(await page.getByRole('button', { name: /^Send/ }).count(), 0);
      await page.getByRole('button', { name: /Open the original PDF for the record/ }).waitFor();
      await picture(page, 'desktop-18-voided-refund-receipt-not-for-customer');
      clean(made);
    } finally { await context.close(); }
  });

  it('what the customer was told about a deposit is changed only with the day they agreed, a new note and a confirmation (phone)', async () => {
    const unit = await piece('90.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { amount: '30.00', method: 'ZELLE', complete: false, terms: { terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' } });
    const made = await open('owner', PHONE, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('region', { name: 'Deposit' }).waitFor();
      await page.getByRole('button', { name: 'Change what the customer was told' }).click();
      await page.getByRole('button', { name: 'Non-refundable', exact: true }).click();
      await page.getByText(/Do not make a refundable deposit non-refundable unless the customer agreed to it/).waitFor();
      const save = page.getByRole('button', { name: 'Save', exact: true });
      await page.getByLabel(/^What did the customer agree to/).fill('Synthetic: agreed by phone to keep the deposit');
      assert.equal(await save.isDisabled(), true, 'needs the customer’s agreement');
      await picture(page, 'phone-7-change-deposit-terms');
      await page.getByLabel('The customer agreed to this').check();
      // Money is in: it becomes non-refundable only with what shows the customer agreed.
      await save.click();
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE action = 'DEPOSIT_TERMS_SET' AND sale_id = $1", [id]), 1);
      await page.getByLabel(/^What shows the customer agreed\?/).fill('Synthetic: the customer’s text message');
      // The tick belongs to what was on the form when it was made: after an entry it has to be made again.
      await page.getByRole('button', { name: 'Save', exact: true, disabled: true }).waitFor(); // the screen redraws a moment after the entry
      await page.getByLabel('The customer agreed to this').check();
      await save.click();
      await page.getByText(/agreed .* 20\d\d\)/).waitFor();
      const history = await page.getByLabel('What the customer was told, over time').innerText();
      assert.match(history, /Refundable → Non-refundable/);
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE action = 'DEPOSIT_TERMS_SET' AND sale_id = $1", [id]), 2);
      await picture(page, 'phone-8-deposit-terms-history');
      clean(made);
    } finally { await context.close(); }
  });

  it('money goes back the way it came; another way needs the owner’s reason (phone), and a kept deposit entered by mistake is reversed (desktop)', async () => {
    const unit = await piece('70.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { amount: '25.00', method: 'ZELLE', complete: false, terms: { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' } });
    const phone = await open('owner', PHONE, `${POS}/sales/${id}`);
    try {
      const { page } = phone;
      await page.getByRole('region', { name: 'Deposit' }).waitFor();
      await page.getByRole('button', { name: /^Record refund: / }).click();
      await page.getByLabel(/^Returned by/).selectOption('CASH');
      await page.getByLabel(/^Why is it being returned another way/).waitFor();
      await picture(page, 'phone-9-refund-by-another-method-needs-a-reason');
      clean(phone);
    } finally { await phone.context.close(); }
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: 'Retain the deposit' }).click();
      await page.getByLabel(/^Reason for retaining the deposit/).fill('Synthetic: the customer withdrew the order');
      await page.getByLabel('I am retaining this money').check();
      await page.getByRole('button', { name: /^Retain \$25\.00/ }).click();
      await page.getByText('Deposit retained: $25.00').waitFor();
      await page.getByRole('button', { name: 'Cancel sale' }).click();
      await page.getByLabel('Reason', { exact: true }).fill('Synthetic: the deposit was kept');
      await page.getByRole('button', { name: 'Cancel this sale' }).click();
      await page.getByText('This sale was cancelled').waitFor();
      const summary = await page.getByLabel('Deposit retained', { exact: true }).first().innerText();
      assert.match(summary, /Deposit retained\s+\$25\.00/);
      assert.match(summary, /Cancelled; the pieces were released/);
      await picture(page, 'desktop-19-kept-deposit-sale-cancelled');
      await page.getByRole('button', { name: /This deposit was retained by mistake: reverse it/ }).click();
      await page.getByLabel('Why was it a mistake?').fill('Synthetic: the customer was entitled to it back');
      await page.getByLabel(/^What shows it was a mistake/).fill('Synthetic: see the agreement note');
      await page.getByLabel('I confirm this was entered by mistake').check();
      await page.getByRole('button', { name: 'Reverse it' }).click();
      await page.getByText(/Reversed: this deposit was retained by mistake/).waitFor();
      assert.equal(await count("SELECT count(*)::int AS n FROM payments WHERE sale_id = $1 AND kind = 'REFUND'", [id]), 0, 'no money moved');
      await picture(page, 'desktop-20-kept-deposit-reversed');
      clean(made);
    } finally { await context.close(); }
  });
  it('a full refund entered by mistake is voided on evidence and the sale is completed again; the refund receipt is not for the customer (desktop)', async () => {
    const unit = await piece('100.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { method: 'ZELLE' });
    const view = async () => (await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json());
    const lineId = (await view()).lines[0].id;
    await post(`/api/sales/${id}/returns`, { client_request_id: `pos9e2e-ret-${RUN}-${n++}`, entries_seen: (await view()).entry_count, reason: 'Synthetic: returned', items: [{ line_id: lineId, quantity: 1 }] });
    const paymentId = (await one("SELECT id FROM payments WHERE sale_id = $1 AND kind = 'PAYMENT'", [id])).id;
    await post(`/api/payments/${paymentId}/refund`, { client_request_id: `pos9e2e-ref-${RUN}-${n++}`, entries_seen: (await view()).entry_count, method: 'ZELLE', amount: '107.00', reference: `SYNFULL9${n}${RUN.replace(/\D/g, '')}`, reason: 'Synthetic: returned', refunded_date: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) });
    assert.equal((await view()).status, 'REFUNDED');
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByText(/Everything on this sale was returned and refunded/).waitFor();
      await picture(page, 'desktop-21-fully-refunded-sale');
      await page.getByRole('button', { name: 'Void: no money was sent' }).click();
      await page.getByLabel('What was wrong with this entry?').fill('Synthetic: the transfer was never sent');
      await page.getByLabel(/^What shows that no money moved/).fill('Synthetic: the account shows nothing sent');
      await page.getByLabel('I confirm that no money was actually sent for this refund').check();
      await picture(page, 'desktop-22-void-the-refund-of-a-refunded-sale');
      await page.getByRole('button', { name: 'Void this refund' }).click();
      await page.getByText(/Its receipt is kept for the record but is not to be given to the customer/).waitFor();
      assert.equal((await one('SELECT status FROM sales WHERE id = $1', [id])).status, 'COMPLETED', 'the sale is completed again');
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_REFUND_CORRECTED'", [id]), 1);
      await page.getByText(/Still owed to the customer: \$107\.00/).first().waitFor();
      await picture(page, 'desktop-23-refund-voided-sale-completed-again');
      clean(made);
    } finally { await context.close(); }
  });

  it('a payment entered by mistake on a completed sale is voided on evidence: the sale is held and unpaid again and its receipt is not for the customer (phone)', async () => {
    const unit = await piece('100.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { method: 'ZELLE' });
    const receipt = (await one("SELECT id FROM receipts WHERE sale_id = $1 AND kind = 'SALE'", [id])).id;
    const made = await open('owner', PHONE, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByText(/Sale completed\. \$107\.00 received\./).waitFor();
      await page.getByRole('button', { name: 'Void: no money was received' }).click();
      await page.getByLabel('What was wrong with this entry?').fill('Synthetic: the payment was entered twice');
      await page.getByLabel(/^What shows that no money was received/).fill('Synthetic: the account shows nothing arrived');
      const go = page.getByRole('button', { name: 'Void this payment and hold the sale again' });
      await go.click();
      assert.equal((await one('SELECT status FROM sales WHERE id = $1', [id])).status, 'COMPLETED', 'not voided without the confirmation');
      await page.getByLabel('I confirm that no money was actually received for this payment').check();
      await picture(page, 'phone-10-void-a-payment-on-a-completed-sale');
      await go.click();
      await page.getByText(/no money was received\)/).first().waitFor();
      const row = await one('SELECT status FROM sales WHERE id = $1', [id]);
      assert.equal(row.status, 'OPEN');
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [unit])).status, 'RESERVED');
      assert.equal(await count("SELECT count(*)::int AS n FROM sales_audit WHERE sale_id = $1 AND action = 'SALE_REOPENED'", [id]), 1);
      await page.getByText(/is held again because a payment was entered by mistake/).waitFor();
      await picture(page, 'phone-11-payment-voided-sale-held-and-unpaid');
      await page.getByRole('button', { name: 'Cancel sale: the artwork is back' }).click();
      await page.getByLabel('Reason', { exact: true }).fill('Synthetic: the customer did not pay');
      await page.getByLabel('How and when did the artwork come back?').fill('Synthetic: brought back to the stand');
      const confirmBack = page.getByRole('button', { name: 'Cancel this sale' });
      await confirmBack.click();
      assert.equal((await one('SELECT status FROM sales WHERE id = $1', [id])).status, 'OPEN', 'not cancelled without the confirmation');
      await page.getByLabel(/I have the artwork back/).check();
      await picture(page, 'phone-13-cancel-a-reopened-sale');
      await confirmBack.click();
      await page.getByText(/wait for inspection before they can be sold/).waitFor();
      assert.equal((await one('SELECT status FROM physical_inventory WHERE id = $1', [unit])).status, 'INSPECTION_REQUIRED');
      await picture(page, 'phone-14-reopened-sale-cancelled');
      clean(made);
    } finally { await context.close(); }
    const again = await open('owner', PHONE, `${POS}/receipts/${receipt}`);
    try {
      await again.page.getByText('Not for the customer', { exact: true }).first().waitFor();
      await again.page.getByText(/entered by mistake and voided: no money was received for it/).waitFor();
      assert.equal(await again.page.getByRole('button', { name: 'Download PDF' }).count(), 0, 'no customer copy is offered');
      await picture(again.page, 'phone-12-receipt-of-a-voided-payment-not-for-customer');
      clean(again);
    } finally { await again.context.close(); }
  });

  it('reversing a kept deposit whose tax had been reviewed asks the owner to review the tax adjustment again, once (desktop)', async () => {
    const unit = await piece('70.00');
    const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { amount: '25.00', method: 'ZELLE', complete: false, terms: { terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' } });
    const seen = (await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json()).entry_count;
    const kept = await post(`/api/sales/${id}/forfeit`, { client_request_id: `pos9e2e-keep-${RUN}-${n++}`, entries_seen: seen, amount: '25.00', reason: 'Synthetic: the customer withdrew the order', confirm: true });
    await post(`/api/admin/forfeitures/${kept.forfeitures[0].id}/tax-review`, { note: 'Synthetic: kept as income; no tax change made', tax_adjustment: '1.75' });
    await post(`/api/sales/${id}/cancel`, { reason: 'Synthetic: the deposit was kept' });
    const made = await open('owner', DESKTOP, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      await page.getByRole('button', { name: /This deposit was retained by mistake: reverse it/ }).click();
      await page.getByLabel('Why was it a mistake?').fill('Synthetic: the customer was entitled to it back');
      await page.getByLabel(/^What shows it was a mistake/).fill('Synthetic: see the agreement note');
      await page.getByLabel('I confirm this was entered by mistake').check();
      await page.getByRole('button', { name: 'Reverse it' }).click();
      await page.getByText(/The tax adjustment needs your review again/).waitFor();
      assert.equal(await count("SELECT count(*)::int AS n FROM finance_entries", []), 0, 'nothing was calculated or entered');
      await picture(page, 'desktop-24-reversed-deposit-tax-adjustment-needs-review');
      await page.getByRole('button', { name: 'Record the tax review of the reversal' }).click();
      await page.getByLabel('What was decided').fill('Synthetic: the adjustment is withdrawn');
      await page.getByLabel(/^Tax adjustment you are making/).fill('0.00');
      await page.getByRole('button', { name: 'Save the review' }).click();
      await page.getByText(/Tax adjustment after the reversal reviewed by/).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Record the tax review of the reversal' }).count(), 0, 'recorded once');
      assert.equal(await count('SELECT count(*)::int AS n FROM deposit_reversal_tax_reviews WHERE sale_id = $1', [id]), 1);
      await picture(page, 'desktop-25-reversed-deposit-tax-adjustment-reviewed');
      clean(made);
    } finally { await context.close(); }
  });

  it('money once paid in full keeps that protection after one cent goes back: nothing to keep or restate (desktop and phone)', async () => {
    const paidThenOneCentBack = async (terms) => {
      const unit = await piece('50.00');
      const id = await sale([{ line_type: 'UNIT', physical_inventory_id: unit }], { complete: false, terms });
      const now = await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json();
      await post(`/api/payments/${now.payments[0].id}/refund`, { client_request_id: `pos9e2e-cent-${RUN}-${n++}`, method: 'CASH', amount: '0.01',
        reason: 'Synthetic: one cent handed back', override_non_refundable: terms.terms === 'NON_REFUNDABLE', entries_seen: now.entry_count });
      return id;
    };
    const id = await paidThenOneCentBack({ terms: 'REFUNDABLE', note: 'Synthetic: told at the stand' });
    for (const width of [DESKTOP, PHONE]) {
      const made = await open('owner', width, `${POS}/sales/${id}`);
      const { page, context } = made;
      try {
        const panel = page.getByRole('region', { name: 'Deposit', exact: true });
        await panel.getByText('This sale was paid in full before money was returned, so none of it can be retained').waitFor();
        assert.equal(await panel.getByRole('button', { name: /Retain the deposit/ }).count(), 0);
        assert.equal(await panel.getByText('The customer is not going ahead?').count(), 0);
        assert.equal(await panel.getByRole('button', { name: /what the customer was told/ }).count(), 0, 'no way to declare it non-refundable afterwards');
        assert.equal(await page.getByText('Retain the deposit if you are keeping it').count(), 0, 'the hint below does not offer it either');
        await picture(page, `${width === PHONE ? 'phone' : 'desktop'}-26-paid-in-full-then-one-cent-back`);
        clean(made);
      } finally { await context.close(); }
    }
    // Asked directly, the server says the same, with or without saying the terms are overridden.
    for (const override_terms of [false, true]) {
      const now = await (await fetch(`${BACK}/api/sales/${id}`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json();
      const r = await fetch(`${BACK}/api/sales/${id}/forfeit`, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_request_id: `pos9e2e-keep-${RUN}-${n++}`, amount: '1.00', reason: 'Synthetic: the customer did not collect', confirm: true, override_terms, entries_seen: now.entry_count }) });
      assert.deepEqual([r.status, (await r.json()).code], [409, 'PAID_IN_FULL_NOT_DISCLOSED']);
    }
    assert.equal(await count('SELECT count(*)::int AS n FROM deposit_forfeitures WHERE sale_id = $1', [id]), 0);

    // A customer who was told, before paying, keeps being someone who was told.
    const told = await paidThenOneCentBack({ terms: 'NON_REFUNDABLE', note: 'Synthetic: told at the stand' });
    const made = await open('owner', DESKTOP, `${POS}/sales/${told}`);
    try {
      const panel = made.page.getByRole('region', { name: 'Deposit', exact: true });
      await panel.getByText('The customer is not going ahead?').click();
      await panel.getByText('Because the customer was told the money is non-refundable').waitFor();
      assert.equal(await panel.getByRole('button', { name: /Retain the deposit/ }).count(), 1);
      await picture(made.page, 'desktop-27-told-non-refundable-then-one-cent-back');
      clean(made);
    } finally { await made.context.close(); }
  });
});
