'use strict';
// P0 — (B) made-to-order customer inquiry through the public site and the admin screen, and (C) backward compatibility:
// legacy order records (no quote, no recorded inquiry type, no availability snapshot) and orders whose artwork was deleted.
// Disposable environment only.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

describe('P0 made-to-order inquiry and legacy compatibility', () => {
  let browser; let token; let pool;
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const withPage = async (opts, fn) => { const c = await newPage(browser, opts); try { return await fn(c); } finally { await c.context.close(); } };
  const unitsHash = async () => (await q(`SELECT count(*)::int n, md5(string_agg(id::text || status || coalesce(artwork_size_id::text,''), ',' ORDER BY id)) h FROM physical_inventory`))[0];
  const gb = (usd) => `$${(Math.round(Math.round(Number(usd) * 100) * 115 / 100) / 100).toFixed(2)}`;

  // ── B: made-to-order inquiry ──────────────────────────────────────────────────────────────────────────────────
  for (const c of [
    { id: 'G3R-10', label: 'unsized made-to-order', size: null },
    { id: 'G3R-11', label: 'sized made-to-order, size WITH an available unit', size: 'Small' },
    { id: 'G3R-11', label: 'sized made-to-order, size with NO unit at all', size: 'Large' },
  ]) {
    it(`B: ${c.id} ${c.label}: price, currency, request, stored quote, administrator view, no inventory touched`, async () => {
      const art = (await api('GET', `/api/artworks/${c.id}`)).body;
      const sizeObj = c.size ? art.sizes.find((s) => s.size_label === c.size) : null;
      const baseUsd = sizeObj ? sizeObj.price_usd : art.price_usd;
      const want = gb(baseUsd);
      const email = `mto-${c.id}-${c.size || 'none'}@example.invalid`.toLowerCase();
      const before = await unitsHash();
      await withPage({ width: 1280 }, async ({ page }) => {
        await goto(page, `/art/${c.id}?geo=GB`);
        assert.match(await page.textContent('[data-testid=artwork-availability]'), /Made to Order/i);
        if (c.size) {
          const idx = art.sizes.findIndex((s) => s.size_label === c.size);
          await page.selectOption('#request-size-select', String(idx));
          assert.match(await page.textContent('[data-testid=artwork-availability]'), new RegExp(`Made to Order — ${c.size}`, 'i'), 'made to order whatever the stock of that size');
          const option = await page.$eval('#request-size-select option:checked', (o) => o.textContent);
          assert.ok(option.includes(want), `selector shows ${want}: ${option}`);
        }
        assert.ok((await page.innerText('.art-specifications')).includes(want), `page shows ${want} (USD + 15%)`);
        assert.ok(!/15%|markup/i.test(await page.innerText('.art-specifications')), 'D-4: the percentage is not stated to customers');
        assert.match(await page.textContent('[data-testid=request-button]'), /Add to/i, 'orderable, not "Request Availability"');
        await page.click('[data-testid=request-button]');
        await page.locator('.request-cart-btn:visible').first().click();
        const cart = await page.innerText('.request-cart-modal');
        assert.ok(cart.includes(want) && /Made to Order/i.test(cart), 'cart shows the price and the made-to-order label');
        assert.equal(await page.locator('[data-testid=availability-request-notice]').count(), 0, 'it is an order inquiry, not an availability request');
        await page.fill('.request-details-form input[type=text]', 'E2E MTO Customer');
        await page.fill('.request-details-form input[type=email]', email);
        await page.click('.request-details-form button[type=submit]');
        await page.waitForURL(/request-confirmation/, { timeout: 15000 });
        assert.ok((await page.innerText('body')).includes(want), 'confirmation shows the same price');
        await shot(page, 'P0-made-to-order', `confirmation-${c.id}-${c.size || 'unsized'}`);
      });
      const [order] = await q('SELECT id, status, quote_currency, quote_total::float8 AS total, quote_country_code FROM order_requests WHERE customer_email = $1 ORDER BY id DESC LIMIT 1', [email]);
      assert.equal(order.status, 'NEW'); assert.equal(order.quote_country_code, 'GB'); assert.equal(order.quote_currency, 'USD');
      const [line] = await q('SELECT * FROM order_request_items WHERE order_request_id = $1', [order.id]);
      assert.equal(line.snapshot_availability, 'MADE_TO_ORDER'); assert.equal(line.inquiry_type, 'ORDER');
      assert.equal(`$${Number(line.quoted_unit_price).toFixed(2)}`, want, 'stored quote = what the customer saw');
      assert.equal(line.quote_basis, 'USD_INTL_15');
      assert.equal(line.physical_inventory_id, null, 'no unit is reserved by an inquiry');
      assert.deepEqual(await unitsHash(), before, 'no physical unit was created, reserved or changed');
      // the administrator sees it, labelled made to order (not as stock), with the stored quote
      await withPage({ width: 1440, admin: true }, async ({ page }) => {
        await goto(page, '/ckk-secure-admin/order-requests');
        await page.locator('tr', { hasText: `#${order.id}` }).first().locator('.or-btn-view').click();
        await page.waitForSelector('[data-testid=line-availability]');
        assert.equal(await page.getAttribute('[data-testid=line-availability]', 'data-availability'), 'MADE_TO_ORDER');
        assert.ok((await page.innerText('[data-testid=line-quote]')).includes(want));
        assert.equal(await page.locator('button:has-text("Reserve Inventory")').count(), 0, 'not confirmed yet: nothing to reserve');
        await shot(page, 'P0-made-to-order', `admin-${c.id}-${c.size || 'unsized'}`);
      });
    });
  }

  it('B: a confirmed made-to-order order needs no unit: reservation is optional and fulfilment does not create or consume stock', async () => {
    const art = (await api('GET', '/api/artworks/G3R-10')).body;
    const r = await api('POST', '/api/order-requests', { name: 'E2E MTO Fulfil', email: 'mto-fulfil@example.invalid', country_code: 'US', items: [{ artwork_id: art.id, quantity: 1 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.orderRequest.id;
    assert.equal((await api('PATCH', `/api/admin/order-requests/${id}/status`, { status: 'CONFIRMED' }, token)).status, 200);
    const before = await unitsHash();
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/order-requests');
      await page.locator('tr', { hasText: `#${id}` }).first().locator('.or-btn-view').click();
      await page.waitForSelector('.or-detail-panel');
      await page.waitForSelector('button:has-text("Reserve a unit (optional)")', { timeout: 10000 });   // reservation is offered, but only as optional
      assert.match(await page.innerText('.or-fulfill-eligibility-list'), /Made-to-Order — no PI required/);
      await page.click('button.or-btn-fulfill');
      await page.click('button:has-text("Confirm Fulfillment")'); await page.waitForTimeout(1200);
      assert.ok(await page.isVisible('[data-testid=order-status-final]'));
      await shot(page, 'P0-made-to-order', 'admin-mto-fulfilled-no-unit');
    });
    assert.equal((await q('SELECT status FROM order_requests WHERE id = $1', [id]))[0].status, 'FULFILLED');
    assert.deepEqual(await unitsHash(), before, 'fulfilling a made-to-order line changes no unit');
  });

  // ── C: backward compatibility ─────────────────────────────────────────────────────────────────────────────────
  it('C: legacy orders (no quote, no inquiry type, no availability snapshot) and orders whose artwork was deleted open and behave safely', async () => {
    // legacy: minimal pre-migration style rows inserted directly
    const [legacy] = await q(`INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('E2E Legacy', 'legacy@example.invalid', 'CONFIRMED') RETURNING id`);
    await q(`INSERT INTO order_request_items (order_request_id, artwork_id, quantity, snapshot_title) VALUES ($1, 'G3R-04', 1, 'Legacy line without any snapshot')`, [legacy.id]);
    // deleted artwork: records like this exist from before ARCH-POS-01, when an artwork named on an order could be deleted
    const art = (await api('POST', '/api/artworks', { title: 'E2E to be deleted', category: 'dot-mandala', description: 'Synthetic artwork that will be deleted', status: 'IN_STOCK', price: '2000', sizes: [{ size: 'Small', price: '2000' }, { size: 'Large', price: '3000' }] }, token)).body;
    await api('PUT', `/api/artworks/${art.id}`, { show_on_website: true, override_no_inventory: 'true' }, token);
    const small = (await q('SELECT id FROM artwork_sizes WHERE artwork_id = $1 AND size_label = $2', [art.id, 'Small']))[0];
    await q(`INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source) VALUES ($1, $2, 'AVAILABLE', 'e2e')`, [art.id, small.id]);
    const placed = await api('POST', '/api/order-requests', { name: 'E2E Deleted', email: 'deleted@example.invalid', country_code: 'US', items: [{ artwork_id: art.id, artwork_size_id: small.id, quantity: 1 }] });
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    const deletedOrder = placed.body.orderRequest.id;
    await api('PATCH', `/api/admin/order-requests/${deletedOrder}/status`, { status: 'CONFIRMED' }, token);
    await q('DELETE FROM physical_inventory WHERE artwork_id = $1', [art.id]);                // an artwork with units cannot be deleted
    const del = await api('DELETE', `/api/artworks/${art.id}`, undefined, token);
    assert.deepEqual([del.status, del.body.code], [409, 'ARTWORK_HAS_HISTORY'], 'the application no longer deletes it');
    await q('DELETE FROM artworks WHERE id = $1', [art.id]);                                  // recreate the legacy state
    const [orphan] = await q('SELECT artwork_id, artwork_size_id, snapshot_title, snapshot_size_label FROM order_request_items WHERE order_request_id = $1', [deletedOrder]);
    assert.equal(orphan.artwork_id, null); assert.equal(orphan.artwork_size_id, null);
    assert.ok(orphan.snapshot_title && orphan.snapshot_size_label === 'Small', 'the snapshot still says what was requested');

    const before = await unitsHash();
    await withPage({ width: 1440, admin: true }, async ({ page, consoleErrors }) => {
      await goto(page, '/ckk-secure-admin/order-requests');
      // legacy order
      await page.locator('tr', { hasText: `#${legacy.id}` }).first().locator('.or-btn-view').click();
      await page.waitForSelector('[data-testid=line-availability]');
      assert.equal(await page.getAttribute('[data-testid=line-availability]', 'data-availability'), 'NOT_RECORDED', 'an older line never claims "in stock"');
      assert.ok(await page.isVisible('text=Legacy line without any snapshot'));
      assert.match(await page.innerText('.or-fulfill-eligibility-list'), /Unresolved item type|review required|reservation required/i, 'cannot be fulfilled without review');
      assert.equal(await page.locator('button.or-btn-fulfill').count(), 0, 'no Fulfill button for an unresolved line');
      await shot(page, 'P0-compat', 'legacy-order-open');
      await page.locator('tr', { hasText: `#${legacy.id}` }).first().locator('.or-btn-view').click();
      // order whose artwork was deleted
      await page.locator('tr', { hasText: `#${deletedOrder}` }).first().locator('.or-btn-view').click();
      await page.waitForSelector('.or-detail-panel >> text=E2E to be deleted', { timeout: 10000 });
      assert.ok((await page.innerText('.or-detail-panel')).includes('E2E to be deleted'), 'the line still shows the title that was requested');
      await page.click('button:has-text("Reserve Inventory")');
      await page.waitForSelector('.or-inv-empty-state, .or-inv-candidate');
      assert.equal(await page.locator('.or-inv-candidate').count(), 0, 'no unit can be offered for a deleted artwork');
      assert.match(await page.innerText('.or-inv-empty-state'), /no longer in the catalogue/, 'the explanation names the real reason');
      await shot(page, 'P0-compat', 'deleted-artwork-order-open');
      assert.deepEqual(consoleErrors.filter((e) => !/favicon/.test(e) && !/status code 4\d\d|\(4\d\d/.test(e)), [], 'no script error while opening them');
    });
    // refused safely at the API, nothing changed
    for (const id of [legacy.id, deletedOrder]) {
      const f = await api('PATCH', `/api/admin/order-requests/${id}/status`, { status: 'FULFILLED' }, token);
      assert.ok([400, 409].includes(f.status), `fulfil without a reserved unit is refused (got ${f.status})`);
      assert.equal((await q('SELECT status FROM order_requests WHERE id = $1', [id]))[0].status, 'CONFIRMED');
    }
    assert.deepEqual(await unitsHash(), before);
    // and both can still be closed by the administrator
    for (const id of [legacy.id, deletedOrder]) assert.equal((await api('PATCH', `/api/admin/order-requests/${id}/status`, { status: 'CANCELLED' }, token)).status, 200);
    const list = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
    assert.ok(list.some((o) => o.id === legacy.id) && list.some((o) => o.id === deletedOrder), 'the list endpoint still returns them');
  });
});
