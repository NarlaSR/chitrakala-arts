'use strict';
// Groups A, D, E, G (browser part) — admin screens driven through the real UI against the DISPOSABLE automated environment.
// Whole-screen rule: each screen is checked for its numbers, rows, wording and consistency with the API, not only for "loads".
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

describe('Admin screens (browser)', () => {
  let browser; let token; let pool;
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });
  const withPage = async (opts, fn) => { const c = await newPage(browser, opts); try { return await fn(c); } finally { await c.context.close(); } };
  const q = async (sql, p = []) => (await pool.query(sql, p)).rows;
  const isLogin = (url) => /\/ckk-secure-admin\/?$/.test(url);

  // ── Artwork form and list (ARCH-POS-14) ─────────────────────────────────────────────────────────────────────────
  it('A0 a refused artwork save says why, goes to the field, and the list never shows a blank price as zero', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM artworks'))[0].n;
    for (const width of [1280, 390]) {
      await withPage({ width, admin: true }, async ({ page }) => {
        await goto(page, '/ckk-secure-admin/dashboard');
        await page.getByRole('button', { name: '+ Add New Artwork' }).click();
        await page.fill('#title', 'Synthetic refused artwork');
        await page.fill('#description', 'test');
        await page.fill('#materials', 'Paint');
        await page.fill('.size-price-row input[type=text]', '12 inch');
        await page.fill('.size-price-row input[type=number]', '1000');
        // A new artwork needs a picture: without one the browser itself stops the save, before the form's own checks.
        await page.setInputFiles('#image', { name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
        await page.getByRole('button', { name: 'Create Artwork' }).click();
        await page.getByRole('alert').filter({ hasText: 'The artwork was not saved. Correct the fields marked above.' }).waitFor();
        assert.equal(await page.evaluate(() => document.activeElement.id), 'description');
        assert.match(await page.innerText('form.artwork-form'), /Description must be at least 15 characters\./);
        await shot(page, 'A-artwork-form', `refused-save-${width}`);
        const cells = await page.locator('.artworks-table tbody tr').evaluateAll((rows) => rows.flatMap((tr) => [tr.cells[3].textContent, tr.cells[4].textContent]));
        assert.ok(cells.length > 0, 'the artwork list has rows');
        assert.deepEqual(cells.filter((t) => /^[₹$]0(\.00)?$|—$/.test(t.trim())), []);
      });
    }
    assert.equal((await q('SELECT count(*)::int AS n FROM artworks'))[0].n, before, 'nothing was created');
  });

  // ── Group G ────────────────────────────────────────────────────────────────────────────────────────────────────
  it('G1 logged out: every admin URL shows the login page and no admin data', async () => {
    await withPage({ width: 1280 }, async ({ page }) => {
      for (const r of ['dashboard', 'shipments/1', 'shipments/create', 'physical-inventory', 'shipments', 'inventory-movements', 'order-requests', 'review-queue', 'settings', 'about', 'contact']) {
        await goto(page, `/ckk-secure-admin/${r}`);
        assert.ok(isLogin(page.url()), `${r} -> ${page.url()}`);
        assert.ok(!/synthetic fixture|G3R-/i.test(await page.innerText('body')), `${r} leaked data`);
      }
      await shot(page, 'G-security', 'logged-out-redirect-login');
    });
  });

  it('G2 wrong password: an error message, no navigation and no token stored', async () => {
    await withPage({ width: 1280 }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin');
      await page.fill('input[type=text], input[name=username]', 'admin');
      await page.fill('input[type=password]', 'definitely-not-the-password');
      await page.click('button[type=submit]');
      await page.waitForTimeout(800);
      assert.ok(isLogin(page.url()));
      assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
      assert.match(await page.innerText('body'), /invalid|incorrect|failed|wrong/i, 'an error is shown');
      await shot(page, 'G-security', 'wrong-password');
    });
  });

  it('G3 a garbage / expired token: no admin data is shown, the token is discarded, the user is returned to login', async () => {
    await withPage({ width: 1280 }, async ({ page }) => {
      await page.addInitScript(() => { localStorage.setItem('authToken', 'garbage'); localStorage.setItem('user', JSON.stringify({ username: 'admin', role: 'admin' })); });
      await goto(page, '/ckk-secure-admin/dashboard');
      await page.waitForTimeout(1500);
      const text = await page.innerText('body');
      const state = { url: page.url(), token: await page.evaluate(() => localStorage.getItem('authToken')), leaked: /synthetic fixture/i.test(text) };
      await shot(page, 'G-security', 'garbage-token');
      assert.equal(state.leaked, false, 'no admin data with an invalid token');
      assert.equal(state.token, null, 'the invalid token is discarded');
      assert.ok(isLogin(state.url), `expected the login page, got ${state.url}`);
    });
  });

  it('G4 logout removes the token and the admin pages are locked again', async () => {
    await withPage({ width: 1280, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/dashboard');
      assert.ok(await page.isVisible('text=Inventory Availability'));
      await page.click('.btn-logout');
      await page.waitForTimeout(500);
      assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
      // navigate inside the app (a reload would re-inject the test token): the locked page must send us back to login
      await page.evaluate(() => { window.history.pushState({}, '', '/ckk-secure-admin/physical-inventory'); window.dispatchEvent(new PopStateEvent('popstate')); });
      await page.waitForTimeout(600);
      assert.ok(isLogin(page.url()), page.url());
    });
  });

  it('G5 a page refresh keeps the session; a token that stops working mid-session returns to login with a clear notice', async () => {
    const ctx = await newPage(browser, { width: 1280 });
    try {
      const { page } = ctx;
      // sign in through the real form once (counts as one login attempt)
      await goto(page, '/ckk-secure-admin');
      const creds = require('node:fs').readFileSync(require('node:path').join(require('node:os').homedir(), '.chitrakala-gate3a-e2e', 'state.json'), 'utf8');
      await page.fill('input[type=text], input[name=username]', 'admin');
      await page.fill('input[type=password]', JSON.parse(creds).adminPassword);
      await page.click('button[type=submit]');
      await page.waitForURL(/dashboard/, { timeout: 15000 });
      await page.reload({ waitUntil: 'networkidle' });
      assert.match(page.url(), /dashboard/, 'a refresh keeps the administrator signed in');
      assert.ok(await page.isVisible('text=Inventory Availability'));
      // the token stops being valid while the page is open: the next admin call must end the session politely
      await page.evaluate(() => localStorage.setItem('authToken', 'expired-or-revoked'));
      await page.evaluate(() => { window.history.pushState({}, '', '/ckk-secure-admin/physical-inventory'); window.dispatchEvent(new PopStateEvent('popstate')); });
      await page.waitForURL((u) => isLogin(u.pathname), { timeout: 15000 });
      assert.match(await page.innerText('body'), /session has expired|no longer valid|sign in again/i);
      assert.equal(await page.evaluate(() => localStorage.getItem('authToken')), null);
      await shot(page, 'G-security', 'session-expired-notice');
    } finally { await ctx.context.close(); }
  });

  it('B1 Review Queue: the default view is NEEDS_REVIEW only, counts equal the data, the filters switch the list, hidden artworks stay off the public site', async () => {
    const all = (await api('GET', '/api/admin/artworks', undefined, token)).body;
    const count = (s) => all.filter((a) => a.status === s).length;
    assert.equal(count('NEEDS_REVIEW'), 2, 'fixture: G3R-08 and G3R-09');
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/review-queue');
      await shot(page, 'B-publication', 'review-queue');
      const rows = await page.$$eval('.rq-table tbody tr', (r) => r.map((x) => x.innerText.replace(/\s+/g, ' ')));
      assert.equal(rows.length, 2);
      assert.ok(rows.some((t) => t.includes('Review Piece Without SKU')) && rows.some((t) => t.includes('Review Piece With Sizes')));
      assert.ok(rows.every((t) => /NEEDS REVIEW/.test(t) && /\bNo\b/.test(t)), 'review-pending artworks are not shown on the website');
      const cards = await page.$$eval('.rq-count-card', (c) => c.map((x) => x.innerText.replace(/\s+/g, ' ').trim()));
      const num = (label) => Number(cards.find((t) => t.toLowerCase().includes(label.toLowerCase())).split(' ')[0]);
      assert.equal(num('All'), all.length);
      assert.equal(num('Needs review'), count('NEEDS_REVIEW'));
      assert.equal(num('Made to order'), count('MADE_TO_ORDER'));
      await page.locator('.rq-tab', { hasText: /^In Stock/i }).first().click();
      assert.equal(await page.locator('.rq-table tbody tr').count(), count('IN_STOCK'));
    });
    const pub = (await api('GET', '/api/artworks')).body;
    assert.ok(!pub.some((a) => /G3R-0[6-9]|G3R-12|G3R-2[34]/.test(a.id)), 'review-pending and hidden fixtures never reach the public API');
  });

  it('A2 artwork editor: removing a size that inventory/orders reference, or adding a duplicate size, is refused with a clear message and changes nothing', async () => {
    const sizes = () => q("SELECT id, size_label, price::float8 AS inr FROM artwork_sizes WHERE artwork_id = 'G3R-01' ORDER BY id");
    const before = await sizes();
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      const messages = [];
      page.on('dialog', async (d) => { messages.push(d.message()); await d.accept(); });
      await goto(page, '/ckk-secure-admin/dashboard');
      const row = page.locator('tr', { hasText: 'Lotus Mandala' }).first();
      await row.locator('.btn-edit').click();
      await page.waitForSelector('text=Edit Artwork');
      // remove the Small row (referenced by inventory and by orders)
      const small = page.locator('.size-price-row', { has: page.locator('input[value="Small"]') });
      await small.locator('.btn-remove-size').click();
      await page.click('button:has-text("Update Artwork")'); await page.waitForTimeout(1500);
      assert.ok(messages.some((m) => /referenced|in use|Cannot remove/i.test(m)), 'refusal shown: ' + messages.join(' | '));
      assert.deepEqual(await sizes(), before, 'nothing was removed');
      await shot(page, 'A-artwork-admin', 'remove-referenced-size-refused');
      // duplicate label
      messages.length = 0;
      await row.locator('.btn-edit').click();
      await page.waitForSelector('text=Edit Artwork');
      await page.click('button:has-text("+ Add Size/Price")');
      const last = page.locator('.size-price-row').last();
      await last.locator('input[type=text]').fill('Small');
      await last.locator('input[type=number]').fill('5000');
      await page.click('button:has-text("Update Artwork")'); await page.waitForTimeout(1500);
      assert.ok(messages.some((m) => /duplicate/i.test(m)), 'duplicate refused: ' + messages.join(' | '));
      assert.deepEqual(await sizes(), before, 'no duplicate was stored');
    });
  });

  it('A3 publishing an artwork whose units are still in transit / received / pending shows the warning and keeps it hidden; an inspected unit publishes', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      const messages = [];
      page.on('dialog', async (d) => { messages.push(d.message()); await d.accept(); });
      const publish = async (title) => {
        await goto(page, '/ckk-secure-admin/dashboard');
        await page.locator('tr', { hasText: title }).first().locator('.btn-edit').click();
        await page.waitForSelector('text=Edit Artwork');
        await page.check('input[name=show_on_website]');
        await page.click('button:has-text("Update Artwork")'); await page.waitForTimeout(1500);
      };
      const visible = async (id) => (await q('SELECT show_on_website FROM artworks WHERE id = $1', [id]))[0].show_on_website;
      await publish('Hidden Piece With Units In Transit');
      assert.ok(messages.some((m) => /currently in transit/i.test(m)), messages.join(' | '));
      assert.equal(await visible('G3R-23'), false);
      await shot(page, 'B-publication', 'publish-warning-in-transit');
      messages.length = 0;
      await publish('Hidden Sized Piece, Small Received');
      assert.ok(messages.some((m) => /not yet been inspected/i.test(m)), messages.join(' | '));
      assert.equal(await visible('G3R-07'), false);
      messages.length = 0;
      await publish('Hidden Piece With Inspected Unit');
      assert.deepEqual(messages, [], 'no warning for an inspected unit');
      assert.equal(await visible('G3R-24'), true);
      await q("UPDATE artworks SET show_on_website = false WHERE id = 'G3R-24'");
    });
  });

  // ── Group E ────────────────────────────────────────────────────────────────────────────────────────────────────
  it('E1 Physical Inventory: chips add up, the Available summary and per-row tags agree with the data, the panel agrees with the alerts API and the public site', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/physical-inventory');
      await shot(page, 'E-inventory', 'physical-inventory');
      const units = (await api('GET', '/api/admin/physical-inventory', undefined, token)).body;
      const chipTexts = await page.$$eval('.pi-filter-btn', (bs) => bs.map((b) => b.innerText.replace(/\s+/g, ' ').trim()));
      const chips = Object.fromEntries(chipTexts.map((t) => { const m = /^(.*) (\d+)$/.exec(t); return [m[1], Number(m[2])]; }));
      assert.equal(chips.All, units.length);
      const labels = { Pending: 'PENDING_SHIPMENT', 'In Transit': 'IN_TRANSIT', Received: 'RECEIVED', 'Needs Inspection': 'INSPECTION_REQUIRED', Inspected: 'INSPECTED', Available: 'AVAILABLE', Reserved: 'RESERVED', Sold: 'SOLD', Damaged: 'DAMAGED', Archived: 'ARCHIVED' };
      let sum = 0;
      for (const [label, status] of Object.entries(labels)) { assert.equal(chips[label], units.filter((u) => u.status === status).length, label); sum += chips[label]; }
      assert.equal(sum, chips.All, 'the status chips add up to the total');
      const text = (await page.innerText('[data-testid=pi-available-summary]')).replace(/\s+/g, ' ');
      const avail = units.filter((u) => u.status === 'AVAILABLE');
      const offerable = avail.filter((u) => u.artwork_show_on_website !== false && u.artwork_status !== 'MADE_TO_ORDER'
        && ((u.artwork_has_sizes && u.artwork_size_id) || (!u.artwork_has_sizes && !u.artwork_size_id)));
      assert.match(text, new RegExp(`^${avail.length} units? with status Available: ${offerable.length} can be offered`));
      const tags = await page.$$eval('.pi-offer-tag', (t) => t.map((e) => e.textContent));
      assert.equal(tags.filter((t) => t === 'Offerable').length, offerable.length);
      assert.equal(tags.length, avail.length, 'every Available row carries exactly one offerability tag');
      const alerts = (await api('GET', '/api/admin/inventory-alerts', undefined, token)).body;
      const panel = await page.innerText('#inventory-alerts');
      for (const a of [...alerts.depleted, ...alerts.untracked]) assert.ok(panel.includes(a.title), `${a.title} appears in the panel`);
      if (alerts.depleted.some((x) => x.public_state === 'SOME_SIZES')) assert.match(panel, /Partly available/);
      for (const a of alerts.depleted.filter((x) => x.has_sizes)) {
        const pub = (await api('GET', `/api/artworks/${a.artwork_id}`)).body;
        for (const s of a.sizes) {
          const pubSize = pub.sizes.find((p) => p.id === s.size_id);
          assert.equal(pubSize.availability === 'IN_STOCK', s.tier === 'OK', `${a.artwork_id} ${s.size_label}: admin panel vs public site`);
        }
      }
    });
  });

  it('E2 Inventory Movements: 230 events paginate 100 / 100 / 30 with unique newest-first rows and the button disappears at the end', async () => {
    await q(`DELETE FROM inventory_movements WHERE notes LIKE 'E2E-HV%'`);
    await q(`INSERT INTO inventory_movements (artwork_id, movement_type, quantity_change, reference_type, reference_id, notes, created_by, created_at)
             SELECT 'G3R-04', 'ADJUSTED', 0, 'adjustment', n::text, 'E2E-HV230 #' || n, 'e2e', now() - (n || ' minutes')::interval FROM generate_series(1, 230) n`);
    await q(`INSERT INTO inventory_movements (artwork_id, movement_type, quantity_change, reference_type, reference_id, notes, created_by, created_at)
             SELECT 'G3R-13', 'ADJUSTED', 0, 'adjustment', n::text, 'E2E-HV200 #' || n, 'e2e', now() - (n || ' minutes')::interval FROM generate_series(1, 200) n`);
    try {
      await withPage({ width: 1440, admin: true }, async ({ page }) => {
        const count = () => page.locator('.aim-table tbody tr').count();
        await goto(page, '/ckk-secure-admin/inventory-movements?artwork_id=G3R-04&movement_type=ADJUSTED');
        assert.equal(await count(), 100);
        assert.ok(await page.isVisible('text=Load next page'));
        await page.click('button:has-text("Load next page")'); await page.waitForTimeout(700);
        assert.equal(await count(), 200);
        await page.click('button:has-text("Load next page")'); await page.waitForTimeout(700);
        assert.equal(await count(), 230);
        assert.equal(await page.locator('text=Load next page').count(), 0, 'no button after the last page');
        assert.equal(await page.locator('button:has-text("Load more")').count(), 0);
        const notes = await page.$$eval('.aim-table tbody tr .aim-td-notes', (n) => n.map((e) => e.textContent.trim()));
        assert.equal(new Set(notes).size, 230, 'no duplicated or missing row');
        assert.deepEqual(notes.map((n) => Number(n.split('#')[1])), Array.from({ length: 230 }, (_, i) => i + 1), 'newest first, no gap');
        await shot(page, 'E-inventory', 'movements-230-final-page');
        await goto(page, '/ckk-secure-admin/inventory-movements?artwork_id=G3R-13&movement_type=ADJUSTED');
        assert.equal(await count(), 100);
        await page.click('button:has-text("Load next page")'); await page.waitForTimeout(700);
        assert.equal(await count(), 200);
        assert.equal(await page.locator('text=Load next page').count(), 0, 'exactly 200 rows: the button is gone after the second page');
      });
    } finally { await q(`DELETE FROM inventory_movements WHERE notes LIKE 'E2E-HV%'`); }
  });

  it('E3 Inventory Movements filters: unit, future range, inverted range, clear', async () => {
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      const total = (await api('GET', '/api/admin/inventory-movements?limit=500', undefined, token)).body.length;
      assert.ok(total > 0 && total < 100, 'fixture history is smaller than one page');
      await goto(page, '/ckk-secure-admin/inventory-movements');
      assert.equal(await page.locator('.aim-table tbody tr').count(), total);
      await page.fill('#aim-pi', '1'); await page.click('button:has-text("Apply filters")'); await page.waitForTimeout(700);
      const expectedUnit1 = (await api('GET', '/api/admin/inventory-movements?physical_inventory_id=1&limit=500', undefined, token)).body.length;
      assert.equal(await page.locator('.aim-table tbody tr, .aim-empty').count(), Math.max(expectedUnit1, 1));
      await page.click('button:has-text("Clear")'); await page.waitForTimeout(700);
      assert.equal(await page.locator('.aim-table tbody tr').count(), total, 'clear restores the full list');
      await page.fill('#aim-from', '2099-01-01'); await page.click('button:has-text("Apply filters")'); await page.waitForTimeout(700);
      assert.ok(await page.isVisible('.aim-empty'), 'a future range shows an empty state');
      await page.click('button:has-text("Clear")'); await page.waitForTimeout(500);
      await page.fill('#aim-from', '2026-12-31'); await page.fill('#aim-to', '2026-01-01'); await page.click('button:has-text("Apply filters")'); await page.waitForTimeout(700);
      const body = await page.innerText('body');
      assert.ok(/No movements match|date|range|invalid/i.test(body), 'an inverted range gives a message or an empty list, never a crash');
      await shot(page, 'E-inventory', 'movements-invalid-range');
    });
  });

  // ── Group D (screens) ──────────────────────────────────────────────────────────────────────────────────────────
  it('D1 shipments: CLOSED / CANCELLED wording, READY_TO_SHIP note, dates, "Not recorded" only for legacy rows', async () => {
    const ships = (await api('GET', '/api/admin/shipments', undefined, token)).body;
    const byRef = (r) => ships.find((s) => s.reference_number === r);
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, '/ckk-secure-admin/shipments');
      await shot(page, 'D-shipments', 'shipments-list');
      assert.ok((await page.locator('table tbody tr').count()) >= 5);
      const closed = byRef('G3R-SHIP-CLOSED');
      await goto(page, `/ckk-secure-admin/shipments/${closed.id}`);
      await shot(page, 'D-shipments', 'shipment-closed');
      const msg = (await page.innerText('[data-testid=shipment-read-only]')).replace(/\s+/g, ' ');
      assert.match(msg, /Shipment details and manifest can no longer be modified\. Physical inventory can still be inspected and managed\./);
      assert.ok(!/is read-only\. No further changes/.test(msg));
      const meta = (await page.innerText('.asd-meta-grid')).replace(/\s+/g, ' ');
      assert.ok(!/Shipped Date (—|Not recorded)/i.test(meta) && !/Delivered Date (—|Not recorded)/i.test(meta), 'a delivered and closed shipment shows its dates: ' + meta);
      assert.equal(await page.locator('.asd-add-item').count(), 0, 'no add-item form on a closed shipment');
      await goto(page, `/ckk-secure-admin/shipments/${byRef('G3R-SHIP-CANCELLED').id}`);
      assert.match(await page.innerText('[data-testid=shipment-read-only]'), /can no longer be modified/);
      await goto(page, `/ckk-secure-admin/shipments/${byRef('G3R-SHIP-READY').id}`);
      await shot(page, 'D-shipments', 'shipment-ready-to-ship');
      assert.match(await page.innerText('[data-testid=ready-to-ship-note]'), /Items can still be added, but items cannot be removed/);
      assert.ok(await page.isVisible('.asd-add-item'), 'READY_TO_SHIP accepts additions (documented rule)');
    });
    const [legacy] = await q(`INSERT INTO shipments (reference_number, status) VALUES ('E2E-LEGACY-NODATES', 'CLOSED') RETURNING id`);
    try {
      await withPage({ width: 1440, admin: true }, async ({ page }) => {
        await goto(page, `/ckk-secure-admin/shipments/${legacy.id}`);
        const meta = (await page.innerText('.asd-meta-grid')).replace(/\s+/g, ' ');
        assert.match(meta, /Shipped Date Not recorded/i); assert.match(meta, /Delivered Date Not recorded/i);
        await shot(page, 'D-shipments', 'shipment-legacy-dates-not-recorded');
      });
    } finally { await q('DELETE FROM shipments WHERE id = $1', [legacy.id]); }
  });

  it('D2 marking a shipment Shipped in the UI records today and shows it', async () => {
    const sh = (await api('POST', '/api/admin/shipments', { reference_number: `E2E-UI-${Date.now()}`, source_location: 'India', destination_location: 'USA' }, token)).body;
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      await goto(page, `/ckk-secure-admin/shipments/${sh.id}`);
      await page.selectOption('.asd-status-form select', 'SHIPPED');
      await page.fill('input[placeholder="Carrier (required)"]', 'E2E Carrier');
      await page.click('button:has-text("Save Status")'); await page.waitForTimeout(900);
      const today = (await q('SELECT CURRENT_DATE::text d'))[0].d;
      assert.equal((await api('GET', `/api/admin/shipments/${sh.id}`, undefined, token)).body.shipped_date, today);
      assert.ok(!/Shipped Date (—|Not recorded)/.test((await page.innerText('.asd-meta-grid')).replace(/\s+/g, ' ')));
      await shot(page, 'D-shipments', 'shipment-shipped-date-recorded');
    });
  });

  // ── Group A ────────────────────────────────────────────────────────────────────────────────────────────────────
  it('A1 artwork editor: a no-change save leaves every price, size, field and inventory link untouched; changing a size price shows a preview and saves nothing until confirmed', async () => {
    const snap = async () => ({
      art: (await q(`SELECT title, category, status, show_on_website, sku, price_inr::float8 AS inr, price_usd::float8 AS usd, fx_rate_used::float8 AS fx, multiplier_used::float8 AS m,
                            description, dimensions, materials, md5(image_data) AS image_md5 FROM artworks WHERE id = 'G3R-01'`))[0],
      sizes: await q(`SELECT id, size_label, price::float8 AS inr, price_usd::float8 AS usd FROM artwork_sizes WHERE artwork_id = 'G3R-01' ORDER BY id`),
      units: await q(`SELECT id, artwork_size_id, status FROM physical_inventory WHERE artwork_id = 'G3R-01' ORDER BY id`),
    });
    const before = await snap();
    await withPage({ width: 1440, admin: true }, async ({ page }) => {
      page.on('dialog', (d) => d.accept());
      await goto(page, '/ckk-secure-admin/dashboard');
      const row = page.locator('tr', { hasText: 'Lotus Mandala' }).first();
      await row.locator('.btn-edit').click();
      await page.waitForSelector('text=Edit Artwork');
      await shot(page, 'A-artwork-admin', 'editor-G3R-01');
      const previews = await page.$$eval('[data-testid=size-usd-preview]', (p) => p.map((e) => e.innerText.replace(/\s+/g, ' ')));
      assert.equal(previews.length, before.sizes.length);
      assert.ok(previews.every((t) => /unchanged/.test(t)), previews.join(' | '));
      await page.click('button:has-text("Update Artwork")'); await page.waitForTimeout(1800);
      assert.deepEqual(await snap(), before, 'a no-change save changes nothing');

      await row.locator('.btn-edit').click();
      await page.waitForSelector('text=Edit Artwork');
      const sizePreview = page.locator('[data-testid=size-usd-preview]').nth(1);
      await sizePreview.locator('xpath=..').locator('input[type=number]').fill('2600');
      await page.waitForTimeout(300);
      const changed = (await sizePreview.innerText()).replace(/\s+/g, ' ');
      assert.match(changed, /new, tiered/); assert.match(changed, /was \$/);
      await shot(page, 'A-artwork-admin', 'editor-G3R-01-price-preview');
    });
    assert.deepEqual(await snap(), before, 'previewing saved nothing');
  });
});
