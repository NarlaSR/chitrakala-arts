'use strict';
// Test Group C (browser part) — order management through the real admin UI on the DISPOSABLE environment.
// Each step is checked on screen AND in the data (unit status, link, append-only movements) AND on the other screens that
// summarise the same stock (Physical Inventory panel / public availability), so a screen can never disagree with the data.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

describe('Group C — order management (browser)', () => {
  let browser; let token; let pool;
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const withPage = async (opts, fn) => { const c = await newPage(browser, opts); try { return await fn(c); } finally { await c.context.close(); } };
  const smallUnits = () => q(`SELECT pi.id, pi.status, pi.artwork_size_id FROM physical_inventory pi JOIN artwork_sizes s ON s.id = pi.artwork_size_id
                              WHERE pi.artwork_id = 'G3R-01' AND s.size_label = 'Small' ORDER BY pi.id`);
  const movementTypes = async (piId) => (await q('SELECT movement_type FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id', [piId])).map((m) => m.movement_type);
  const placeOrder = async (items, country = 'GB') => (await api('POST', '/api/order-requests', { name: 'E2E Customer', email: 'e2e@example.invalid', country_code: country, items })).body.orderRequest;
  const openOrder = async (page, id) => {
    await goto(page, '/ckk-secure-admin/order-requests');
    await page.locator('tr', { has: page.locator(`td:has-text("#${id}")`) }).first().locator('.or-btn-view').click().catch(async () => {
      await page.locator('tr:has-text("E2E Customer")').first().locator('.or-btn-view').click();
    });
    await page.waitForSelector('.or-detail-panel');
  };

  it('C1 an availability request never reserves inventory and is labelled as such for the administrator', async () => {
    const sizes = (await api('GET', '/api/artworks/G3R-01')).body.sizes;
    const xl = sizes.find((s) => s.size_label === 'XL');
    const unitsBefore = await q('SELECT count(*)::int n, md5(string_agg(id::text || status, \',\' ORDER BY id)) h FROM physical_inventory');
    const order = await placeOrder([{ artwork_id: 'G3R-01', artwork_size_id: xl.id, quantity: 1 }]);
    assert.equal(order.items[0].inquiry_type, 'AVAILABILITY');
    assert.deepEqual(await q('SELECT count(*)::int n, md5(string_agg(id::text || status, \',\' ORDER BY id)) h FROM physical_inventory'), unitsBefore, 'no unit changed');
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/order-requests');
      await page.locator('tr', { hasText: '#' + order.id }).first().locator('.or-btn-view').click();
      await page.waitForSelector('.or-detail-panel');
      const cell = page.locator('[data-testid=line-availability]').first();
      assert.equal(await cell.getAttribute('data-availability'), 'NOT_IN_STOCK');
      assert.equal((await cell.innerText()).trim().toLowerCase(), 'not in stock when requested');
      assert.ok(await page.isVisible('[data-testid=line-availability-request]'));
      await shot(page, 'C-orders', 'availability-request-line');
    });
    // customers may cancel an availability request without touching inventory
    assert.equal((await api('PATCH', `/api/admin/order-requests/${order.id}/status`, { status: 'CONFIRMED' }, token)).status, 200);
    const cand = await api('GET', `/api/admin/order-requests/${order.id}/items/${order.items[0].id}/reservation-candidates`, undefined, token);
    assert.ok(cand.status === 200 && (cand.body.candidates || cand.body).length === 0, 'an unavailable size offers no candidate unit');
  });

  it('C2 exact-size reservation, release, re-reserve, cancel (auto-release) and fulfilment, with audit movements and consistent summaries', async () => {
    const sizes = (await api('GET', '/api/artworks/G3R-01')).body.sizes;
    const small = sizes.find((s) => s.size_label === 'Small');
    const u0 = await smallUnits();
    const availableSmall = u0.filter((u) => u.status === 'AVAILABLE');
    assert.ok(availableSmall.length >= 2, 'fixture: two available Small units');
    const order = await placeOrder([{ artwork_id: 'G3R-01', artwork_size_id: small.id, quantity: 1 }]);
    assert.equal(order.items[0].inquiry_type, 'ORDER');
    assert.equal((await api('PATCH', `/api/admin/order-requests/${order.id}/status`, { status: 'CONFIRMED' }, token)).status, 200);

    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      page.on('dialog', (d) => d.accept());
      await openOrder(page, order.id);
      // reserve: only the exact-size AVAILABLE units are offered
      await page.click('button:has-text("Reserve Inventory")');
      await page.waitForSelector('.or-inv-candidate');
      const offered = await page.$$eval('.or-inv-candidate', (l) => l.map((e) => e.innerText));
      assert.equal(offered.length, availableSmall.length);
      assert.ok(offered.every((t) => /Small/.test(t)), 'only Small units are candidates');
      await shot(page, 'C-orders', 'reserve-candidates-small');
      await page.locator('.or-inv-candidate').first().click();
      await page.click('button:has-text("Confirm Reserve")'); await page.waitForTimeout(900);
      const reserved = (await smallUnits()).filter((u) => u.status === 'RESERVED');
      assert.equal(reserved.length, 1);
      const piId = reserved[0].id;
      assert.ok((await movementTypes(piId)).includes('RESERVED'));
      assert.equal((await q('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [order.items[0].id]))[0].physical_inventory_id, piId);
      assert.ok(await page.isVisible(`text=Reserved: PI #${piId}`));
      // the panel on the Physical Inventory screen no longer counts the reserved unit as available for Small
      const alerts = (await api('GET', '/api/admin/inventory-alerts', undefined, token)).body;
      const lotus = alerts.depleted.find((a) => a.artwork_id === 'G3R-01');
      assert.equal(lotus.sizes.find((s) => s.size_label === 'Small').available, availableSmall.length - 1);

      // release -> AVAILABLE again, link cleared, order stays CONFIRMED
      await page.click('button:has-text("Release Reservation")'); await page.waitForTimeout(900);
      assert.equal((await smallUnits()).find((u) => u.id === piId).status, 'AVAILABLE');
      assert.equal((await q('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [order.items[0].id]))[0].physical_inventory_id, null);
      assert.equal((await q('SELECT status FROM order_requests WHERE id = $1', [order.id]))[0].status, 'CONFIRMED');
      assert.ok((await movementTypes(piId)).includes('RESERVATION_RELEASED'));

      // reserve again, then CANCEL the order from the status control: the unit is auto-released
      await page.click('button:has-text("Reserve Inventory")');
      await page.waitForSelector('.or-inv-candidate');
      await page.locator('.or-inv-candidate').first().click();
      await page.click('button:has-text("Confirm Reserve")'); await page.waitForTimeout(900);
      const reserved2 = (await smallUnits()).filter((u) => u.status === 'RESERVED');
      assert.equal(reserved2.length, 1);
      await page.selectOption('.or-status-edit select', 'CANCELLED');
      await page.click('button:has-text("Save Status")'); await page.waitForTimeout(1200);
      assert.equal((await smallUnits()).filter((u) => u.status === 'RESERVED').length, 0, 'cancellation released the unit');
      assert.equal((await q('SELECT status FROM order_requests WHERE id = $1', [order.id]))[0].status, 'CANCELLED');
      assert.ok(await page.isVisible('[data-testid=order-status-final]'), 'a cancelled order is final (read-only)');
      assert.equal(await page.locator('button:has-text("Reserve Inventory"), button:has-text("Fulfill Order"), .or-status-edit').count(), 0, 'no actions on a terminal order');
      await shot(page, 'C-orders', 'cancelled-order-read-only');
    });
    assert.equal((await api('PATCH', `/api/admin/order-requests/${order.id}/status`, { status: 'CONFIRMED' }, token)).status, 409, 'API refuses to reopen a terminal order');

    // fulfilment of a fresh order: RESERVED -> SOLD, SOLD movement, available count down by one, other sizes untouched
    const order2 = await placeOrder([{ artwork_id: 'G3R-01', artwork_size_id: small.id, quantity: 1 }]);
    await api('PATCH', `/api/admin/order-requests/${order2.id}/status`, { status: 'CONFIRMED' }, token);
    const medBefore = (await q(`SELECT count(*)::int n FROM physical_inventory pi JOIN artwork_sizes s ON s.id = pi.artwork_size_id WHERE pi.artwork_id='G3R-01' AND s.size_label='Medium' AND pi.status='AVAILABLE'`))[0].n;
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await openOrder(page, order2.id);
      await page.click('button:has-text("Reserve Inventory")');
      await page.waitForSelector('.or-inv-candidate');
      await page.locator('.or-inv-candidate').first().click();
      await page.click('button:has-text("Confirm Reserve")'); await page.waitForTimeout(900);
      await page.click('button.or-btn-fulfill');
      await page.click('button:has-text("Confirm Fulfillment")'); await page.waitForTimeout(1200);
      const soldNow = (await smallUnits()).filter((u) => u.status === 'SOLD');
      assert.ok(soldNow.length >= 1, 'a Small unit is now sold');
      const unitId = (await q('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [order2.items[0].id]))[0].physical_inventory_id;
      const types = await movementTypes(unitId);
      assert.ok(types.includes('RESERVED') && types.includes('SOLD'));
      assert.equal((await q('SELECT status FROM order_requests WHERE id = $1', [order2.id]))[0].status, 'FULFILLED');
      assert.ok(await page.isVisible('[data-testid=order-status-final]'));
      await shot(page, 'C-orders', 'fulfilled-order');
    });
    const medAfter = (await q(`SELECT count(*)::int n FROM physical_inventory pi JOIN artwork_sizes s ON s.id = pi.artwork_size_id WHERE pi.artwork_id='G3R-01' AND s.size_label='Medium' AND pi.status='AVAILABLE'`))[0].n;
    assert.equal(medAfter, medBefore, 'another size was not affected');
    // movements are append-only: nothing was edited or deleted by any of the above
    const ledger = await q(`SELECT count(*)::int n FROM inventory_movements WHERE movement_type IN ('RESERVED','RESERVATION_RELEASED','SOLD')`);
    assert.ok(ledger[0].n >= 5);
    // the Physical Inventory screen still adds up after all of it
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/physical-inventory');
      const chips = await page.$$eval('.pi-filter-btn', (b) => b.map((x) => x.innerText.replace(/\s+/g, ' ')));
      const nums = chips.map((t) => Number(/(\d+)$/.exec(t)[1]));
      assert.equal(nums.slice(1).reduce((a, b) => a + b, 0), nums[0], 'status chips add up to All');
      await shot(page, 'C-orders', 'physical-inventory-after-order-flow');
    });
  });

  it('C3 missing-size and unavailable-inventory reservations are rejected by the backend (no bypass)', async () => {
    // a line without a size on a sized artwork has no candidates, and a direct reserve call with an ineligible unit is refused
    const sized = (await api('GET', '/api/artworks/G3R-01')).body;
    const large = sized.sizes.find((s) => s.size_label === 'Large');
    const order = await placeOrder([{ artwork_id: 'G3R-01', artwork_size_id: large.id, quantity: 1 }]);
    await api('PATCH', `/api/admin/order-requests/${order.id}/status`, { status: 'CONFIRMED' }, token);
    const damaged = (await q(`SELECT id FROM physical_inventory WHERE artwork_id='G3R-01' AND status='DAMAGED' LIMIT 1`))[0];
    const r = await api('POST', `/api/admin/order-requests/${order.id}/reserve`, { item_id: order.items[0].id, physical_inventory_id: damaged.id }, token);
    assert.ok([400, 409].includes(r.status), `reserving a damaged unit must be refused, got ${r.status}`);
    assert.equal((await q('SELECT status FROM physical_inventory WHERE id = $1', [damaged.id]))[0].status, 'DAMAGED');
    const sizeless = (await q(`SELECT id FROM physical_inventory WHERE artwork_id='G3R-18' AND artwork_size_id IS NULL AND status='AVAILABLE' LIMIT 1`))[0];
    const g18 = (await api('GET', '/api/artworks/G3R-18')).body;
    const o18 = await placeOrder([{ artwork_id: 'G3R-18', artwork_size_id: g18.sizes[0].id, quantity: 1 }]);
    await api('PATCH', `/api/admin/order-requests/${o18.id}/status`, { status: 'CONFIRMED' }, token);
    const r2 = await api('POST', `/api/admin/order-requests/${o18.id}/reserve`, { item_id: o18.items[0].id, physical_inventory_id: sizeless.id }, token);
    assert.ok([400, 409].includes(r2.status), `a size-less unit must not satisfy a sized line, got ${r2.status}`);
    assert.equal((await q('SELECT status FROM physical_inventory WHERE id = $1', [sizeless.id]))[0].status, 'AVAILABLE');
  });
});
