'use strict';
// B1 (2026-12-02) — recording a historical arrival whose departure date is unknown, through the real admin screens.
//
//   courier batch:     DRAFT -> SHIPPED (carrier DHL, "Departure date unknown") -> IN_TRANSIT -> CUSTOMS -> DELIVERED 2026-11-09
//   hand-carried batch: DRAFT -> SHIPPED (carrier "Hand-carried", no tracking, unknown departure) -> ... -> DELIVERED 2026-11-07
//   then inspect -> AVAILABLE, and a whole-screen review of the shipment and Physical Inventory screens in browsers at
//   UTC+14 and UTC-12: the departure reads "Not recorded", the arrival date never shifts, and "Receipt recorded" is the
//   real recording day. The database is checked after every stage; nothing is backdated and no unit is duplicated.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

const TAG = process.env.E2E_TAG || 'E2E';

describe('B1 historical arrival with an unknown departure date', () => {
  let browser; let token; let pool;
  const S = { run: Date.now() };
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const withPage = async (opts, fn) => { const c = await newPage(browser, opts); try { return await fn(c); } finally { await c.context.close(); } };
  const ship = async (id) => (await q('SELECT status, carrier, tracking_number, shipped_date::text s, delivered_date::text d, notes FROM shipments WHERE id = $1', [id]))[0];
  const units = (id) => q('SELECT id, status, received_date, inspected_date, created_at FROM physical_inventory WHERE shipment_id = $1 ORDER BY id', [id]);

  before(async () => {
    S.t0 = (await q("SELECT LOCALTIMESTAMP - interval '1 second' t"))[0].t;
    S.today = (await q('SELECT CURRENT_DATE::text d'))[0].d;
    const mk = async (title, extra) => {
      const r = await api('POST', '/api/artworks', { title: `${TAG} B1 ${title} ${S.run}`, category: 'dot-mandala', description: 'Synthetic B1 fixture', status: 'IN_STOCK', ...extra }, token);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return r.body;
    };
    S.sized = await mk('Sized', { price: '3000', sizes: [{ size: 'Small', price: '1500' }, { size: 'Large', price: '3000' }] });
    S.single = await mk('Single', { price: '2000', sizes: [] });
    S.small = (await q("SELECT id FROM artwork_sizes WHERE artwork_id = $1 AND size_label = 'Small'", [S.sized.id]))[0].id;
    const mkShip = async (suffix, items) => {
      const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-B1-${suffix}-${S.run}` }, token);
      assert.equal(r.status, 201, JSON.stringify(r.body));
      for (const it of items) assert.equal((await api('POST', `/api/admin/shipments/${r.body.id}/items`, it, token)).status, 201);
      return r.body.id;
    };
    S.courier = await mkShip('COURIER', [{ artwork_id: S.sized.id, artwork_size_id: S.small, quantity: 2 }, { artwork_id: S.single.id, quantity: 1 }]);
    S.hand = await mkShip('HAND', [{ artwork_id: S.single.id, quantity: 1 }]);
  });

  // label -> value of the shipment summary (labels are upper-cased by CSS, so textContent, not innerText)
  const metaOf = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.asd-meta-item')]
    .map((el) => [el.querySelector('.asd-meta-label').textContent.trim(), el.querySelector('.asd-meta-value').textContent.trim()])));
  const drive = async (page, id, status, fill) => {
    await goto(page, `/ckk-secure-admin/shipments/${id}`);
    await page.selectOption('.asd-status-form select', status);
    if (fill) await fill();
    await page.click('button:has-text("Save Status")');
    await page.waitForTimeout(1000);
  };

  it('1. the Shipped step offers "Departure date unknown"; ticking it hides the date and keeps the departure blank', async () => {
    await withPage({ admin: true }, async ({ page, consoleErrors }) => {
      await goto(page, `/ckk-secure-admin/shipments/${S.courier}`);
      await page.selectOption('.asd-status-form select', 'SHIPPED');
      const box = page.locator('input[aria-label="Departure date unknown"]');
      assert.equal(await box.isVisible(), true, 'the option is offered on the move into Shipped');
      assert.equal(await page.locator('input[aria-label="Shipped date (defaults to today)"]').isVisible(), true);
      await page.fill('input[aria-label="Shipped date (defaults to today)"]', '2026-11-01');
      await box.check();
      assert.equal(await page.locator('input[aria-label="Shipped date (defaults to today)"]').count(), 0, 'date input hidden when unknown');
      await page.fill('input[placeholder="Carrier (required)"]', 'DHL');
      await shot(page, 'B1-historical-arrival', '01-shipped-departure-unknown-form');
      await page.click('button:has-text("Save Status")');
      await page.waitForTimeout(1000);
      assert.match(await page.innerText('.asd-success'), /Status updated to Shipped/);
      assert.equal((await metaOf(page))['Shipped Date'], 'Not recorded');
      assert.equal(consoleErrors.length, 0, consoleErrors.join('\n'));
    });
    const sh = await ship(S.courier);
    assert.deepEqual([sh.status, sh.carrier, sh.tracking_number, sh.s, sh.d], ['SHIPPED', 'DHL', null, null, null]);
    assert.match(sh.notes, /Marked Shipped by admin at \S+Z: departure date unknown \(not recorded\)/);
    assert.ok((await units(S.courier)).every((u) => u.status === 'IN_TRANSIT'));
  });

  it('2. courier: In Transit, Customs, then Delivered with the historical date 2026-11-09', async () => {
    await withPage({ admin: true }, async ({ page }) => {
      await drive(page, S.courier, 'IN_TRANSIT');
      await drive(page, S.courier, 'CUSTOMS');
      await drive(page, S.courier, 'DELIVERED', async () => { await page.fill('input[aria-label="Delivered date (defaults to today)"]', '2026-11-09'); });
      assert.match(await page.innerText('.asd-success'), /Status updated to Delivered/);
    });
    const sh = await ship(S.courier);
    assert.deepEqual([sh.status, sh.s, sh.d], ['DELIVERED', null, '2026-11-09']);
    const u = await units(S.courier);
    assert.equal(u.length, 3, 'no duplicate units');
    assert.ok(u.every((x) => x.status === 'RECEIVED' && x.received_date >= S.t0), 'receipt recorded at the real time, not backdated');
  });

  it('3. hand-carried: carrier "Hand-carried", no tracking number, departure unknown, arrival 2026-11-07', async () => {
    await withPage({ admin: true }, async ({ page }) => {
      await drive(page, S.hand, 'SHIPPED', async () => {
        await page.fill('input[placeholder="Carrier (required)"]', 'Hand-carried');
        await page.check('input[aria-label="Departure date unknown"]');
      });
      await drive(page, S.hand, 'IN_TRANSIT');
      await drive(page, S.hand, 'CUSTOMS');
      await drive(page, S.hand, 'DELIVERED', async () => { await page.fill('input[aria-label="Delivered date (defaults to today)"]', '2026-11-07'); });
    });
    const sh = await ship(S.hand);
    assert.deepEqual([sh.status, sh.carrier, sh.tracking_number, sh.s, sh.d], ['DELIVERED', 'Hand-carried', null, null, '2026-11-07']);
    assert.equal((await units(S.hand)).length, 1);
  });

  it('4. inspect -> Available through the shipment screen; movement history is complete and in real time', async () => {
    await withPage({ admin: true }, async ({ page }) => {
      for (const id of [S.courier, S.hand]) {
        await goto(page, `/ckk-secure-admin/shipments/${id}`);
        for (const u of await units(id)) {
          const row = page.locator('.asd-pi-table tbody tr', { has: page.locator(`td:text-is("#${u.id}")`) });
          await row.locator('button:has-text("Mark Inspected")').click(); await page.waitForTimeout(800);
          await row.locator('button:has-text("Mark Available")').click(); await page.waitForTimeout(800);
        }
      }
    });
    const all = [...await units(S.courier), ...await units(S.hand)];
    assert.ok(all.every((u) => u.status === 'AVAILABLE' && u.inspected_date >= u.received_date));
    const mv = await q(`SELECT physical_inventory_id p, movement_type t, notes, created_at FROM inventory_movements
                         WHERE physical_inventory_id = ANY($1) ORDER BY id`, [all.map((u) => u.id)]);
    for (const u of all) {
      assert.deepEqual(mv.filter((m) => m.p === u.id).map((m) => m.t), ['CREATED', 'SHIPPED', 'RECEIVED', 'INSPECTED', 'ADJUSTED']);
    }
    assert.ok(mv.every((m) => m.created_at >= S.t0), 'no movement is backdated');
    assert.ok(mv.filter((m) => m.t === 'SHIPPED').every((m) => m.notes === 'Shipment marked SHIPPED (departure date unknown, not recorded)'));
    assert.deepEqual([...new Set(mv.filter((m) => m.t === 'RECEIVED').map((m) => m.notes))].sort(),
      ['Shipment marked DELIVERED (arrival date 2026-11-07)', 'Shipment marked DELIVERED (arrival date 2026-11-09)']);
  });

  for (const tz of ['Pacific/Kiritimati', 'Etc/GMT+12']) {
    it(`5. whole-screen review at ${tz}: departure "Not recorded", arrival dates unshifted, receipt recorded today`, async () => {
      await withPage({ admin: true, timezoneId: tz }, async ({ page, consoleErrors }) => {
        // The same words at every device time zone: a calendar day is that day, a moment is its New York day.
        const businessDay = (value) => new Date(value).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'America/New_York' });
        const nov9 = 'Nov 9, 2026'; const nov7 = 'Nov 7, 2026';

        await goto(page, `/ckk-secure-admin/shipments/${S.courier}`);
        const meta = await metaOf(page);
        assert.equal(meta['Shipped Date'], 'Not recorded');
        assert.equal(meta['Delivered Date'], nov9);
        assert.equal(meta.Carrier, 'DHL');
        assert.equal(meta.Tracking, '—');
        const head = (await page.locator('.asd-pi-table thead th').allInnerTexts()).map((t) => t.trim());
        assert.ok(head.includes('Receipt recorded') && !head.includes('Received'), head.join('|'));
        if (tz === 'Pacific/Kiritimati') await shot(page, 'B1-historical-arrival', '02-courier-shipment-detail');

        await goto(page, '/ckk-secure-admin/physical-inventory');
        const heads = (await page.locator('.pi-table thead th').allInnerTexts()).map((t) => t.trim());
        const iArr = heads.indexOf('Arrived'); const iRec = heads.indexOf('Receipt recorded');
        assert.ok(iArr > -1 && iRec === iArr + 1, heads.join('|'));
        const expectArrival = { [S.courier]: nov9, [S.hand]: nov7 };
        for (const id of [S.courier, S.hand]) {
          for (const u of await units(id)) {
            const cells = (await page.locator('.pi-table tbody tr', { has: page.locator(`td:text-is("#${u.id}")`) }).locator('td').allInnerTexts()).map((t) => t.trim());
            assert.equal(cells[iArr], expectArrival[id], `unit #${u.id} arrival`);
            const recorded = businessDay(u.received_date);
            assert.equal(cells[iRec], recorded, `unit #${u.id} receipt recorded`);
            assert.notEqual(cells[iRec], expectArrival[id], 'the recording day is not the historical arrival day');
          }
        }
        if (tz === 'Pacific/Kiritimati') await shot(page, 'B1-historical-arrival', '03-physical-inventory-arrived-vs-recorded');
        assert.equal(consoleErrors.length, 0, consoleErrors.join('\n'));
      });
    });
  }

  it('6. a normal shipment still records today when no date is given, and refuses a delivery before a known departure', async () => {
    const r = await api('POST', '/api/admin/shipments', { reference_number: `${TAG}-B1-NORMAL-${S.run}` }, token);
    S.normal = r.body.id;
    assert.equal((await api('POST', `/api/admin/shipments/${S.normal}/items`, { artwork_id: S.single.id, quantity: 1 }, token)).status, 201);
    await withPage({ admin: true }, async ({ page }) => {
      await drive(page, S.normal, 'SHIPPED', async () => { await page.fill('input[placeholder="Carrier (required)"]', 'DHL'); });
      await drive(page, S.normal, 'IN_TRANSIT');
      await drive(page, S.normal, 'CUSTOMS');
      await drive(page, S.normal, 'DELIVERED', async () => { await page.fill('input[aria-label="Delivered date (defaults to today)"]', '2026-11-09'); });
      assert.match(await page.innerText('.asd-error'), /cannot be earlier than the shipped date/);
    });
    const sh = await ship(S.normal);
    assert.deepEqual([sh.status, sh.s, sh.d], ['CUSTOMS', S.today, null]);
  });
});
