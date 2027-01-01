// ARCH-POS-01 (POS-12) on the screens: the tax worksheet, use tax, recording a return and a payment, a correction after
// filing, an amended return, the downloads and the books, on a desktop and on a phone. Every name, rate, county and figure
// is invented. Nothing is filed or paid anywhere. Disposable environment only: filings can never be deleted.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');
const { adminLogin, BACK } = require('../lib/env');

const POS = '/ckk-secure-admin/pos';
const RUN = String(Date.now() % 10000).padStart(4, '0');
const COUNTY = '903';
const PHONE = 390;
const DESKTOP = 1280;

describe('POS-12 screens', () => {
  let browser; let pool; let token; let placeId; let today; let last;
  let n = 0;
  const made = {};

  const call = async (method, url, body, expect) => {
    const terms = method === 'POST' && /^\/api\/sales\/(\d+)\/deposit-terms$/.exec(url);
    if (terms) body = { entries_seen: (await call('GET', `/api/sales/${terms[1]}`)).entry_count, ...body };
    const r = await fetch(`${BACK}${url}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await r.json();
    if (expect !== 'any') assert.ok(r.status === 200 || r.status === 201, `${method} ${url} ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  const post = (url, body, expect) => call('POST', url, body, expect);
  const id = () => `pos13e2e-${RUN}-${Date.now()}-${n++}`;
  const day = (d) => `${last.slice(0, 8)}${String(d).padStart(2, '0')}`;

  // A record made today is moved to an earlier day: test-only time travel on the disposable database.
  async function backdate(statements) {
    const c = await pool.connect();
    try {
      await c.query('SET session_replication_role = replica');
      for (const [sql, params] of statements) await c.query(sql, params);
      await c.query('SET session_replication_role = origin');
    } finally { c.release(); }
  }
  const at = (d) => `${d}T16:00:00Z`;

  async function hold(amount) {
    const draft = await post('/api/sales', { client_request_id: id(), channel: 'EXHIBITION', tax_location_id: placeId,
      lines: [{ line_type: 'CUSTOM', title: `Synthetic work ${RUN}`, unit_price: amount }] });
    return post(`/api/sales/${draft.id}/hold`, {});
  }
  async function pay(sale, amount) {
    const now = await call('GET', `/api/sales/${sale.id}`);
    const paid = await post(`/api/sales/${sale.id}/payments`, { client_request_id: id(), method: 'CASH', amount, entries_seen: now.entry_count });
    const payment = paid.payments.at(-1);
    await post(`/api/payments/${payment.id}/verify`, {});
    return payment;
  }
  async function sell(amount, on) {
    const sale = await hold(amount);
    const payment = await pay(sale, sale.money.to_collect);
    await post(`/api/sales/${sale.id}/complete`, { fulfilment_confirmed: true });
    await backdate([
      ['UPDATE sales SET sale_date = $2, completed_at = $3, created_at = $3 WHERE id = $1', [sale.id, on, at(on)]],
      ['UPDATE payments SET received_at = $2, created_at = $2, verified_at = $2 WHERE sale_id = $1', [sale.id, at(on)]],
    ]);
    return { id: sale.id, payment };
  }

  const open = async (width) => {
    const session = await newPage(browser, { width, height: 844, admin: true });
    await goto(session.page, `${POS}/finance`);
    await session.page.getByTestId('profit-summary').waitFor();
    return session;
  };
  const picture = async (page, name) => {
    await page.waitForTimeout(700);
    const health = await layoutHealth(page);
    assert.equal(health.horizontalOverflow, false, `${name}: the page scrolls sideways ${health.overflowingElements.join(' ')}`);
    assert.deepEqual(health.overflowingElements, [], name);
    const view = page.viewportSize();
    await page.setViewportSize({ width: view.width, height: Math.max(view.height, await page.evaluate(() => document.documentElement.scrollHeight)) });
    await shot(page, 'POS13', name);
    await page.setViewportSize(view);
  };
  const clean = (session) => {
    assert.deepEqual(session.blockedRequests, []);
    assert.deepEqual(session.consoleErrors.filter((e) => !/favicon|400|409|net::ERR_FAILED/i.test(e)), []);
  };
  const tab = (page, name) => page.getByRole('tab', { name, exact: true }).click();
  const usd = (v) => `${String(v).startsWith('-') ? '−' : ''}$${Number(String(v).replace('-', '')).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const workedReport = () => call('GET', `/api/admin/finance/tax/report?from=${last}&to=${made.lastEnd}&basis=ACCRUAL`);
  const download = async (page, button) => {
    const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
    return { name: file.suggestedFilename(), text: fs.readFileSync(await file.path(), 'utf8') };
  };

  before(async () => {
    requireDisposable();
    pool = connect();
    ({ token } = await adminLogin());
    ({ today } = (await pool.query("SELECT (now() AT TIME ZONE 'America/New_York')::date::text AS today")).rows[0]);
    const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1));
    last = first.toISOString().slice(0, 10);
    made.lastEnd = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);

    const place = await post('/api/admin/tax/locations', { name: `POS13 synthetic fair ${RUN}`, kind: 'VENUE', state: 'GA', county_code: COUNTY, delivery_taxable: true });
    await post(`/api/admin/tax/locations/${place.id}/rates`, { state_rate_percent: '4', local_rate_percent: '3', effective_from: '2020-01-01', source_note: 'invented for testing' });
    placeId = place.id;
    await post('/api/admin/payments/fee-rates', { method: 'CASH', percent: '0', fixed_amount: '0', effective_from: '2020-01-01', source_note: 'invented for testing: no fee' }, 'any');

    // Worked example: 100 + 250 + 60 sold, the 60 returned and refunded the same month, and a 30 deposit still held.
    made.first = await sell('100.00', day(5));
    made.second = await sell('250.00', day(10));
    made.third = await sell('60.00', day(14));
    const back = await post(`/api/sales/${made.third.id}/returns`, { client_request_id: id(), kind: 'RETURN', reason: 'Synthetic return',
      entries_seen: (await call('GET', `/api/sales/${made.third.id}`)).entry_count,
      items: (await call('GET', `/api/sales/${made.third.id}`)).lines.map((l) => ({ line_id: l.id, quantity: 1 })) });
    assert.ok(back);
    const refunded = await post(`/api/payments/${made.third.payment.id}/refund`, { client_request_id: id(), method: 'CASH', amount: '64.20', reason: 'Synthetic refund',
      entries_seen: (await call('GET', `/api/sales/${made.third.id}`)).entry_count });
    const refundRow = refunded.payments.at(-1);
    await post(`/api/payments/${refundRow.id}/verify`, {});
    await backdate([
      ['UPDATE sale_returns SET returned_on = $2, created_at = $3 WHERE sale_id = $1', [made.third.id, day(20), at(day(20))]],
      ['UPDATE payments SET received_at = $2, created_at = $2, verified_at = $2 WHERE id = $1', [refundRow.id, at(day(20))]],
    ]);
    const waiting = await hold('80.00');
    await post(`/api/sales/${waiting.id}/deposit-terms`, { terms: 'REFUNDABLE', note: 'Synthetic terms' });
    const deposit = await pay(waiting, '30.00');
    await backdate([['UPDATE payments SET received_at = $2, created_at = $2, verified_at = $2 WHERE id = $1', [deposit.id, at(day(22))]]]);
    made.waiting = waiting.id;
    browser = await launch();
  });

  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('UPDATE tax_locations SET active = false WHERE id = $1', [placeId]);
      await pool.end();
    }
  });

  it('desktop: worksheet, use tax, filing, payment, correction, amendment, downloads and books', async () => {
    const session = await open(DESKTOP);
    const { page, context } = session;
    try {
      await tab(page, 'Tax');
      const sheet = page.getByTestId('tax-worksheet');
      await sheet.waitFor();
      const county = sheet.getByTestId('tax-county').filter({ hasText: `County ${COUNTY}` });
      const countyText = await county.innerText();
      assert.match(countyText, /State 4% \+ local 3%/);
      assert.match(countyText, /Taxable \$350\.00 · exempt \$0\.00/);
      assert.match(countyText, /\$24\.50/);
      await sheet.getByText(`Sale #${made.waiting}`).waitFor();
      await picture(page, 'desktop-01-worksheet');

      // Use tax: 500 bought elsewhere, other state's tax paid and not credited: 4% + 3% = 35.00.
      const entries = page.getByTestId('tax-entries');
      const addPurchase = async () => {
        await entries.getByRole('button', { name: 'Add a purchase to review' }).click();
        await entries.getByLabel('Seller').fill(`Synthetic supplier ${RUN}`);
        await entries.getByLabel('What was bought').fill(`Synthetic display stands ${RUN}`);
        await entries.getByLabel('Date bought').fill(day(8));
        await entries.getByLabel('First used in Georgia').fill(day(8));
        await entries.getByLabel('Purchase price ($)').fill('500.00');
        await entries.getByLabel('How it was bought').selectOption('OUT_OF_STATE');
        await entries.getByLabel('Your decision').selectOption('TAXABLE');
        await entries.getByLabel('What the decision is based on').fill('Synthetic: invoice shows no Georgia tax');
        await entries.getByLabel('Amount taxed ($)').fill('500.00');
        await entries.getByLabel('Where it is used').selectOption(String(placeId));
        await entries.getByLabel('Tax already paid on it').selectOption('OTHER_STATE');
        await entries.getByLabel('State or country tax paid ($)').fill('10.00');
      };
      await addPurchase();
      await picture(page, 'desktop-02-use-tax-form');
      await entries.getByRole('button', { name: 'Record the purchase' }).click();
      await entries.getByText('The purchase is recorded.').waitFor();
      await entries.getByText('$35.00', { exact: true }).waitFor();
      await addPurchase();
      await entries.getByRole('button', { name: 'Record the purchase' }).click();
      await entries.getByLabel('Why is this a different purchase?').waitFor();
      await picture(page, 'desktop-03-same-purchase-questioned');
      await entries.getByRole('button', { name: 'Cancel' }).click();
      assert.equal(await entries.getByRole('alert').count(), 0, 'no message is left behind by a closed form');

      // Record the return the owner filed.
      await sheet.getByText('Use tax lines').waitFor();
      const before0 = await workedReport();
      const filing = page.getByTestId('tax-filing');
      await filing.getByRole('button', { name: 'Record the return you filed' }).click();
      await filing.getByLabel('Amount due on the return ($)').fill(before0.summary.estimated_due);
      await filing.getByLabel('Filing confirmation number').fill(`SYN-RETURN-${RUN}`);
      assert.equal(await filing.getByRole('button', { name: 'Record the filing' }).isDisabled(), true);
      await filing.getByLabel(/I confirm this return has been filed/).check();
      await picture(page, 'desktop-04-recording-the-return');
      await filing.getByRole('button', { name: 'Record the filing' }).click();
      await filing.getByText('The filing is recorded').waitFor();
      await filing.getByText('Filed, not paid').waitFor();

      await filing.getByLabel('Paid for this period ($)').fill('10.00');
      await filing.getByLabel('Payment confirmation number').fill(`SYN-PAY-${RUN}`);
      await filing.getByRole('button', { name: 'Record the payment' }).click();
      await filing.getByText('Filed, partly paid').waitFor();
      await picture(page, 'desktop-05-filed-and-partly-paid');

      // A statement line of the same amount is only offered; it counts once the owner confirms it.
      const upload = { source: 'BANK', account: `Synthetic tax account ${RUN}`, account_last4: '4321', new_account: true,
        content: `Date,Description,Amount\n${today},GA DEPT OF REVENUE SYNTHETIC ${RUN},-10.00\n`, mapping: { date: 'Date', description: 'Description', amount: 'Amount', date_format: 'YMD' } };
      const seen = await post('/api/admin/finance/bank/imports/preview', upload);
      await post('/api/admin/finance/bank/imports', { ...upload, client_request_id: id(), expected_hash: seen.hash });
      const { rows: [line] } = await pool.query('SELECT id FROM bank_transactions ORDER BY id DESC LIMIT 1');
      const aside = { kind: 'NO_RECORD', classification: 'TAX_PAYMENT', note: 'Synthetic sales tax payment', lines: [{ id: line.id }], payments: [], expenses: [] };
      const shown = await post('/api/admin/finance/bank/matches/preview', aside);
      await post('/api/admin/finance/bank/matches', { ...aside, client_request_id: id(), expected_hash: shown.hash });
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await filing.getByText('Possible tax payment match, by amount and date').waitFor();
      await picture(page, 'desktop-05b-statement-line-suggested');
      await filing.getByRole('button', { name: 'Confirm payment match' }).click();
      await filing.getByText(/Matched to the bank transaction of/).waitFor();
      await picture(page, 'desktop-05c-statement-line-confirmed');
      await filing.getByRole('button', { name: 'Undo bank match' }).click();
      await filing.getByLabel('Reason for undoing the bank match').fill('Synthetic: taken back to check');
      await filing.getByRole('button', { name: 'Undo bank match' }).click();
      await filing.getByText('Possible tax payment match, by amount and date').waitFor();
      await post(`/api/admin/finance/bank/matches/${(await pool.query('SELECT m.id FROM bank_matches m JOIN bank_match_items i ON i.match_id = m.id WHERE i.bank_transaction_id = $1 AND m.reversed_at IS NULL', [line.id])).rows[0].id}/reverse`, { reason: 'Synthetic: unmarked again' });

      // A sale of that month turns out to have been entered wrongly: allowed, flagged, the filing unchanged. The 107.00 it
      // took is still held, so its 7.00 of tax stays due and the money is named.
      await post(`/api/sales/${made.first.id}/returns`, { client_request_id: id(), kind: 'CORRECTION', reason: 'Synthetic: rung up twice', confirm: true,
        entries_seen: (await call('GET', `/api/sales/${made.first.id}`)).entry_count,
        items: (await call('GET', `/api/sales/${made.first.id}`)).lines.map((l) => ({ line_id: l.id, quantity: 1 })) });
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await filing.getByText(/\d+ changes? since the return was recorded/).waitFor();
      await picture(page, 'desktop-06-changed-since-filed');
      const after0 = await workedReport();
      assert.equal(after0.summary.estimated_due, before0.summary.estimated_due, 'tax that was collected is not removed by reversing the record');
      assert.deepEqual([after0.summary.tax_kept_on_reversed, after0.summary.reversed_sale_tax, after0.summary.sales_tax_computed, after0.summary.excess_collected, after0.summary.taxable_sales, after0.status],
        ['7.00', '7.00', '17.50', '0.00', '250.00', 'PROVISIONAL']);
      assert.match(await sheet.innerText(), /Added: tax held on reversed sales\s*\$7\.00/);
      const owedBack = sheet.getByTestId('tax-owed-back');
      assert.match(await owedBack.innerText(), new RegExp(`Sale #${made.first.id}[^\\n]*\\$107\\.00[^\\n]*\\$7\\.00 of it sales tax still counted as due`));
      assert.match(await sheet.innerText(), /should go back to the customer/);
      assert.match(await filing.innerText(), /No matching bank transaction found\. Classify the bank transaction as a tax payment first\./);
      assert.equal(after0.filings[0].reported_amount, before0.summary.estimated_due, 'the filing still says what was filed');

      await filing.getByRole('button', { name: 'Record an amended return' }).click();
      await filing.getByLabel('Amount due on the return ($)').fill(after0.summary.estimated_due);
      await filing.getByLabel('Filing confirmation number').fill(`SYN-AMEND-${RUN}`);
      await filing.getByLabel('Why the return was amended').fill('Synthetic: a sale had been rung up twice');
      await filing.getByLabel(/I confirm this return has been filed/).check();
      await filing.getByRole('button', { name: 'Record the filing' }).click();
      await filing.getByText('Amended return (revision 2)').waitFor();
      await picture(page, 'desktop-07-amended-return');

      // A record typed by mistake can be withdrawn: the screen asks why first and says it changes nothing with the state.
      await filing.getByRole('button', { name: 'This record is a mistake (revision 2)' }).click();
      assert.equal(await filing.getByRole('button', { name: 'Withdraw the record' }).isDisabled(), true);
      await filing.getByText('It does not amend or cancel anything at the Department of Revenue.').waitFor();
      await picture(page, 'desktop-07b-withdrawing-a-record');
      await filing.getByRole('button', { name: 'Cancel' }).click();

      // An adjustment names what supports it and where it belongs; a mistaken one is reversed.
      await entries.getByLabel('Raises or lowers').selectOption('RAISE');
      await entries.getByLabel('Adjustment ($)').fill('1.00');
      await entries.getByLabel('What it is based on').fill('Synthetic: notice from the state');
      await entries.getByLabel('Supporting document (memorandum or notice number)').fill(`SYN-NOTICE-${RUN}`);
      await entries.getByLabel('County it belongs to').selectOption(String(placeId));
      await entries.getByRole('button', { name: 'Record the adjustment' }).click();
      await entries.getByText('The adjustment is recorded.').waitFor();
      await entries.getByText(`Supported by SYN-NOTICE-${RUN} · county ${COUNTY}`).waitFor();
      await picture(page, 'desktop-07c-adjustment-with-evidence');
      await entries.getByRole('button', { name: 'Recorded by mistake' }).last().click();
      await entries.getByLabel('Why is this entry wrong?').fill('Synthetic: typed for the test');
      await entries.getByRole('button', { name: 'Reverse the entry' }).click();
      await entries.getByText('The entry is reversed.').waitFor();

      // A return for more than one month asks for the approval that allows it.
      const back = (k) => new Date(Date.UTC(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 1 - k, 1)).toISOString().slice(0, 7);
      await page.getByLabel('First month').fill(back(3));
      await page.getByLabel('Last month').fill(back(1));
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await sheet.getByText(/Returns are monthly unless/).waitFor();
      await filing.getByRole('button', { name: 'Record the return you filed' }).click();
      await filing.getByLabel(/approval to file less often than monthly/).waitFor();
      await picture(page, 'desktop-07d-longer-period');
      await page.getByLabel('First month').fill(last.slice(0, 7));
      await page.getByLabel('Last month').fill(last.slice(0, 7));
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await filing.getByText('Amended return (revision 2)').waitFor();
      const useFile = await download(page, page.getByRole('button', { name: 'Use tax purchases', exact: true }));
      assert.match(useFile.name, /^chitrakala-use-tax-/);
      assert.match((await download(page, page.getByRole('button', { name: 'Tax adjustments', exact: true }))).text, new RegExp(`SYN-NOTICE-${RUN}`));
      assert.match((await download(page, page.getByRole('button', { name: 'Retained deposit tax', exact: true }))).name, /^chitrakala-deposit-tax-/);

      // Files: the live worksheet and the figures as first filed.
      const byCounty = await download(page, page.getByRole('button', { name: 'Tax by county', exact: true }));
      assert.match(byCounty.name, /^chitrakala-tax-liabilities-.*\.csv$/);
      assert.ok(byCounty.text.includes(COUNTY));
      const asFiled = await download(page, filing.getByRole('button', { name: 'Download figures as filed (revision 1)' }));
      assert.ok(asFiled.text.includes('FILED'), asFiled.name);
      const sales = await download(page, page.getByRole('button', { name: 'Sales and tax entries', exact: true }));
      assert.ok(!/@|example\.invalid/.test(sales.text), 'no customer details');

      const periods = page.getByTestId('tax-periods');
      await periods.getByRole('button', { name: /^Open / }).first().waitFor();

      await tab(page, 'Books');
      const tie = page.getByTestId('books-tie');
      await tie.waitFor();
      // The books open on the current year. In January last month belongs to the year before, so the period is chosen to hold it.
      const booksFrom = [`${today.slice(0, 4)}-01-01`, last].sort()[0];
      if (booksFrom === last) {
        await page.getByLabel('From', { exact: true }).fill(last);
        const shown = page.waitForResponse((r) => r.url().includes('/api/admin/finance/books?') && r.url().includes(`from=${last}`));
        await page.getByRole('button', { name: 'Show', exact: true }).click();
        await shown;
        await page.getByRole('button', { name: 'Show', exact: true }).waitFor();
      }
      assert.match(await tie.innerText(), /Unexplained difference\s*\$0\.00/);
      const books = await call('GET', `/api/admin/finance/books?from=${booksFrom}&to=${new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10)}&basis=ACCRUAL`);
      const profit = await page.getByTestId('books-profit').innerText();
      for (const figure of [books.profit.net_sales, books.profit.use_tax, books.profit.operating_profit, books.profit.overall_profit]) assert.ok(profit.includes(usd(figure)), `the books show ${figure}`);
      const tax = await page.getByTestId('books-tax').innerText();
      for (const figure of [books.tax.collected, books.tax.estimated_due, books.tax.filed_outstanding, books.tax.outstanding_total]) assert.ok(tax.includes(usd(figure)), `the books show ${figure}`);
      assert.match(await tie.innerText(), /Unexplained sales tax difference\s*\$0\.00/);
      await page.getByTestId('books-events').getByText('Returns and allowances').waitFor();
      const money = await page.getByTestId('books-money').innerText();
      assert.match(money, /Tax payments to check/);
      assert.match(money, new RegExp(`SYN-PAY-${RUN}: not matched to a bank transaction`));
      assert.match(money, new RegExp(`Sale #${made.first.id}: recorded \\$107\\.00, expected \\$`));
      await picture(page, 'desktop-08-books');

      await tab(page, 'Profit');
      await page.getByLabel('From', { exact: true }).fill(last);
      await page.getByRole('button', { name: 'Show', exact: true }).click();
      await page.getByTestId('profit-summary').getByText('Use tax on the business\'s own purchases').waitFor();
      assert.match(await page.getByTestId('profit-summary').innerText(), /own purchases\s*−\$35\.00/, 'a cost is shown taken off, like the others');
      await picture(page, 'desktop-09-profit-includes-use-tax');
      clean(session);
    } finally { await context.close(); }
  });

  it('phone: the same screens fit and can be used', async () => {
    const session = await open(PHONE);
    const { page, context } = session;
    try {
      await tab(page, 'Tax');
      await page.getByTestId('tax-worksheet').waitFor();
      await page.getByTestId('tax-filing').getByText('Amended return (revision 2)').waitFor();
      await picture(page, 'phone-01-tax');
      await page.getByTestId('tax-entries').getByRole('button', { name: 'Add a purchase to review' }).click();
      await page.getByTestId('tax-entries').getByLabel('Your decision').selectOption('TAXABLE');
      await page.getByTestId('tax-entries').getByLabel('Tax already paid on it').selectOption('OTHER_STATE');
      await page.getByTestId('tax-filing').getByRole('button', { name: 'Record an amended return' }).click();
      await picture(page, 'phone-02-tax-forms-open');
      await tab(page, 'Books');
      await page.getByTestId('books-tie').waitFor();
      await picture(page, 'phone-03-books');
      clean(session);
    } finally { await context.close(); }
  });
});
