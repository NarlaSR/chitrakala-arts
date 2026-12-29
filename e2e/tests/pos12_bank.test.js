'use strict';
// ARCH-POS-01 (POS-11) on the screens: bringing in a bank file and a card report, matching them, unmatching, the summary
// and what the profit report says, on a desktop and on a phone. Every name, figure, column name and file is invented; no
// bank's real export format is claimed. Disposable environment only: statement and sales records can never be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');

const POS = '/ckk-secure-admin/pos';
// Four digits: a longer number beside an account word would be cut down as if it were an account number.
const RUN = String(Date.now() % 10000).padStart(4, '0');
const BANK_LAST4 = RUN;
const CARD_LAST4 = String((Number(RUN) + 1) % 10000).padStart(4, '0');
const TYPO_LAST4 = String((Number(RUN) + 2) % 10000).padStart(4, '0');
const PHONE = 390;
const DESKTOP = 1280;
const ACCOUNT = `Synthetic checking ${RUN}`;
const CARD_ACCOUNT = `Synthetic merchant ${RUN}`;
const csv = (rows) => rows.map((r) => r.join(',')).join('\r\n');

describe('POS-11 screens', () => {
  let browser; let pool; let ownerToken; let placeId; let today; let us; let bankCsv; let cardCsv;
  let n = 0;
  const made = {};
  const call = async (method, url, body, expect) => {
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    if (expect !== 'any') assert.ok(r.status === 200 || r.status === 201, `${method} ${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const post = (url, body, expect) => call('POST', url, body, expect);

  async function sell(amount, payment) {
    const draft = await post('/api/sales', { client_request_id: `pos12e2e-${RUN}-${n++}`, channel: 'EXHIBITION', tax_location_id: placeId,
      lines: [{ line_type: 'CUSTOM', title: `Synthetic work ${RUN}`, unit_price: amount }] });
    const held = await post(`/api/sales/${draft.id}/hold`, {});
    const paid = await post(`/api/sales/${draft.id}/payments`, { client_request_id: `pos12e2e-pay-${RUN}-${n++}`, amount: held.money.to_collect, entries_seen: 0, ...payment });
    await post(`/api/payments/${paid.payments.at(-1).id}/verify`, {});
    await post(`/api/sales/${draft.id}/complete`, {});
    return draft.id;
  }

  const open = async (width, route = `${POS}/finance`) => {
    const session = await newPage(browser, { width, height: 844, admin: true });
    await goto(session.page, route);
    return session;
  };
  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], name);
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS12', name);
    await page.setViewportSize(view);
  };
  const clean = (session) => {
    assert.deepEqual(session.blockedRequests, []);
    assert.deepEqual(session.consoleErrors.filter((e) => !/favicon|400|409|net::ERR_FAILED/i.test(e)), []);
  };
  const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();
  const bank = async (page, view) => { await tab(page, 'Bank'); if (view) await tab(page, view); };
  const line = (page, text) => page.getByTestId('open-line').filter({ hasText: text });
  const confirm = async (scope) => {
    await scope.getByRole('button', { name: 'Check this match' }).click();
    await scope.getByTestId('match-preview').waitFor();
    await scope.getByRole('button', { name: /^Confirm (match|classification)$/ }).click();
  };
  const read = async (page, { source, account, last4, content, name }) => {
    const form = page.getByTestId('import-file');
    await form.getByLabel('Statement from').selectOption(source);
    await page.waitForTimeout(600);
    const known = form.getByLabel('Account', { exact: true });
    if (await known.count()) await known.selectOption((await known.locator(`option[value="${last4}"]`).count()) ? last4 : 'new');
    if (await form.getByLabel('Account name').count()) {
      await form.getByLabel('Account name').fill(account);
      await form.getByLabel(/Last 4 digits/).fill(last4);
    }
    await form.getByLabel('CSV file').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(content, 'utf8') });
    await form.getByRole('button', { name: 'Load CSV file' }).click();
    await page.getByTestId('import-columns').waitFor();
  };

  // The made-up card file uses column names nothing could guess, so the owner names them.
  const nameColumns = async (page) => {
    const form = page.getByTestId('import-columns');
    for (const [label, column] of [['Date', 'When'], ['Description', 'What'], ['Reference or transaction id', 'Txn']]) await form.getByLabel(label, { exact: true }).selectOption(column);
    await form.getByLabel('Date format', { exact: true }).selectOption('YMD');
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token: ownerToken } = await adminLogin());
    ({ today } = (await pool.query("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today")).rows[0]);
    us = `${today.slice(5, 7)}/${today.slice(8, 10)}/${today.slice(0, 4)}`;
    const place = await post('/api/admin/tax/locations', { name: `POS12 synthetic fair ${RUN}`, kind: 'VENUE', state: 'ZZ', county_code: '995', delivery_taxable: false, delivery_exception_note: 'Synthetic: checked for tests' });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '0', local_rate_percent: '0', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
    for (const method of ['CASH', 'ZELLE']) {
      await post('/api/admin/payments/fee-rates', { method, percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'invented for testing: no fee' }, 'any');
    }
    await post('/api/admin/payments/fee-rates', { method: 'CHASE', chase_channel: 'TAP_TO_PAY', percent: '3', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'invented for testing' }, 'any');

    made.zelleRef = `ZL${RUN}`;
    made.zelleSale = await sell('45.17', { method: 'ZELLE', reference: made.zelleRef });
    made.cardSale = await sell('113.00', { method: 'CHASE', chase_channel: 'TAP_TO_PAY', reference: `CH-${RUN}` });
    made.cashSale = await sell('27.31', { method: 'CASH' });
    await post('/api/admin/finance/expenses', { client_request_id: `pos12e2e-exp-${RUN}`, nature: 'OPERATING', category: 'EXHIBITION', currency: 'USD', amount: '60.43',
      expense_date: today, description: `Synthetic stall rent ${RUN}` });

    bankCsv = csv([['Posted', 'Details', 'Amount', 'Ref'],
      [us, `Zelle from a synthetic buyer ${made.zelleRef}`, '45.17', made.zelleRef],
      [us, `Synthetic cash deposit ${RUN}`, '30.00', ''],
      [us, `Synthetic stall payment ${RUN}`, '-60.43', ''],
      [us, `Synthetic card payout ${RUN}`, '110.05', ''],
      [us, `Synthetic transfer to savings ${RUN} account 000123456789`, '-500.00', ''],
      [us, `Synthetic ATM deposit ${RUN}`, '20.00', ''],
      [us, `Synthetic ATM deposit ${RUN}`, '20.00', ''],
      ['13/45/2026', `Synthetic unreadable row ${RUN}`, '1.00', '']]);
    cardCsv = csv([['When', 'Kind', 'What', 'Gross', 'Fee', 'Net', 'Txn', 'Batch'],
      [today, 'Sale', `Synthetic tap ${RUN}`, '113.00', '2.95', '110.05', `T-${RUN}`, `B-${RUN}`],
      [today, 'Chargeback', `Synthetic dispute ${RUN}`, '-45.00', '', '', `CB-${RUN}`, ''],
      [today, 'Deposit', `Synthetic payout total ${RUN}`, '110.05', '', '', '', `B-${RUN}`]]);
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = $1', [placeId]);
      await pool.end();
    }
  });

  it('desktop: import with preview and approval, matching, unmatching, summary and profit', async () => {
    const session = await open(DESKTOP);
    const { page, context } = session;
    try {
      await page.getByTestId('profit-summary').waitFor();
      await bank(page);
      await page.getByRole('heading', { name: /Statement lines to match/ }).waitFor();
      await picture(page, 'desktop-01-nothing-to-match-yet');

      await tab(page, 'Import');
      await read(page, { source: 'BANK', account: ACCOUNT, last4: BANK_LAST4, content: bankCsv, name: 'synthetic-bank.csv' });
      await picture(page, 'desktop-02-bank-columns');
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      const preview = page.getByTestId('import-preview');
      await preview.waitFor();
      const approve = preview.getByRole('button', { name: /Approve: record 7 line/ });
      assert.equal(await approve.isDisabled(), true, 'an unreadable row is not skipped silently');
      await picture(page, 'desktop-03-bank-preview-with-unreadable-row');
      assert.equal((await pool.query('SELECT count(*)::int n FROM bank_transactions WHERE account_ref = $1', [ACCOUNT])).rows[0].n, 0, 'a preview records nothing');
      await preview.getByLabel(/Exclude the 1 row/).check();
      assert.equal(await approve.isDisabled(), true, 'leaving a row out is explained first');
      await preview.getByLabel(/Reason for excluding them/).fill('Synthetic: a broken row in the test file');
      await approve.click();
      await page.getByText('Recorded 7 statement lines').waitFor();

      await read(page, { source: 'CHASE', account: CARD_ACCOUNT, last4: CARD_LAST4, content: cardCsv, name: 'synthetic-card.csv' });
      await nameColumns(page);
      await picture(page, 'desktop-04-card-columns-and-kinds');
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      await preview.waitFor();
      await picture(page, 'desktop-05-card-preview');
      await preview.getByRole('button', { name: /Approve: record 2 line/ }).click();
      await page.getByText('Recorded 2 statement lines').waitFor();

      // The same bank file again: everything is known, and nothing can be approved.
      await read(page, { source: 'BANK', account: ACCOUNT, last4: BANK_LAST4, content: bankCsv, name: 'synthetic-bank.csv' });
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      await preview.waitFor();
      await preview.getByText('This exact file was already approved').waitFor();
      assert.equal(await preview.getByRole('button', { name: /Approve: record 0 line/ }).isDisabled(), true);
      await picture(page, 'desktop-06-same-file-again');

      // The same file under mistyped digits: the account must be confirmed as new and every line is held.
      await read(page, { source: 'BANK', account: `Synthetic second ${RUN}`, last4: TYPO_LAST4, content: bankCsv, name: 'synthetic-bank.csv' });
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      await preview.getByLabel(/This is a different account from/).waitFor();
      assert.equal(await preview.getByRole('button', { name: /Approve: record 0 line/ }).isDisabled(), true);
      await picture(page, 'desktop-06b-look-alikes-under-another-account');
      assert.equal((await pool.query("SELECT count(*)::int n FROM bank_transactions WHERE raw::text LIKE '%000123456789%' OR description LIKE '%000123456789%'")).rows[0].n, 0, 'no account number is kept');

      await tab(page, 'To match');
      await line(page, `Synthetic dispute ${RUN}`).getByText('Chargeback: review').waitFor();
      await picture(page, 'desktop-07-to-match-with-suggestions');

      const zelle = line(page, `synthetic buyer ${made.zelleRef}`);
      await zelle.getByRole('button', { name: /Strong match suggested:/ }).click();
      await zelle.getByRole('button', { name: 'Check this match' }).click();
      await zelle.getByTestId('match-preview').waitFor();
      await picture(page, 'desktop-08-suggestion-checked-before-confirming');
      await zelle.getByRole('button', { name: 'Confirm match' }).click();
      await page.getByText('Matched. It can be undone').waitFor();
      await zelle.waitFor({ state: 'detached' });

      const tap = line(page, `Synthetic tap ${RUN}`);
      await tap.getByRole('button', { name: /sale #/ }).first().click();
      await confirm(tap);
      await tap.waitFor({ state: 'detached' });

      const payout = line(page, `Synthetic card payout ${RUN}`);
      await payout.getByRole('button', { name: /Equals the net of 1 card transaction/ }).click();
      await payout.getByRole('button', { name: 'Check this match' }).click();
      await payout.getByText('(net of fee)').waitFor();
      await picture(page, 'desktop-09-card-deposit-with-its-transactions');
      await payout.getByRole('button', { name: 'Confirm match' }).click();
      await payout.waitFor({ state: 'detached' });

      // Cash put in the bank with a little extra: the difference is shown before and after.
      const cash = line(page, `Synthetic cash deposit ${RUN}`);
      await cash.getByRole('button', { name: 'Match manually' }).click();
      // A bare sale number also matches dates, amounts and references: that sale is listed first all the same.
      await cash.getByLabel(/Find \(sale number/).fill(String(made.cashSale));
      assert.match(await cash.getByRole('checkbox').first().evaluate((box) => box.closest('label').innerText), new RegExp(`sale #${made.cashSale}(?!\\d)`));
      await cash.getByRole('checkbox', { name: new RegExp(`sale #${made.cashSale}`) }).check();
      await cash.getByRole('button', { name: 'Check this match' }).click();
      await cash.getByText('Still unresolved afterwards').waitFor();
      await picture(page, 'desktop-10-partial-match-difference-shown');
      await cash.getByRole('button', { name: 'Confirm match' }).click();
      await line(page, `Synthetic cash deposit ${RUN}`).getByText('Unresolved: $2.69').waitFor();

      // A wrong choice is refused in words, then the transfer is explained.
      const transfer = line(page, `Synthetic transfer to savings ${RUN}`);
      await transfer.getByRole('button', { name: 'Match manually' }).click();
      await transfer.getByRole('button', { name: 'Classify other transaction' }).click();
      await transfer.getByRole('combobox', { name: /^Classification/ }).selectOption('OWNER_FUNDING');
      await transfer.getByLabel('Reason for classification').fill('Synthetic: moved to savings');
      await transfer.getByRole('button', { name: 'Check this match' }).click();
      await transfer.getByRole('alert').getByText('money coming in').waitFor();
      await picture(page, 'desktop-11-wrong-direction-refused');
      await transfer.getByRole('combobox', { name: /^Classification/ }).selectOption('INTERNAL_TRANSFER');
      await confirm(transfer);
      await transfer.waitFor({ state: 'detached' });

      await tab(page, 'Matched');
      const row = page.getByTestId('match-row').filter({ hasText: `Synthetic card payout ${RUN}` });
      await row.getByRole('button', { name: 'Undo match' }).click();
      await row.getByLabel('Reason for undoing the match').fill('Synthetic: checking it again');
      await row.getByRole('button', { name: 'Undo match', exact: true }).click();
      await page.getByText('Match undone. The money records are unchanged').waitFor();
      await picture(page, 'desktop-12-matched-and-unmatched');

      await tab(page, 'Summary');
      await page.getByTestId('card-summary').waitFor();
      const data = await call('GET', `/api/admin/finance/bank/summary?from=${today.slice(0, 4)}-01-01&to=${today}`);
      const shown = await page.getByTestId('card-summary').innerText();
      const usd = (v) => `${String(v).startsWith('-') ? '−' : ''}$${Number(String(v).replace('-', '')).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      for (const figure of [data.card.gross, data.card.fees, data.card.net, data.card.awaiting_deposit]) assert.ok(shown.includes(usd(figure)), `the screen shows ${figure}`);
      assert.equal(data.card.balances, true);
      await picture(page, 'desktop-13-summary');

      // A line brought in by mistake is set aside and can be restored.
      const atm = page.getByTestId('statement-line').filter({ hasText: `Synthetic ATM deposit ${RUN}` }).first();
      await atm.getByRole('button', { name: 'Recorded by mistake' }).click();
      await atm.getByLabel('Why is this line wrong?').fill('Synthetic: shown twice by mistake');
      await atm.getByRole('button', { name: 'Exclude line' }).click();
      await page.getByText('Excluded. It stays in the records.').waitFor();
      await page.getByLabel('Show').selectOption('EXCLUDED');
      await picture(page, 'desktop-14-line-set-aside');

      // Money that left the account takes a fuller reason and a confirmation.
      await page.getByLabel('Show').selectOption('open');
      const stall = page.getByTestId('statement-line').filter({ hasText: `Synthetic stall payment ${RUN}` });
      await stall.getByRole('button', { name: 'Recorded by mistake' }).click();
      await stall.getByLabel(/Why is this money not to be counted/).fill('Synthetic: too short');
      assert.equal(await stall.getByRole('button', { name: 'Exclude line' }).isDisabled(), true);
      await stall.getByLabel(/Why is this money not to be counted/).fill('Synthetic: paid for the stall from the wrong account');
      assert.equal(await stall.getByRole('button', { name: 'Exclude line' }).isDisabled(), true, 'the amount is confirmed too');
      await picture(page, 'desktop-14b-money-out-needs-a-reason');
      await stall.getByRole('button', { name: 'Cancel' }).click();

      await tab(page, 'Profit');
      await page.getByTestId('statement-open').waitFor();
      await page.getByText(/chargebacks? on the card statement awaits? your review/).waitFor();
      await picture(page, 'desktop-15-profit-says-what-statements-show');

      // Money left out of a card file is explained, and setting that file aside is confirmed.
      await tab(page, 'Bank');
      await tab(page, 'Import');
      const leftCsv = csv([['When', 'Kind', 'What', 'Gross', 'Fee', 'Net', 'Txn', 'Batch'],
        [today, 'Sale', `Synthetic second tap ${RUN}`, '7.00', '0.20', '6.80', `T2-${RUN}`, ''],
        [today, 'Refund', `Synthetic refund left out ${RUN}`, '-80.00', '', '', `R2-${RUN}`, '']]);
      await read(page, { source: 'CHASE', account: CARD_ACCOUNT, last4: CARD_LAST4, content: leftCsv, name: 'synthetic-left-out.csv' });
      await nameColumns(page);
      await page.getByTestId('import-columns').getByLabel(/.Refund. is/).selectOption('IGNORE');
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      const second = page.getByTestId('import-preview');
      await second.getByText(/you chose to exclude (is|are) not a payout or total/).waitFor();
      const approveSecond = second.getByRole('button', { name: /Approve: record 1 line/ });
      assert.equal(await approveSecond.isDisabled(), true, 'money left out is explained first');
      await picture(page, 'desktop-16-leaving-money-out-needs-a-reason');
      await second.getByLabel(/Reason for excluding them/).fill('Synthetic: that refund was entered by hand');
      await approveSecond.click();
      const file = page.locator('li', { hasText: 'synthetic-left-out.csv' });
      await file.getByRole('button', { name: 'Reverse import' }).click();
      await file.getByLabel(/Why is this money not to be counted/).fill('Synthetic: a test export, not a real one');
      assert.equal(await file.getByRole('button', { name: 'Exclude unmatched lines' }).isDisabled(), true, 'the rows left out are confirmed too');
      await picture(page, 'desktop-17-setting-aside-a-file-with-rows-left-out');
      await file.getByRole('button', { name: 'Cancel' }).click();
      clean(session);
    } finally { await context.close(); }
  });

  it('phone: the same screens fit without scrolling sideways', async () => {
    const session = await open(PHONE);
    const { page, context } = session;
    try {
      await page.getByTestId('profit-summary').waitFor();
      await bank(page);
      await line(page, `Synthetic dispute ${RUN}`).waitFor();
      await picture(page, 'phone-01-to-match');
      const payout = line(page, `Synthetic card payout ${RUN}`);
      await payout.getByRole('button', { name: /Equals the net/ }).click();
      await payout.getByRole('button', { name: 'Check this match' }).click();
      await payout.getByTestId('match-preview').waitFor();
      await picture(page, 'phone-02-deposit-before-confirming');
      await payout.getByRole('button', { name: 'Close' }).click();
      const dispute = line(page, `Synthetic dispute ${RUN}`);
      await dispute.getByRole('button', { name: 'Match manually' }).click();
      await picture(page, 'phone-03-choosing-what-a-chargeback-is');
      await dispute.getByRole('button', { name: 'Close' }).click();

      await tab(page, 'Import');
      await read(page, { source: 'CHASE', account: CARD_ACCOUNT, last4: CARD_LAST4, content: cardCsv, name: 'synthetic-card.csv' });
      await nameColumns(page);
      await page.getByTestId('import-columns').getByRole('button', { name: 'Preview' }).click();
      await page.getByTestId('import-preview').waitFor();
      await picture(page, 'phone-04-import-preview-of-a-known-file');
      await tab(page, 'Matched');
      await page.getByTestId('match-row').first().waitFor();
      await picture(page, 'phone-05-matched');
      await tab(page, 'Summary');
      await page.getByTestId('card-summary').waitFor();
      await picture(page, 'phone-06-summary');
      clean(session);
    } finally { await context.close(); }
  });
});
