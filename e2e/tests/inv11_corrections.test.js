'use strict';
// ARCH-INV-11 corrections after staging acceptance (D1-D6), through the real admin screens, at desktop and phone widths.
// Synthetic data only, on its own shipment. Every state is also checked for layout health.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

const TAG = process.env.E2E_TAG || 'E2E';
const GROUP = 'INV11-corrections';

for (const width of [1440, 390]) {
  describe(`ARCH-INV-11 corrections D1-D6 at ${width}px`, () => {
    let browser; let token; let pool; let ctx; let page;
    const S = { run: `${Date.now()}-${width}` };
    const dialogs = [];
    let answer = false; // what the administrator answers to the next question
    const root = () => page.locator('[data-testid="shipment-invoicing"]');
    const section = (n) => root().locator('.sinv-section').nth(n - 1);
    const open = async (n) => {
      const head = section(n).locator('.sinv-section-head');
      if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
      await section(n).locator('.sinv-section-body').waitFor({ state: 'visible' });
      return section(n);
    };
    const field = (scope, label) => scope.locator('label.sinv-field', { has: page.locator('.sinv-label', { hasText: new RegExp(`^${label.replace(/[()?/]/g, '\\$&')}$`) }) }).locator('input, select, textarea').first();
    const settle = () => page.waitForTimeout(900);
    const press = async (scope, name) => { await scope.getByRole('button', { name, exact: true }).first().click(); await settle(); };
    const textOf = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ');
    const lineForm = (art) => section(2).locator('[data-testid="sinv-line-form"]', { hasText: art.title });
    const summary = () => textOf(root().locator('[data-testid="sinv-summary"]'));
    const healthy = async (name) => {
      const health = await layoutHealth(page);
      await shot(page, GROUP, `${width}-${name}`);
      assert.equal(health.horizontalOverflow, false, `${name}: scrollWidth ${health.scrollWidth}`);
      assert.deepEqual(health.overflowingElements, [], name);
    };

    before(async () => {
      requireDisposable();
      browser = await launch(); token = (await adminLogin()).token; pool = connect();
      const mk = async (title) => {
        const r = await api('POST', '/api/artworks', { title: `${TAG} FIX ${title} ${S.run}`, category: 'dot-mandala', description: 'Synthetic ARCH-INV-11 fixture', status: 'IN_STOCK', price: '5000', sizes: [] }, token);
        assert.equal(r.status, 201, JSON.stringify(r.body));
        return r.body;
      };
      S.set = await mk('Pair of panels');
      S.single = await mk('Single panel');
      const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-FIX-${S.run}`, source_location: 'Synthetic Origin', destination_location: 'Synthetic Destination' }, token);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      S.ship = r.body.id;
      for (const item of [{ artwork_id: S.set.id, quantity: 2 }, { artwork_id: S.single.id, quantity: 1 }]) {
        assert.equal((await api('POST', `/api/admin/shipments/${S.ship}/items`, item, token)).status, 201);
      }
      for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED']) {
        const p = await api('PATCH', `/api/admin/shipments/${S.ship}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Synthetic Carrier' } : {}) }, token);
        assert.equal(p.status, 200, `${status} ${JSON.stringify(p.body)}`);
      }
      ctx = await newPage(browser, { admin: true, width, height: 900 });
      page = ctx.page;
      page.on('dialog', async (d) => {
        dialogs.push({ type: d.type(), message: d.message() });
        if (answer) await d.accept(); else await d.dismiss();
      });
      await goto(page, `/ckk-secure-admin/shipments/${S.ship}`);
      await root().locator('[data-testid="sinv-summary"]').waitFor();
    });
    after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });

    it('D4: blank piece counts read "not verified", never complete', async () => {
      assert.match(await summary(), /Sets not verified/);
      assert.doesNotMatch(await summary(), /verified complete/i);
      const sets = await open(2);
      assert.match(await textOf(sets.locator('[data-testid="sinv-set-condition"]')), /Verified complete sets: 0 · Incomplete or damaged: 0 · Not verified: 3 of 3/);
      await healthy('d4-not-verified');
    });

    it('D6: saving one line keeps what is typed in the others, and leaving asks first', async () => {
      await field(lineForm(S.single), 'Physical pieces per artwork / set').fill('1');
      await field(lineForm(S.set), 'Physical pieces per artwork / set').fill('2');
      await field(section(2), 'Shipping packages (parcels)').fill('1');
      await press(lineForm(S.set), 'Save line');
      assert.equal(await field(lineForm(S.single), 'Physical pieces per artwork / set').inputValue(), '1');
      assert.equal(await field(section(2), 'Shipping packages (parcels)').inputValue(), '1');
      assert.equal(await lineForm(S.single).locator('[data-testid="sinv-unsaved"]').count(), 1);
      assert.equal(await lineForm(S.set).locator('[data-testid="sinv-unsaved"]').count(), 0);
      await healthy('d6-unsaved-kept');
      // a refused value keeps the other typing too
      await field(lineForm(S.set), 'Physical pieces per artwork / set').fill('abc');
      await press(lineForm(S.set), 'Save line');
      assert.equal(await field(lineForm(S.set), 'Physical pieces per artwork / set').inputValue(), 'abc');
      assert.equal(await field(lineForm(S.single), 'Physical pieces per artwork / set').inputValue(), '1');
      await press(lineForm(S.set), 'Discard changes');

      // a page link: answering "no" stays and keeps the typing
      answer = false;
      dialogs.length = 0;
      const before = page.url();
      await page.getByRole('button', { name: '← Shipments' }).click();
      await settle();
      assert.equal(page.url(), before);
      assert.equal(dialogs.length, 1);
      assert.match(dialogs[0].message, /unsaved changes/);
      assert.equal(await field(lineForm(S.single), 'Physical pieces per artwork / set').inputValue(), '1');
      // reload: the browser's own warning; staying keeps the typing
      dialogs.length = 0;
      await page.evaluate(() => { setTimeout(() => window.location.reload(), 50); });
      await settle();
      assert.deepEqual(dialogs.map((d) => d.type), ['beforeunload']);
      assert.equal(await field(lineForm(S.single), 'Physical pieces per artwork / set').inputValue(), '1');

      await press(lineForm(S.single), 'Save line');
      await press(section(2), 'Save settings');
      assert.equal(await root().locator('[data-testid="sinv-unsaved"]').count(), 0);
      dialogs.length = 0;
      await page.reload({ waitUntil: 'networkidle' }); // nothing unsaved: no question
      assert.deepEqual(dialogs, []);
    });

    it('D2: an incomplete set must be checked again and is never called complete', async () => {
      const sets = await open(2);
      const settings = sets.locator('[data-testid="sinv-settings-form"]');
      await settings.locator('input[type=checkbox]').check();
      await press(settings, 'Save settings');
      assert.match(await summary(), /All sets verified complete/);
      const form = lineForm(S.set);
      await field(form, 'Incomplete or damaged sets').fill('1');
      await field(form, 'Missing or damaged pieces').fill('1');
      await field(form, 'What is incomplete or damaged').fill('Synthetic: one panel cracked');
      await press(form, 'Save line');
      assert.match(await summary(), /Incomplete or damaged sets/);
      assert.doesNotMatch(await summary(), /All sets verified complete/);
      assert.equal(await settings.locator('input[type=checkbox]').isChecked(), false);
      await settings.locator('input[type=checkbox]').check();
      await press(settings, 'Save settings');
      assert.match(await textOf(sets.locator('[data-testid="sinv-set-condition"]')), /Verified complete sets: 2 · Incomplete or damaged: 1 · Not verified: 0 of 3/);
      await healthy('d2-incomplete-set');
    });

    it('D1 and D2: customs blockers name what to correct; unsupported text is refused, never turned into "?"; Hindi is accepted', async () => {
      const invoice = await open(3);
      await press(invoice, 'Generate Commercial Invoice');
      const editor = invoice.locator('[data-testid="sinv-editor"]');
      await editor.waitFor();
      assert.ok(await editor.locator('datalist#sinv-countries option').count() > 200, 'country names are offered');
      await field(editor, 'Who stands behind this invoice').selectOption('SUPPLIER_AUTHORIZED'); // no reference yet
      await field(editor, 'Intended use').selectOption('CUSTOMS');
      await field(editor, 'Invoice number').fill(`E2E-FIX-${S.run}`);
      await field(editor, 'Notes printed on the invoice').fill('తెలుగు');
      await field(editor, 'Payment terms').fill('अग्रिम भुगतान ₹500');
      const origin = editor.locator('[data-testid="sinv-invoice-line"]').first();
      await field(origin, 'Country of origin').fill('Handmade');
      await press(editor, 'Save draft');
      const text = await textOf(editor);
      assert.match(text, /Not ready to issue/);
      assert.match(text, /cannot be printed on the PDF.*notes: .*\(U\+0C24\)/);
      assert.doesNotMatch(text, /payment terms:/, 'Hindi and the rupee sign can be printed');
      assert.match(text, /Country of origin is not a recognised country on line 1 \("Handmade"\)/);
      assert.match(text, /Verified complete sets: 2 · Incomplete or damaged: 1/);
      assert.match(text, /counts missing and damaged pieces together, so it cannot show which pieces were shipped damaged/, 'B4: a customs invoice cannot state the condition');
      assert.equal(await editor.getByRole('button', { name: 'Issue invoice…' }).isDisabled(), true);
      await healthy('d1-d2-customs-blockers');
    });

    it('D3: that customs draft, without the authorization reference, can be voided', async () => {
      const invoice = section(3);
      await press(invoice.locator('[data-testid="sinv-editor"]'), 'Close draft');
      await press(invoice.locator('[data-testid="sinv-invoice-row"]'), 'Void');
      const panel = invoice.locator('[data-testid="sinv-void"]');
      await panel.locator('input').fill('Synthetic: draft no longer needed');
      await press(panel, 'Void invoice');
      assert.match(await textOf(invoice), /No draft or issued invoice now/);
      await healthy('d3-draft-voided');
    });

    it('D5: a withdrawn allocation shows its reason, administrator and time', async () => {
      const expenses = await open(4);
      const form = expenses.locator('[data-testid="sinv-expense-form"]');
      await field(form, 'Type').selectOption({ label: 'Freight / shipping' });
      await field(form, 'Amount').fill('900');
      await field(form, "Is it already inside the supplier's price?").selectOption('SEPARATE');
      await press(form, 'Record expense');
      const allocation = await open(5);
      const select = field(allocation, 'Expense to allocate');
      await select.selectOption(await select.locator('option', { hasText: 'Freight / shipping' }).getAttribute('value'));
      await field(allocation, 'Method').selectOption('UNITS');
      await press(allocation, 'Preview allocation');
      await press(allocation.locator('[data-testid="sinv-allocation-preview"]'), 'Save this allocation');
      await press(expenses.locator('tr', { hasText: 'Freight / shipping' }), 'Edit');
      const edit = expenses.locator('[data-testid="sinv-expense-form"]').first();
      await field(edit, 'Amount').fill('950');
      await edit.locator('[data-testid="sinv-expense-correction"] input').first().fill('Synthetic: receipt shows 950');
      await press(edit, 'Save changes');
      for (const part of [expenses, allocation]) {
        assert.match(await textOf(part.locator('[data-testid="sinv-withdrawal"]')), /Synthetic: receipt shows 950/);
        assert.match(await textOf(part.locator('[data-testid="sinv-withdrawal"]')), /admin/);
        assert.match(await textOf(part.locator('[data-testid="sinv-withdrawal"]')), /INR 900\.00/);
      }
      await press(allocation, 'Show earlier allocations');
      assert.match(await textOf(allocation), /Withdrawn .* admin ?Reason: Synthetic: receipt shows 950/);
      await healthy('d5-withdrawal');
    });

    it('the screens raised no errors and asked nothing unexpected', async () => {
      assert.deepEqual(ctx.blockedRequests.filter((u) => !/^chrome(-extension)?:\/\//.test(u)), []);
      // the one refused value ("abc") is an expected 400
      assert.deepEqual(ctx.consoleErrors.filter((e) => !/status of 400/.test(e)), []);
    });
  });
}
