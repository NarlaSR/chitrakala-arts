'use strict';
// ARCH-INV-11: supplier invoice and landed cost on a COMPLETED shipment, through the real admin screens.
//   record pieces and supplier costs -> record payments -> allocate -> read the landed cost per set ->
//   generate, check, issue, download, revise and void the invoice -> history; then whole-screen layout at desktop and
//   phone widths. The shipment, inventory, movements, orders and prices are fingerprinted before and after.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

const TAG = process.env.E2E_TAG || 'E2E';
const GROUP = 'INV11-invoicing';
const PROTECTED = ['artworks', 'artwork_sizes', 'shipments', 'shipment_items', 'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items'];

describe('ARCH-INV-11 invoices and landed cost on a completed shipment', () => {
  let browser; let token; let pool; let ctx; let page;
  const S = { run: Date.now() };
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const fingerprint = async () => {
    const out = {};
    for (const t of PROTECTED) {
      const r = await q(`SELECT count(*)::int n, coalesce(md5(string_agg(x::text,'|' ORDER BY x::text)),'') h FROM "${t}" x`);
      out[t] = `${r[0].n}:${r[0].h}`;
    }
    return out;
  };
  const root = () => page.locator('[data-testid="shipment-invoicing"]');
  const section = (n) => root().locator('.sinv-section').nth(n - 1);
  const open = async (n) => {
    const head = section(n).locator('.sinv-section-head');
    if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
    await section(n).locator('.sinv-section-body').waitFor({ state: 'visible' });
    return section(n);
  };
  // the control of the field whose visible label is exactly `label`
  const field = (scope, label) => scope.locator('label.sinv-field', { has: page.locator('.sinv-label', { hasText: new RegExp(`^${label.replace(/[()?/]/g, '\\$&')}$`) }) }).locator('input, select, textarea').first();
  // Not "networkidle": a headless browser turns the PDF preview frame into a download, which never reports "loaded".
  const settle = () => page.waitForTimeout(900);
  const press = async (scope, name) => { await scope.getByRole('button', { name, exact: true }).first().click(); await settle(); };
  const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ');

  before(async () => {
    requireDisposable();
    browser = await launch(); token = (await adminLogin()).token; pool = connect();
    const mk = async (title) => {
      const r = await api('POST', '/api/artworks', { title: `${TAG} INV11 ${title} ${S.run}`, category: 'dot-mandala', description: 'Synthetic ARCH-INV-11 fixture', status: 'IN_STOCK', price: '5000', sizes: [] }, token);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    };
    S.set = await mk('Four piece set');
    S.single = await mk('Single panel');
    const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-INV11-${S.run}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, token);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    S.ship = r.body.id;
    for (const item of [{ artwork_id: S.set.id, quantity: 2 }, { artwork_id: S.single.id, quantity: 1 }]) {
      assert.equal((await api('POST', `/api/admin/shipments/${S.ship}/items`, item, token)).status, 201);
    }
    for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED']) {
      const p = await api('PATCH', `/api/admin/shipments/${S.ship}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) }, token);
      assert.equal(p.status, 200, `${status} ${JSON.stringify(p.body)}`);
    }
    S.before = await fingerprint();
    ctx = await newPage(browser, { admin: true });
    page = ctx.page;
    await goto(page, `/ckk-secure-admin/shipments/${S.ship}`);
    await root().locator('[data-testid="sinv-summary"]').waitFor();
  });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });

  it('1. the closed shipment shows the invoicing card, collapsed, with nothing invented', async () => {
    assert.equal(await page.locator('[data-testid="shipment-read-only"]').count(), 1);
    assert.equal(await root().locator('.sinv-section-head[aria-expanded="true"]').count(), 0);
    const summary = await textOf(root().locator('[data-testid="sinv-summary"]'));
    assert.match(summary, /No invoice yet/);
    assert.match(summary, /Not reconciled/);
    assert.match(summary, /Quantities not verified/);
    const contents = await open(1);
    assert.match(await textOf(contents), /Not recorded/);
    await shot(page, GROUP, '01-closed-shipment-start');
  });

  it('2. pieces and supplier costs are recorded per line; the piece mismatch is shown, not corrected', async () => {
    const sets = await open(2);
    await field(sets, 'Exchange rate used (INR for 1 USD)').fill('80');
    await field(sets, 'Shipping packages (parcels)').fill('1');
    await field(sets, 'Merchandise quantity declared in the documents').fill('8');
    await field(sets, 'Which document declares it').fill('Synthetic courier proforma');
    await press(sets, 'Save settings');
    assert.equal(await field(sets, 'Exchange rate used (INR for 1 USD)').inputValue(), '80'); // not 80.000000
    for (const [art, pieces, cost] of [[S.set, '4', '800'], [S.single, '1', '500']]) {
      const form = sets.locator('[data-testid="sinv-line-form"]', { hasText: art.title });
      await field(form, 'Physical pieces per artwork / set').fill(pieces);
      await field(form, 'Purchase cost per artwork / set (INR)').fill(cost);
      await press(form, 'Save line');
      assert.match(await textOf(form), /Saved\./);
    }
    const totals = sets.locator('[data-testid="sinv-piece-totals"]');
    assert.match(await textOf(totals), /Saleable artworks \/ sets: 3 · Physical pieces: 9 \(not verified\) · Declared in documents: 8 · Shipping packages: 1/);
    // the admin confirms the piece counts were checked against the packing list; nothing is copied between the numbers
    const settings = sets.locator('[data-testid="sinv-settings-form"]');
    await settings.locator('input[type=checkbox]').check();
    await press(settings, 'Save settings');
    assert.match(await textOf(totals), /Physical pieces: 9 \(verified\) · Declared in documents: 8 · Shipping packages: 1/);
    assert.match(await textOf(settings), /Confirmed by admin/);
    assert.match(await textOf(sets), /Supplier purchase total on the lines: INR 2,100\.00/);
    await shot(page, GROUP, '02-pieces-and-costs');
  });

  it('3. payments are recorded in their own currencies; an unconfirmed one is not counted', async () => {
    const expenses = await open(4);
    const form = expenses.locator('[data-testid="sinv-expense-form"]');
    const add = async ({ type, amount, currency = 'INR', treatment, rate }) => {
      await field(form, 'Type').selectOption({ label: type });
      await field(form, 'Amount').fill(amount);
      await field(form, 'Currency paid').selectOption(currency);
      if (treatment) await field(form, "Is it already inside the supplier's price?").selectOption(treatment);
      if (rate) await field(form, 'Exchange rate used (INR for 1 USD)').fill(rate);
      await press(form, 'Record expense');
    };
    await add({ type: 'Payment to supplier for artworks', amount: '2100' });
    await add({ type: 'Freight / shipping', amount: '900', treatment: 'SEPARATE', rate: '80' });
    await add({ type: 'Customs duty', amount: '9', currency: 'USD', treatment: 'SEPARATE' });
    const text = await textOf(expenses);
    assert.match(text, /INR 900\.00/);
    assert.match(text, /USD 9\.00/);
    assert.match(text, /not allocated/i); // status badges are upper-cased by CSS
    assert.match(text, /checked against line costs/i);
    await shot(page, GROUP, '03-expenses');
  });

  it('4. allocation is previewed, saved, and reconciles', async () => {
    const allocation = await open(5);
    const choose = async (label, method, amounts) => {
      const select = field(allocation, 'Expense to allocate');
      const value = await select.locator('option', { hasText: label }).getAttribute('value');
      await select.selectOption(value);
      await field(allocation, 'Method').selectOption(method);
      await press(allocation, 'Preview allocation');
      const preview = allocation.locator('[data-testid="sinv-allocation-preview"]');
      for (const a of amounts) assert.match(await textOf(preview), a);
      await press(preview, 'Save this allocation');
    };
    await choose('Freight / shipping', 'PIECES', [/INR 800\.00 INR 400\.00/, /INR 100\.00 INR 100\.00/, /Allocated INR 900\.00 of INR 900\.00/]);
    await choose('Customs duty', 'UNITS', [/USD 6\.00 USD 3\.00/, /Allocated USD 9\.00 of USD 9\.00/]);
    await shot(page, GROUP, '04-allocation');
    // correcting an allocated expense asks for a reason and says the allocation will be withdrawn; nothing is saved here
    const expenses = await open(4);
    await press(expenses.locator('tr', { hasText: 'Freight / shipping' }), 'Edit');
    const edit = expenses.locator('[data-testid="sinv-expense-form"]').first();
    await field(edit, 'Amount').fill('950');
    const box = edit.locator('[data-testid="sinv-expense-correction"]');
    assert.match(await textOf(box), /Changing its amount withdraws that allocation/);
    assert.equal(await edit.getByRole('button', { name: 'Save changes' }).isDisabled(), true);
    await press(edit, 'Close');
  });

  it('5. landed cost per saleable set is shown with both currencies and no double counting', async () => {
    const landed = await open(6);
    const text = await textOf(landed);
    const statuses = await textOf(landed.locator('[data-testid="sinv-statuses"]'));
    assert.match(statuses, /costs reconciled/i);
    assert.match(statuses, /documentation exception/i); // 8 declared, 9 verified: never shown as reconciled
    assert.match(statuses, /all sets verified complete/i);
    assert.match(text, /Landed total: INR 3,000\.00 \+ USD 9\.00 · in USD: USD 46\.50/);
    assert.match(text, /INR 1,200\.00 \+ USD 3\.00/); // per set of the four-piece artwork
    assert.match(text, /INR 600\.00 \+ USD 3\.00/); // the single panel
    assert.match(text, /declare 8 merchandise pieces; the verified physical pieces are 9\. This is not treated as missing inventory/);
    // every column of the landed cost table is on screen without scrolling inside the card
    const hidden = await landed.locator('.asd-table-wrap').evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(hidden <= 1, `landed cost table hides ${hidden}px`);
    await shot(page, GROUP, '05-landed-cost');
  });

  it('6. the invoice is generated from the shipment, checked and issued', async () => {
    const invoice = await open(3);
    const generate = await invoice.getByRole('button', { name: 'Generate Commercial Invoice' }).boundingBox();
    assert.ok(generate.width < 400, `the button is stretched: ${generate.width}px`);
    await press(invoice, 'Generate Commercial Invoice');
    const editor = invoice.locator('[data-testid="sinv-editor"]');
    await editor.waitFor();
    assert.equal(await editor.locator('[data-testid="sinv-invoice-line"]').count(), 2);
    assert.match(await textOf(editor.locator('[data-testid="sinv-invoice-total"]')), /Invoice total INR 2,100\.00/); // supplier cost, not the 5000 website price
    assert.match(await textOf(editor), /Not ready to issue/);
    assert.match(await textOf(editor.locator('[data-testid="sinv-issuer-note"]')), /buyer-prepared record: it states that it is not issued or authorized by the supplier/);
    assert.equal(await field(editor, 'Currency').isDisabled(), true); // amounts exist: never relabelled
    assert.match(await textOf(editor), /For information.*Not complete for customs use/);
    assert.equal(await editor.getByRole('button', { name: 'Issue invoice…' }).isDisabled(), true);
    await field(editor, 'Invoice number').fill(`E2E-${S.run}`);
    await field(editor, 'Actual issue date').fill('2030-01-20');
    assert.match(await textOf(editor), /not saved/);
    await press(editor, 'Save draft');
    await press(editor, 'Preview PDF');
    await invoice.locator('[data-testid="sinv-preview"]').waitFor();
    await press(invoice, 'Close preview');
    await shot(page, GROUP, '06-draft-ready');
    await press(editor, 'Issue invoice…');
    const confirm = editor.locator('[data-testid="sinv-issue-confirm"]');
    assert.match(await textOf(confirm), /It will be issued as: Buyer-prepared record · Internal record · total INR 2,100\.00/);
    const boxes = confirm.locator('input[type=checkbox]');
    assert.ok((await boxes.count()) >= 1, 'the piece-count warning must be acknowledged');
    assert.equal(await confirm.getByRole('button', { name: 'Issue now' }).isDisabled(), true);
    for (let i = 0; i < await boxes.count(); i += 1) await boxes.nth(i).check();
    await press(confirm, 'Issue now');
    const row = invoice.locator('[data-testid="sinv-invoice-row"]');
    assert.match(await textOf(row), /issued .*INR 2,100\.00/i);
    const [download] = await Promise.all([page.waitForEvent('download'), row.getByRole('button', { name: 'Download PDF' }).click()]);
    const bytes = fs.readFileSync(await download.path());
    assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
    assert.match(download.suggestedFilename(), /^invoice_E2E-\d+_rev0\.pdf$/);
    S.firstPdf = bytes;
    await shot(page, GROUP, '07-issued');
  });

  it('7. a revision keeps the original; voiding keeps the record', async () => {
    const invoice = section(3);
    await press(invoice.locator('[data-testid="sinv-invoice-row"]'), 'Create revised invoice');
    const panel = invoice.locator('[data-testid="sinv-revise"]');
    assert.match(await textOf(panel), /You are revising an issued invoice/);
    assert.equal(await panel.getByRole('button', { name: 'Start the revision' }).isDisabled(), true);
    await field(panel, 'Reason (required)').fill('Synthetic correction of the notes');
    await press(panel, 'Start the revision');
    const editor = invoice.locator('[data-testid="sinv-editor"]');
    await field(editor, 'Actual issue date').fill('2030-01-25');
    await field(editor, 'Notes printed on the invoice').fill('Synthetic corrected note');
    await press(editor, 'Save draft');
    await press(editor, 'Issue invoice…');
    const boxes = editor.locator('[data-testid="sinv-issue-confirm"] input[type=checkbox]');
    for (let i = 0; i < await boxes.count(); i += 1) await boxes.nth(i).check();
    await press(editor, 'Issue now');

    const history = await open(7);
    await press(history, 'Show activity history');
    const rows = history.locator('[data-testid="sinv-history-row"]');
    assert.equal(await rows.count(), 2);
    assert.match(await textOf(rows.nth(0)), /replaced by a revision/i);
    assert.match(await textOf(rows.nth(1)), /revision 1 issued .*Synthetic correction of the notes/i);
    const [download] = await Promise.all([page.waitForEvent('download'), rows.nth(0).getByRole('button', { name: 'Download' }).click()]);
    assert.deepEqual(fs.readFileSync(await download.path()), S.firstPdf, 'the original PDF is unchanged');
    assert.match(download.suggestedFilename(), /_SUPERSEDED\.pdf$/);

    await press(invoice.locator('[data-testid="sinv-invoice-row"]'), 'Void');
    const voidPanel = invoice.locator('[data-testid="sinv-void"]');
    assert.match(await textOf(voidPanel), /Voiding revision 1 does not bring back revision 0/);
    await field(voidPanel, 'Reason (required)').fill('Synthetic void');
    await press(voidPanel, 'Void invoice');
    assert.match(await textOf(invoice), /No draft or issued invoice now. Earlier invoices are listed in section 7./);
    assert.match(await textOf(root().locator('[data-testid="sinv-summary"]')), /No current invoice/);
    // the voided invoice can be corrected only as a further revision under its own number
    assert.match(await textOf(invoice.locator('[data-testid="sinv-without-valid"]')), /revision 1 Void Create revised invoice/i);
    assert.match(await textOf(history), /Invoice voided: Synthetic void/); // the open activity list refreshed itself
    assert.equal(await rows.count(), 2);
    assert.match(await textOf(rows.nth(1)), /Void: Synthetic void/);
    await shot(page, GROUP, '08-history');
  });

  it('8. nothing outside invoicing changed, and the screens raised no errors', async () => {
    assert.deepEqual(await fingerprint(), S.before);
    // The PDF preview opens the browser's own built-in PDF viewer (chrome: and chrome-extension: resources), which the
    // loopback-only allowlist blocks. Only that is ignored: anything else blocked or logged fails the test.
    assert.deepEqual(ctx.blockedRequests.filter((u) => !/^chrome(-extension)?:\/\//.test(u)), []);
    const viewerOwn = /ERR_BLOCKED_BY_CLIENT.*\[\/(css\/text_defaults_md\.css|index\.css|main\.js|pdf_viewer_wrapper\.js)\]$/;
    assert.deepEqual(ctx.consoleErrors.filter((e) => !viewerOwn.test(e)), []);
  });

  it('9. every section fits desktop and phone widths', async () => {
    for (const width of [1440, 390]) {
      const view = await newPage(browser, { admin: true, width, height: 900 });
      try {
        await goto(view.page, `/ckk-secure-admin/shipments/${S.ship}`);
        const heads = view.page.locator('.sinv-section-head');
        await heads.first().waitFor();
        for (let i = 0; i < 7; i += 1) await heads.nth(i).click();
        await view.page.locator('.sinv-section-body').nth(2).getByRole('button', { name: 'Generate Commercial Invoice' }).click();
        await view.page.locator('[data-testid="sinv-editor"]').waitFor();
        await view.page.waitForLoadState('networkidle');
        const health = await layoutHealth(view.page);
        await shot(view.page, GROUP, `09-all-sections-${width}`);
        assert.equal(health.horizontalOverflow, false, `${width}px: scrollWidth ${health.scrollWidth}`);
        assert.deepEqual(health.overflowingElements, [], `${width}px`);
        assert.deepEqual(view.consoleErrors, [], `${width}px`);
        const editor = view.page.locator('[data-testid="sinv-editor"]');
        await editor.getByRole('button', { name: 'Close draft' }).click();
        await view.page.locator('[data-testid="sinv-invoice-row"]').getByRole('button', { name: 'Void' }).click();
        const panel = view.page.locator('[data-testid="sinv-void"]');
        await panel.locator('input').fill(`Synthetic layout check ${width}`);
        await panel.getByRole('button', { name: 'Void invoice' }).click();
        await view.page.locator('text=No draft or issued invoice now').waitFor();
      } finally { await view.context.close(); }
    }
  });
});
