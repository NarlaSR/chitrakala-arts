'use strict';
// P0 — a new shipment from creation to a completed sale, driven through the real admin and customer screens on a DISPOSABLE
// environment, with the data (units, movements, counts) checked after every stage and invalid steps proven to change nothing.
//
//   create shipment -> add catalog artworks (sized + unsized, quantities) -> units created -> READY_TO_SHIP -> SHIPPED (carrier,
//   date) -> IN_TRANSIT -> CUSTOMS -> DELIVERED (date, units RECEIVED) -> inspect -> AVAILABLE -> publish -> customer request ->
//   CONFIRMED -> reserve exact unit -> fulfil -> order FULFILLED / unit SOLD -> audit trails and counts reconcile.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

const TAG = process.env.E2E_TAG || 'E2E';
const STAGING = process.env.E2E_PROFILE === 'staging';   // on staging nothing is ever deleted: synthetic rows stay, clearly tagged

describe('P0 shipment creation through completed sale', () => {
  let browser; let token; let pool;
  const S = { ref: `${TAG}-LIFE-${Date.now()}` };           // shared state across the ordered steps
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const withPage = async (opts, fn) => { const c = await newPage(browser, opts); try { return await fn(c); } finally { await c.context.close(); } };
  const patch = (id, b) => api('PATCH', `/api/admin/shipments/${id}`, b, token);
  const units = () => q('SELECT id, artwork_id, artwork_size_id, status, received_date FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [S.shipmentId]);
  const movementCount = async () => (await q('SELECT count(*)::int n FROM inventory_movements'))[0].n;
  const snapshot = async () => ({
    ship: await q(`SELECT md5(string_agg(id::text || status || coalesce(shipped_date::text,'') || coalesce(delivered_date::text,''), ',' ORDER BY id)) h FROM shipments`),
    pi: await q(`SELECT md5(string_agg(id::text || status, ',' ORDER BY id)) h, count(*)::int n FROM physical_inventory`),
    items: await q('SELECT count(*)::int n FROM shipment_items'),
    mov: await q('SELECT count(*)::int n FROM inventory_movements'),
  });
  const mk = async (title, extra) => {
    const r = await api('POST', '/api/artworks', { title: `${title} ${S.ref}`, category: 'dot-mandala', description: 'Synthetic lifecycle fixture', status: 'IN_STOCK', ...extra }, token);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };

  before(async () => {
    S.sized = await mk(`${TAG} Lifecycle Sized`, { price: '3000', sizes: [{ size: 'Small', price: '1500' }, { size: 'Large', price: '3000' }] });
    S.single = await mk(`${TAG} Lifecycle Single`, { price: '2000', sizes: [] });
    S.sizes = await q('SELECT id, size_label FROM artwork_sizes WHERE artwork_id = $1', [S.sized.id]);
    S.small = S.sizes.find((s) => s.size_label === 'Small'); S.large = S.sizes.find((s) => s.size_label === 'Large');
  });

  it('1. create a shipment through the form (DRAFT)', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/shipments/create');
      await page.fill('input[name=reference_number]', S.ref);
      await page.fill('input[name=source_location]', 'India - Artist Studio (synthetic)');
      await page.fill('input[name=destination_location]', 'USA - Warehouse (synthetic)');
      await page.click('button[type=submit]');
      await page.waitForURL(/\/shipments\/\d+$/, { timeout: 15000 });
      S.shipmentId = Number(page.url().split('/').pop());
      await shot(page, 'P0-lifecycle', '01-shipment-created-draft');
    });
    const [sh] = await q('SELECT status, shipped_date, delivered_date, carrier FROM shipments WHERE id = $1', [S.shipmentId]);
    assert.equal(sh.status, 'DRAFT'); assert.equal(sh.shipped_date, null);
    assert.equal((await q('SELECT count(*)::int n FROM shipments WHERE reference_number = $1', [S.ref]))[0].n, 1, 'one shipment, no duplicate');
  });

  it('2. add existing catalog artworks with quantities; units and manifest agree; a missing size and a duplicate are refused', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, `/ckk-secure-admin/shipments/${S.shipmentId}`);
      const add = async (title, sizeLabel, qty) => {
        await page.fill('.asd-add-form input[role=combobox]', title);
        await page.locator('.asd-picker-option', { hasText: title }).first().click();
        if (sizeLabel) await page.selectOption('.asd-add-form select', { label: sizeLabel });
        await page.fill('.asd-add-form input[name=quantity]', String(qty));
        await page.click('button:has-text("Add to Shipment")');
        await page.waitForSelector('button:has-text("Add to Shipment")', { timeout: 20000 });
        await page.waitForTimeout(1500);
      };
      // a sized artwork without a size is refused and creates nothing
      const before = await snapshot();
      await page.fill('.asd-add-form input[role=combobox]', `${TAG} Lifecycle Sized ${S.ref}`);
      await page.locator('.asd-picker-option', { hasText: `${TAG} Lifecycle Sized ${S.ref}` }).first().click();
      await page.fill('.asd-add-form input[name=quantity]', '1');
      await page.click('button:has-text("Add to Shipment")');
      await page.waitForTimeout(700);
      assert.deepEqual(await snapshot(), before, 'a rejected add changes nothing (no manifest row, no unit, no movement)');
      assert.ok(await page.locator('.asd-error').count() > 0, 'the refusal is shown');
      await page.click('.asd-picker-link').catch(() => {});

      await goto(page, `/ckk-secure-admin/shipments/${S.shipmentId}`);
      await add(`${TAG} Lifecycle Sized ${S.ref}`, 'Small', 2);
      await add(`${TAG} Lifecycle Sized ${S.ref}`, 'Large', 1);
      await add(`${TAG} Lifecycle Single ${S.ref}`, null, 1);
      await shot(page, 'P0-lifecycle', '02-manifest-and-units');
      await page.waitForFunction(() => document.querySelectorAll('.asd-pi-table tbody tr').length === 4, null, { timeout: 20000 });   // a remote database answers more slowly
      assert.equal(await page.locator('.asd-pi-table tbody tr').count(), 4);
    });
    const u = await units();
    assert.equal(u.length, 4); assert.ok(u.every((x) => x.status === 'PENDING_SHIPMENT'));
    assert.equal(u.filter((x) => x.artwork_size_id === S.small.id).length, 2);
    assert.equal(u.filter((x) => x.artwork_size_id === S.large.id).length, 1);
    assert.equal(u.filter((x) => x.artwork_id === S.single.id && x.artwork_size_id === null).length, 1);
    const items = await q('SELECT id, quantity, (SELECT count(*)::int FROM physical_inventory p WHERE p.shipment_id = $1 AND p.artwork_id = si.artwork_id AND p.artwork_size_id IS NOT DISTINCT FROM si.artwork_size_id) AS made FROM shipment_items si WHERE shipment_id = $1', [S.shipmentId]);
    assert.equal(items.length, 3);
    assert.ok(items.every((i) => i.quantity === i.made), 'each manifest line has exactly its quantity of units');
    const created = await q(`SELECT count(*)::int n FROM inventory_movements WHERE movement_type = 'CREATED' AND physical_inventory_id = ANY($1)`, [u.map((x) => x.id)]);
    assert.equal(created[0].n, 4, 'one CREATED movement per unit');
    const dup = await api('POST', `/api/admin/shipments/${S.shipmentId}/items`, { artwork_id: S.sized.id, artwork_size_id: S.small.id, quantity: 1 }, token);
    assert.equal(dup.status, 409, 'the same artwork + size cannot be added twice');
    assert.equal((await units()).length, 4);
  });

  it('3. invalid transitions and bad input are refused and leave every record exactly as it was', async () => {
    const before = await snapshot();
    const bad = [
      [{ status: 'DELIVERED' }, 400, /A shipment cannot be changed from “Draft” to “Delivered”/],
      [{ status: 'SHIPPED' }, 400, /carrier is required/],
      [{ status: 'CANCELLED' }, 400, /cancellation_reason is required/],
      [{ status: 'SHIPPED', carrier: 'X', shipped_date: '2026-02-31' }, 400, /valid date/],
      [{ status: 'NOT_A_STATUS' }, 400, /A shipment cannot be changed from “Draft” to “Not a status”/],
    ];
    for (const [body, status, re] of bad) {
      const r = await patch(S.shipmentId, body);
      assert.equal(r.status, status, JSON.stringify(body) + ' -> ' + JSON.stringify(r.body));
      assert.match(r.body.error, re);
    }
    assert.deepEqual(await snapshot(), before, 'nothing changed by any refused request');
    // a cancellation that must be refused part-way (a unit has progressed) rolls back completely
    const side = (await api('POST', '/api/admin/shipments', { reference_number: `${S.ref}-ROLLBACK`, source_location: 'a', destination_location: 'b' }, token)).body;
    await api('POST', `/api/admin/shipments/${side.id}/items`, { artwork_id: S.single.id, quantity: 2 }, token);
    const sideUnits = await q('SELECT id FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [side.id]);
    await q(`UPDATE physical_inventory SET status = 'RECEIVED' WHERE id = $1`, [sideUnits[1].id]);
    const snap2 = await snapshot();
    const r = await patch(side.id, { status: 'CANCELLED', cancellation_reason: 'rollback test' });
    assert.equal(r.status, 409); assert.equal(r.body.code, 'SHIPMENT_UNITS_PROGRESSED');
    assert.deepEqual(await snapshot(), snap2, 'the pending unit was NOT archived and the shipment is still DRAFT');
    assert.equal((await q('SELECT status FROM shipments WHERE id = $1', [side.id]))[0].status, 'DRAFT');
    // clean the side fixture so the lifecycle counts below stay exact
    if (!STAGING) {
      await q('DELETE FROM inventory_movements WHERE physical_inventory_id = ANY($1)', [sideUnits.map((x) => x.id)]);
      await q('DELETE FROM physical_inventory WHERE shipment_id = $1', [side.id]);
      await q('DELETE FROM shipment_items WHERE shipment_id = $1', [side.id]);
      await q('DELETE FROM shipments WHERE id = $1', [side.id]);
    }
  });

  it('4. READY_TO_SHIP, SHIPPED (carrier required, dates), IN_TRANSIT, CUSTOMS, DELIVERED through the status control', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      const save = async (status, fill) => {
        await goto(page, `/ckk-secure-admin/shipments/${S.shipmentId}`);
        await page.selectOption('.asd-status-form select', status);
        if (fill) await fill();
        await page.click('button:has-text("Save Status")');
        await page.waitForTimeout(1000);
      };
      await save('READY_TO_SHIP');
      assert.equal((await q('SELECT status FROM shipments WHERE id = $1', [S.shipmentId]))[0].status, 'READY_TO_SHIP');
      assert.ok((await units()).every((u) => u.status === 'PENDING_SHIPMENT'));

      // SHIPPED without a carrier: the screen refuses and nothing changes
      await save('SHIPPED');
      assert.match(await page.innerText('.asd-error'), /Carrier is required/);
      assert.equal((await q('SELECT status FROM shipments WHERE id = $1', [S.shipmentId]))[0].status, 'READY_TO_SHIP');

      await save('SHIPPED', async () => {
        await page.fill('input[placeholder="Carrier (required)"]', 'E2E Carrier');
        await page.fill('input[aria-label="Shipped date (defaults to today)"]', '2026-11-25');
      });
      let [sh] = await q('SELECT status, carrier, shipped_date::text s, delivered_date::text d FROM shipments WHERE id = $1', [S.shipmentId]);
      assert.deepEqual([sh.status, sh.carrier, sh.s, sh.d], ['SHIPPED', 'E2E Carrier', '2026-11-25', null]);
      assert.ok((await units()).every((u) => u.status === 'IN_TRANSIT'), 'units follow the shipment into transit');
      await shot(page, 'P0-lifecycle', '03-shipped');

      await save('IN_TRANSIT'); await save('CUSTOMS');
      // a delivery dated before the shipment is refused (API) with no change
      const early = await patch(S.shipmentId, { status: 'DELIVERED', delivered_date: '2026-11-20' });
      assert.equal(early.status, 400); assert.equal(early.body.code, 'DATE_ORDER_INVALID');
      await save('DELIVERED', async () => { await page.fill('input[aria-label="Delivered date (defaults to today)"]', '2026-11-29'); });
      [sh] = await q('SELECT status, shipped_date::text s, delivered_date::text d FROM shipments WHERE id = $1', [S.shipmentId]);
      assert.deepEqual([sh.status, sh.s, sh.d], ['DELIVERED', '2026-11-25', '2026-11-29']);
      const u = await units();
      assert.ok(u.every((x) => x.status === 'RECEIVED' && x.received_date), 'units are RECEIVED when the shipment is delivered');
      await shot(page, 'P0-lifecycle', '04-delivered-units-received');
    });
    const types = (await q(`SELECT movement_type, count(*)::int n FROM inventory_movements WHERE physical_inventory_id = ANY($1) GROUP BY movement_type`, [(await units()).map((u) => u.id)]));
    const n = Object.fromEntries(types.map((t) => [t.movement_type, t.n]));
    assert.deepEqual([n.CREATED, n.SHIPPED, n.RECEIVED], [4, 4, 4], 'every unit has exactly one CREATED, SHIPPED and RECEIVED movement');
  });

  it('5. inspect each unit and make eligible units AVAILABLE through the shipment screen; the Large unit stays only INSPECTED', async () => {
    const all = await units();
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, `/ckk-secure-admin/shipments/${S.shipmentId}`);
      const rowOf = (id) => page.locator('.asd-pi-table tbody tr', { has: page.locator(`td:text-is("#${id}")`) });
      const click = async (id, label) => { await rowOf(id).locator(`button:has-text("${label}")`).click(); await page.waitForTimeout(800); };
      for (const unit of all) {
        await click(unit.id, 'Mark Inspected');
        if (unit.artwork_size_id !== S.large.id) await click(unit.id, 'Mark Available');
      }
      await shot(page, 'P0-lifecycle', '05-inspected-available');
    });
    const u = await units();
    assert.deepEqual(u.map((x) => x.status), u.map((x) => (x.artwork_size_id === S.large.id ? 'INSPECTED' : 'AVAILABLE')));
    // an AVAILABLE unit cannot be made available twice and a RECEIVED->AVAILABLE shortcut is not possible
    const again = await api('PATCH', `/api/admin/physical-inventory/${u[0].id}/status`, { status: 'AVAILABLE' }, token);
    assert.equal(again.status, 400);
  });

  it('6. publishing needs no override (inspected/available units exist) and the public site is size-aware', async () => {
    for (const a of [S.sized, S.single]) {
      const r = await api('PUT', `/api/artworks/${a.id}`, { show_on_website: true }, token);
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    assert.match((await q('SELECT sku FROM artworks WHERE id = $1', [S.sized.id]))[0].sku, /^CKS-\d{4}-DM-\d{5}$/);
    const pub = (await api('GET', `/api/artworks/${S.sized.id}`)).body;
    const state = Object.fromEntries(pub.sizes.map((s) => [s.size_label, s.availability]));
    assert.deepEqual(state, { Small: 'IN_STOCK', Large: 'UNAVAILABLE' }, 'only the size with an AVAILABLE unit is In Stock');
    assert.equal((await api('GET', `/api/artworks/${S.single.id}`)).body.availability, 'IN_STOCK');
  });

  it('7. customer request through the public site: stored quote, no reservation, no change to any unit', async () => {
    const unitsBefore = await units();
    await withPage({ width: 1280 }, async ({ page }) => {
      await goto(page, `/art/${S.sized.id}?geo=GB`);
      const idx = (await api('GET', `/api/artworks/${S.sized.id}`)).body.sizes.findIndex((s) => s.size_label === 'Small');
      await page.selectOption('#request-size-select', String(idx));
      await page.click('[data-testid=request-button]');
      await page.locator('.request-cart-btn:visible').first().click();
      await page.fill('.request-details-form input[type=text]', `${TAG} Lifecycle Customer`);
      await page.fill('.request-details-form input[type=email]', 'lifecycle@example.invalid');
      await page.click('.request-details-form button[type=submit]');
      await page.waitForURL(/request-confirmation/, { timeout: 15000 });
      await shot(page, 'P0-lifecycle', '06-customer-confirmation');
    });
    const [order] = await q(`SELECT id, status FROM order_requests WHERE customer_email = 'lifecycle@example.invalid' ORDER BY id DESC LIMIT 1`);
    S.orderId = order.id;
    assert.equal(order.status, 'NEW');
    const [line] = await q('SELECT * FROM order_request_items WHERE order_request_id = $1', [S.orderId]);
    assert.equal(line.artwork_size_id, S.small.id); assert.equal(line.inquiry_type, 'ORDER'); assert.equal(line.quoted_currency, 'USD');
    assert.equal(line.physical_inventory_id, null, 'a request is not a reservation');
    S.itemId = line.id;
    assert.deepEqual(await units(), unitsBefore, 'no unit changed');
  });

  it('8. admin confirms, reserves the exact Small unit (not the Large one) and fulfils: order FULFILLED, unit SOLD, audit trails complete', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/order-requests');
      await page.locator('tr', { hasText: `#${S.orderId}` }).first().locator('.or-btn-view').click();
      await page.waitForSelector('.or-detail-panel');
      // not reservable until CONFIRMED
      assert.equal(await page.locator('button:has-text("Reserve Inventory")').count(), 0);
      await page.selectOption('.or-status-edit select', 'CONFIRMED');
      await page.click('button:has-text("Save Status")'); await page.waitForTimeout(1000);
      await page.click('button:has-text("Reserve Inventory")');
      await page.waitForSelector('.or-inv-candidate');
      const offered = await page.$$eval('.or-inv-candidate', (l) => l.map((e) => e.innerText));
      assert.equal(offered.length, 2, 'both AVAILABLE Small units, and nothing else, are candidates');
      assert.ok(offered.every((t) => /Small/.test(t)));
      await page.locator('.or-inv-candidate').first().click();
      await page.click('button:has-text("Confirm Reserve")'); await page.waitForTimeout(1000);
      await shot(page, 'P0-lifecycle', '07-reserved');
      await page.click('button.or-btn-fulfill');
      await page.click('button:has-text("Confirm Fulfillment")'); await page.waitForTimeout(1300);
      assert.ok(await page.isVisible('[data-testid=order-status-final]'));
      await shot(page, 'P0-lifecycle', '08-fulfilled');
    });
    const [order] = await q('SELECT status FROM order_requests WHERE id = $1', [S.orderId]);
    assert.equal(order.status, 'FULFILLED');
    const [line] = await q('SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [S.itemId]);
    const sold = (await q('SELECT id, status, artwork_size_id FROM physical_inventory WHERE id = $1', [line.physical_inventory_id]))[0];
    assert.equal(sold.status, 'SOLD'); assert.equal(sold.artwork_size_id, S.small.id);
    // the audit trail of the sold unit, in order
    const trail = (await q('SELECT movement_type FROM inventory_movements WHERE physical_inventory_id = $1 ORDER BY id', [sold.id])).map((m) => m.movement_type);
    const expected = ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED', 'RESERVED', 'SOLD'];
    let at = 0; for (const t of trail) { const i = expected.indexOf(t, at); assert.ok(i >= 0, `unexpected or out-of-order movement ${t} in ${trail.join(' > ')}`); at = i; }
    for (const must of ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'RESERVED', 'SOLD']) assert.ok(trail.includes(must), `${must} recorded`);
    assert.equal((await q(`SELECT count(*)::int n FROM inventory_movements WHERE physical_inventory_id = $1 AND created_by IS NULL`, [sold.id]))[0].n, 0, 'every movement records who did it');
  });

  it('9. counts reconcile: no duplicate or missing units, the other Small unit is still available, screens agree', async () => {
    const u = await units();
    assert.equal(u.length, 4, 'still exactly the four units that were manifested');
    assert.deepEqual(u.map((x) => x.status).sort(), ['AVAILABLE', 'AVAILABLE', 'INSPECTED', 'SOLD']);
    const perArtwork = await q('SELECT artwork_id, count(*)::int n FROM physical_inventory WHERE artwork_id = ANY($1) AND shipment_id = $2 GROUP BY artwork_id', [[S.sized.id, S.single.id], S.shipmentId]);
    assert.deepEqual(Object.fromEntries(perArtwork.map((r) => [r.artwork_id, r.n])), { [S.sized.id]: 3, [S.single.id]: 1 });
    assert.equal((await q('SELECT count(*)::int n FROM shipments WHERE reference_number = $1', [S.ref]))[0].n, 1);
    const ship = (await q(`SELECT count(*) FILTER (WHERE movement_type = 'CREATED')::int c, count(*) FILTER (WHERE movement_type = 'SHIPPED')::int s, count(*) FILTER (WHERE movement_type = 'RECEIVED')::int r
                           FROM inventory_movements WHERE physical_inventory_id = ANY($1)`, [u.map((x) => x.id)]))[0];
    assert.deepEqual([ship.c, ship.s, ship.r], [4, 4, 4], 'no duplicated or missing shipment movement');
    // public availability after the sale: Small still In Stock (one left), Large still unavailable
    const pub = (await api('GET', `/api/artworks/${S.sized.id}`)).body;
    assert.deepEqual(Object.fromEntries(pub.sizes.map((s) => [s.size_label, s.availability])), { Small: 'IN_STOCK', Large: 'UNAVAILABLE' });
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, `/ckk-secure-admin/physical-inventory?artwork_id=${S.sized.id}`);
      const chips = await page.$$eval('.pi-filter-btn', (b) => b.map((x) => x.innerText.replace(/\s+/g, ' ')));
      const num = (l) => Number(chips.find((t) => t.startsWith(l)).split(' ').pop());
      assert.deepEqual([num('All'), num('Available'), num('Sold'), num('Inspected')], [3, 1, 1, 1]);
      await shot(page, 'P0-lifecycle', '09-physical-inventory-after-sale');
    });
  });
});
