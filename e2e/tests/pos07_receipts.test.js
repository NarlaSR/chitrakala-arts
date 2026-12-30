'use strict';
// ARCH-POS-01 (POS-7) on the screens: receipts on a phone and on a desktop. The email service is a mock this test runs
// on the loopback port the backend was given (run-ci.js), so nothing is delivered. Every person and figure is invented.
// Disposable environment only: receipts can never be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK, EVIDENCE } = require('../lib/env');

const jwt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'jsonwebtoken'));
const POS = '/ckk-secure-admin/pos';
const MAIL_PORT = 5109;
const RUN = `${process.pid}-${Date.now()}`;
const PLACE = `POS7 synthetic fair ${RUN}`;
const STAFF = { id: `e2e-pos7-${RUN}`, username: `e2e-pos7-seller-${RUN}` };
const PHONE = 390;
const DESKTOP = 1280;

describe('POS-7 screens', () => {
  let browser; let pool; let ownerToken; let staffToken; let placeId; let mail;
  const sent = [];
  let mode = 'ok';
  let n = 0;

  const post = async (url, body, token = ownerToken) => {
    const r = await fetch(`${BACK}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const json = await r.json();
    assert.ok(r.status === 200 || r.status === 201, `${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const custom = (title, price, extra = {}) => ({ line_type: 'CUSTOM', title, unit_price: price, ...extra });
  // A sale with part or all of its money in, made through the API: the selling screens are POS-6's tests.
  async function sale(lines, { amount, complete = true, method = 'CASH', customer, reference, tendered } = {}) {
    const draft = await post('/api/sales', { client_request_id: `pos7e2e-${RUN}-${n++}`, channel: 'EXHIBITION', tax_location_id: placeId, lines, ...(customer ? { customer } : {}) });
    const held = await post(`/api/sales/${draft.id}/hold`, {});
    const paid = await post(`/api/sales/${draft.id}/payments`, { client_request_id: `pos7e2e-pay-${RUN}-${n++}`, method, amount: amount || held.money.to_collect, entries_seen: 0, ...(reference ? { reference } : {}), ...(tendered ? { cash_tendered: tendered } : {}) }, staffToken);
    await post(`/api/payments/${paid.payments[0].id}/verify`, {}, staffToken);
    if (complete) await post(`/api/sales/${draft.id}/complete`, {}, staffToken);
    return draft.id;
  }

  async function open(width, route, { owner = false } = {}) {
    const made = await newPage(browser, { width, height: 844, admin: owner });
    // The phone's share sheet and the print dialog cannot be driven, so the test records what they were given.
    await made.context.addInitScript(([t, u]) => {
      if (t) { localStorage.setItem('authToken', t); localStorage.setItem('user', u); }
      window.__shared = []; window.__printed = 0;
      navigator.canShare = () => true;
      navigator.share = async (data) => { window.__shared.push(data.files.map((f) => [f.name, f.type, f.size])); };
      window.print = () => { window.__printed += 1; };
    }, owner ? [null, null] : [staffToken, JSON.stringify({ id: STAFF.id, username: STAFF.username, role: 'staff' })]);
    await goto(made.page, route);
    return made;
  }
  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], name);
    assert.deepEqual(health.brokenImages, [], name);
    // A whole-page picture is taken with the window as tall as the page, so the bar that stays at the foot of a phone
    // screen is pictured at the foot of the page and not across the middle of it.
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS7', name);
    await page.setViewportSize(view);
  };
  // The bar holds the ways of handing over and nothing that could make it swallow the screen.
  const barIsSmall = async (page, what) => {
    const bar = page.getByRole('group', { name: 'Give the receipt' });
    assert.ok((await bar.boundingBox()).height <= 90, `${what}: the bar stays small (${(await bar.boundingBox()).height}px)`);
    for (const button of await bar.getByRole('button').all()) {
      const clipped = await button.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(clipped, false, `${what}: ${await button.innerText()} fits its button`);
    }
  };
  const clean = (made) => {
    assert.deepEqual(made.blockedRequests, []);
    assert.deepEqual(made.consoleErrors.filter((e) => !/favicon|409|403|net::ERR_FAILED/i.test(e)), []);
  };
  const send = (page) => page.getByRole('button', { name: /^Send (receipt|again)$/ });
  // On a phone the ways of handing a receipt over stay on screen wherever the page is scrolled to.
  const barStays = async (page, what) => {
    const bar = page.getByRole('group', { name: 'Give the receipt' });
    for (const to of [0, 0.5, 1]) {
      await page.evaluate((f) => window.scrollTo(0, (document.documentElement.scrollHeight - window.innerHeight) * f), to);
      const box = await bar.boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 845, `${what}: the actions are on screen when scrolled to ${to} (${JSON.stringify(box)})`);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    const state = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8'));
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ($1, $2, 'not-used-here', 'staff')", [STAFF.id, STAFF.username]);
    staffToken = jwt.sign({ id: STAFF.id, username: STAFF.username, role: 'staff' }, state.jwt, { expiresIn: '1h' });
    const place = await post('/api/admin/tax/locations', { name: PLACE, kind: 'VENUE', state: 'WY', county_code: '999', delivery_taxable: false, delivery_exception_note: 'Invented: rule checked for the test' });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '5', local_rate_percent: '2', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
    mail = http.createServer((req, res) => {
      let data = '';
      req.on('data', (d) => { data += d; });
      req.on('end', () => {
        sent.push(JSON.parse(data));
        if (mode === 'drop') { req.socket.destroy(); return; }
        res.writeHead(mode === 'refuse' ? 422 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mode === 'refuse' ? { name: 'validation_error', message: 'synthetic refusal' } : { id: `mock-${sent.length}` }));
      });
    });
    await new Promise((resolve, reject) => { mail.once('error', reject); mail.listen(MAIL_PORT, '127.0.0.1', resolve); });
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (mail) mail.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = $1', [placeId]);
      await pool.query('UPDATE users SET active = false WHERE id = $1', [STAFF.id]).catch(() => {});
      await pool.end();
    }
  });

  it('on a phone: a completed sale has its receipt already; download, share, print and email it', async () => {
    const id = await sale([custom('POS7 synthetic peacock painting', '200.00', { discount_amount: '20.00', discount_reason: 'synthetic-reason' }),
      custom('POS7 synthetic lotus panel', '80.00')], { customer: { name: 'Synthetic Visitor', email: 'visitor@example.invalid' } });
    const made = await open(PHONE, `${POS}/sales/${id}`);
    const { page, context } = made;
    try {
      const link = page.getByRole('link', { name: 'Give the receipt: print, share or email' });
      await link.waitFor();
      assert.equal(await page.getByRole('button', { name: /Issue/ }).count(), 0, 'nothing to press: it was issued on completion');
      const box = await link.boundingBox();
      assert.ok(box.y + box.height <= 844, 'reachable without scrolling');
      await picture(page, 'phone-1-completed-sale');
      await link.click();
      const preview = page.getByRole('article', { name: 'Receipt preview' });
      await preview.waitFor();
      const receiptUrl = new URL(page.url()).pathname;
      const number = /SCV-\d{4}-\d{5}/.exec(await page.locator('h1').innerText())[0];
      const text = await preview.innerText();
      for (const expected of ['Sainar Chitrakala Ventures', 'Operated by Sainar Ventures Group LLC', 'Paid in full', 'POS7 synthetic peacock painting',
        'discount −$20.00', 'Sales tax (state 5% + local 2%)', '$278.20', 'Cash', 'Net payment', PLACE]) assert.ok(text.includes(expected), `preview says ${expected}: ${text}`);
      assert.doesNotMatch(await page.innerText('.pos-page'), /\bfee|\bcost|profit|synthetic-reason/i);
      await picture(page, 'phone-2-receipt');
      await barStays(page, 'receipt');
      await barIsSmall(page, 'receipt');
      await page.screenshot({ path: path.join(EVIDENCE, 'POS7', 'phone-2b-receipt-first-screen.png') });

      const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Download PDF' }).click()]);
      assert.equal(download.suggestedFilename(), `${number}.pdf`);
      const file = fs.readFileSync(await download.path());
      assert.equal(file.subarray(0, 8).toString(), '%PDF-1.4');
      await page.getByRole('button', { name: 'Share PDF' }).click();
      assert.deepEqual(await page.evaluate(() => window.__shared), [[[`${number}.pdf`, 'application/pdf', file.length]]]);
      await page.getByRole('button', { name: 'Print' }).click();
      assert.equal(await page.evaluate(() => window.__printed), 1);
      await page.emulateMedia({ media: 'print' });
      for (const hidden of ['.pos-nav', '.pos-page > h1', '.pos-actionbar', 'section[aria-label="Receipt actions"]', 'section[aria-label="Email receipt"]']) {
        assert.equal(await page.locator(hidden).isVisible(), false, `not printed: ${hidden}`);
      }
      assert.equal(await preview.isVisible(), true);
      await shot(page, 'POS7', 'phone-3-print-layout');
      await page.emulateMedia({ media: 'screen' });
      const printed = (await page.pdf({ preferCSSPageSize: true })).toString('latin1');
      assert.match(printed, /\/MediaBox \[0 0 612 792\]/, 'printing from the screen asks for US Letter');
      assert.equal((printed.match(/\/Type \/Page\b/g) || []).length, 1, 'on one sheet');

      await page.getByRole('button', { name: 'Email' }).click();
      assert.equal(await page.evaluate(() => document.activeElement.type), 'email', 'Email takes you to the address');

      assert.equal(await page.getByLabel('Customer’s email address').inputValue(), 'visitor@example.invalid');
      const before = sent.length;
      await send(page).dblclick();
      await page.getByText('The email service accepted the receipt. Delivery is unconfirmed. Ask the recipient at visitor@example.invalid', { exact: false }).waitFor();
      assert.equal(sent.length, before + 1, 'a double tap sends once');
      assert.equal(sent[before].attachments[0].filename, `${number}.pdf`);
      await send(page).click();
      await page.getByRole('region', { name: 'Email receipt' }).getByRole('alert').filter({ hasText: 'less than a minute ago' }).waitFor();
      await barIsSmall(page, 'refused email');
      await page.getByText('ask the owner to send it', { exact: false }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Send anyway' }).count(), 0, 'a seller cannot pass the safeguard');
      assert.equal(sent.length, before + 1);

      mode = 'refuse';
      await page.getByLabel('Customer’s email address').fill('refused@example.invalid');
      await send(page).click();
      await page.getByText('The email was not sent. The sale is not affected.', { exact: false }).waitFor();
      await page.getByRole('list', { name: 'Sending history' }).getByText('Not accepted by the email service', { exact: false }).waitFor();
      mode = 'drop';
      await page.getByLabel('Customer’s email address').fill('lost@example.invalid');
      await send(page).click();
      await page.getByText('may or may not have gone', { exact: false }).waitFor();
      mode = 'ok';
      const history = await page.getByRole('list', { name: 'Sending history' }).innerText();
      assert.match(history, /Not known whether the email service accepted it[\s\S]*Not accepted by the email service[\s\S]*Accepted by the email service, delivery unconfirmed/);
      assert.doesNotMatch(history, /\bSent\b/, 'nothing claims it arrived');
      await picture(page, 'phone-4-email-history');

      // Later: from Sales history to the same receipt. No second receipt is offered.
      await page.getByRole('link', { name: 'Sales', exact: true }).click();
      await page.getByRole('button', { name: 'Completed' }).click(); // the screen opens on what is unfinished
      await page.locator(`a[href$="${POS}/sales/${id}"]`).first().click();
      const card = page.getByRole('region', { name: 'Receipts' });
      await card.getByText(number, { exact: false }).waitFor();
      assert.equal(await page.getByRole('button', { name: /Issue/ }).count(), 0);
      await picture(page, 'phone-5-sale-with-receipt');
      await card.getByRole('link', { name: new RegExp(number) }).click();
      await preview.waitFor();
      assert.equal(new URL(page.url()).pathname, receiptUrl);
      clean(made);
    } finally { mode = 'ok'; await context.close(); }
  });

  it('the owner can send past the one-minute safeguard by saying why', async () => {
    const id = await sale([custom('POS7 synthetic heron study', '50.00')], { customer: { name: 'Synthetic Visitor', email: 'again@example.invalid' } });
    const [issued] = (await (await fetch(`${BACK}/api/sales/${id}/receipts`, { headers: { Authorization: `Bearer ${ownerToken}` } })).json()).receipts;
    const made = await open(PHONE, `${POS}/receipts/${issued.id}`, { owner: true });
    const { page, context } = made;
    try {
      await page.getByRole('article', { name: 'Receipt preview' }).waitFor();
      const before = sent.length;
      await send(page).click();
      await page.getByText('Ask the recipient at again@example.invalid', { exact: false }).waitFor();
      await send(page).click();
      const anyway = page.getByRole('form', { name: 'Send anyway' });
      await barIsSmall(page, 'owner override');
      await anyway.getByLabel(/Why send it again now/).fill('synthetic: the customer did not receive it');
      await picture(page, 'phone-8-owner-send-anyway');
      await anyway.getByRole('button', { name: 'Send anyway' }).click();
      await page.getByRole('list', { name: 'Sending history' }).getByText('owner’s override', { exact: false }).waitFor();
      assert.equal(sent.length, before + 2);
      assert.equal(await page.getByRole('form', { name: 'Send anyway' }).count(), 0);
      clean(made);
    } finally { await context.close(); }
  });

  it('part payment receipts are plainly not paid ones, and each shows what is new', async () => {
    const id = await sale([custom('POS7 synthetic commissioned mandala', '600.00')], { amount: '200.00', complete: false, method: 'ZELLE', reference: `SYN7-${RUN}`,
      customer: { name: 'Synthetic Visitor', phone: '555-010-0100' } });
    for (const [width, label] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
      const made = await open(width, `${POS}/sales/${id}`);
      const { page, context } = made;
      try {
        if (label === 'phone') {
          await page.getByRole('button', { name: 'Issue partial payment receipt' }).click();
        } else {
          await page.getByRole('region', { name: 'Receipts' }).getByRole('link').first().click();
        }
        const preview = page.getByRole('article', { name: 'Receipt preview' });
        await preview.waitFor();
        const text = await preview.innerText();
        for (const expected of ['Partial payment receipt', 'Partial payment — not paid in full', 'Balance due $442.00', '$200.00', 'has not been paid', 'No deposit terms were recorded.']) {
          assert.ok(text.toLowerCase().includes(expected.toLowerCase()), `preview says ${expected}: ${text}`);
        }
        assert.doesNotMatch(text, /^Paid in full/m);
        assert.equal(await page.getByLabel('Customer’s email address').inputValue(), '');
        await picture(page, `${label}-6-part-payment`);
        clean(made);
      } finally { await context.close(); }
    }

    // A second instalment, in cash with change.
    await post(`/api/sales/${id}/payments`, { client_request_id: `pos7e2e-pay-${RUN}-${n++}`, method: 'CASH', amount: '150.00', cash_tendered: '160.00', entries_seen: 2 }, staffToken)
      .then((s) => post(`/api/payments/${s.payments[1].id}/verify`, {}, staffToken));
    for (const [width, label] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
      const made = await open(width, `${POS}/sales/${id}`);
      const { page, context } = made;
      try {
        const card = page.getByRole('region', { name: 'Receipts' });
        if (label === 'phone') await page.getByRole('button', { name: 'Issue partial payment receipt' }).click();
        else {
          await card.getByText('new $150.00, paid to date $350.00, balance due $292.00', { exact: false }).waitFor();
          await card.getByRole('link').first().click();
        }
        const preview = page.getByRole('article', { name: 'Receipt preview' });
        await preview.waitFor();
        const text = await preview.innerText();
        for (const expected of [/Amount paid on earlier receipts \(latest SCV-\d{4}-\d{5}\)\s+\$200\.00/, /New on this receipt\s+\$150\.00/, /Amount paid to date\s+\$350\.00/,
          /Balance due\s+\$292\.00/, /Cash tendered \$160\.00 · Change given \$10\.00 · Net payment \$150\.00/, /On an earlier receipt/]) {
          assert.match(text, expected);
        }
        await picture(page, `${label}-9-second-part-payment`);
        clean(made);
      } finally { await context.close(); }
    }
  });

  it('a receipt the PDF cannot print is given out only after English wording is confirmed; long ones fit', async () => {
    const lines = [...Array.from({ length: 13 }, (_, i) => custom(`POS7 synthetic miniature ${i + 1} पेंटिंग with a long descriptive title that wraps`, '10.00')),
      custom('POS7 synthetic సంప్రదాయ నెమలి చిత్రం 中文', '10.00')];
    const id = await sale(lines, { customer: { name: 'శ్రీమతి లక్ష్మీ ప్రసాద్', email: 'a-very-long-synthetic-address-for-layout-testing@example.invalid' } });
    const issued = await post(`/api/sales/${id}/receipts`, {}, staffToken);
    const english = 'POS7 synthetic traditional peacock painting';
    // Until the wording is confirmed there is nothing to hand over with, on either width, and printing gives no receipt.
    for (const [width, label] of [[DESKTOP, 'desktop'], [PHONE, 'phone']]) {
      const made = await open(width, `${POS}/receipts/${issued.id}`);
      const { page, context } = made;
      try {
        const form = page.getByRole('form', { name: 'English wording' });
        await form.waitFor();
        assert.equal(await page.getByRole('button', { name: /Download|Share|Print|Send|Email/ }).count(), 0, 'nothing gives it out yet');
        await picture(page, `${label}-10-wording-needed`);
        await page.emulateMedia({ media: 'print' });
        assert.equal(await page.getByRole('article', { name: 'Receipt preview' }).isVisible(), false);
        assert.equal(await page.getByText('This receipt is not ready to give out', { exact: false }).isVisible(), true);
        await page.emulateMedia({ media: 'screen' });
        if (label === 'phone') {
          await form.getByLabel(/^Item:/).fill(english);
          await form.getByRole('button', { name: 'Confirm wording' }).click();
          await page.waitForTimeout(400);
          assert.equal(await form.count(), 1, 'not without ticking that it was checked');
          await form.getByLabel('I have checked this English wording').check();
          await form.getByRole('button', { name: 'Confirm wording' }).click();
          await page.getByRole('group', { name: 'Give the receipt' }).waitFor();
          assert.equal(await form.count(), 0);
        }
        clean(made);
      } finally { await context.close(); }
    }
    for (const [width, label] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
      const made = await open(width, `${POS}/receipts/${issued.id}`);
      const { page, context } = made;
      try {
        const preview = page.getByRole('article', { name: 'Receipt preview' });
        await preview.waitFor();
        const shown = await preview.innerText();
        assert.ok(shown.includes(english) && shown.includes('శ్రీమతి') && !/[\u4E00-\u9FFF]|text not shown/.test(shown), 'the preview is what the customer gets');
        await page.getByText('English wording confirmed by', { exact: false }).waitFor();
        await picture(page, `${label}-7-long-receipt`);
        if (label === 'phone') {
          await barStays(page, 'long receipt');
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 3));
          await page.screenshot({ path: path.join(EVIDENCE, 'POS7', 'phone-7b-long-receipt-mid-scroll.png') });
        } else {
          assert.equal(await page.getByRole('group', { name: 'Give the receipt' }).count(), 0, 'no bar on a wide screen');
        }
        clean(made);
      } finally { await context.close(); }
    }
  });
});
