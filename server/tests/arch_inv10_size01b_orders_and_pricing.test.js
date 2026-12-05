'use strict';
// INV-SIZE-01 part B (ARCH-INV-10 Checkpoint 2.5 hardening) — unsized-artwork saves, public order size
// validation, and targeted USD price recalculation.
// Uses Node 22 built-in test runner (node:test + node:assert).
// Run with: node --test server/tests/arch_inv10_size01b_orders_and_pricing.test.js
//
// Covers the data layer (dbQueries.js), the pure size resolver (orderRequestItems.js) and static checks
// that the routes/forms are wired to them. It does NOT start a server (live behaviour is checked
// separately by manual HTTP/UI validation), and it NEVER runs the real bulk-recalculation route:
// recalculateUsdPrices is only ever called with an explicit list of fixture artwork ids.
//
// ── Isolation ────────────────────────────────────────────────────────────────
// Runs against the LOCAL dev database (DATABASE_URL from server/.env), which also holds pre-existing
// development records, so:
//   1. a guard refuses to run unless the DB host is a loopback address;
//   2. every row written is synthetic and identifiable (ids prefixed TEST-ARCH-INV10-SB-<run>, orders use
//      sz01b-test@test.invalid) and cleanup deletes strictly by that prefix;
//   3. before() fingerprints every non-fixture row of the relevant tables (artworks include price_usd,
//      fx_rate_used, multiplier_used and image); after() — once cleanup ran — recomputes it and FAILS THE
//      SUITE if anything pre-existing changed or any fixture remains.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
(function assertLocalDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set — refusing to run.');
  const { hostname } = new URL(process.env.DATABASE_URL);
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`Refusing to run: DB host "${hostname}" is not loopback. Local dev database only.`);
  }
})();

const db = require('../dbQueries');
const { resolveOrderItemSize } = require('../orderRequestItems');
const { calculateUsdPrice } = require('../priceUtils');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const query = async (sql, params = []) => (await pool.query(sql, params)).rows;

const RUN = Date.now().toString(36);
const PREFIX = `TEST-ARCH-INV10-SB-${RUN}`;
const LIKE = `${PREFIX}%`;
const TEST_EMAIL = 'sz01b-test@test.invalid';

async function fingerprint() {
  const parts = {
    artworks: 'SELECT id, title, status, show_on_website, quantity, sku, price_inr, price_usd, fx_rate_used, multiplier_used, image, notes, updated_at FROM artworks WHERE id NOT LIKE $1',
    artwork_sizes: 'SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id NOT LIKE $1',
    shipment_items: 'SELECT id, shipment_id, artwork_id, artwork_size_id FROM shipment_items WHERE artwork_id NOT LIKE $1',
    physical_inventory: 'SELECT id, artwork_id, artwork_size_id, status FROM physical_inventory WHERE artwork_id NOT LIKE $1',
    inventory_movements: 'SELECT id, physical_inventory_id, artwork_id, movement_type FROM inventory_movements WHERE artwork_id NOT LIKE $1',
    order_requests: "SELECT id, status FROM order_requests WHERE customer_email <> '" + TEST_EMAIL + "' AND $1::text IS NOT NULL",
    order_request_items: 'SELECT id, order_request_id, artwork_id, artwork_size_id, physical_inventory_id FROM order_request_items WHERE artwork_id NOT LIKE $1',
  };
  const out = {};
  for (const [table, sql] of Object.entries(parts)) {
    out[table] = (await query(
      `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(t::text, '|' ORDER BY t.id), '')) AS h FROM (${sql}) t`, [LIKE]))[0];
  }
  return out;
}

const mustBeFixture = (id) => {
  if (!String(id).startsWith(PREFIX)) throw new Error(`refusing to touch non-fixture id ${id}`);
  return id;
};

async function artwork(suffix, f = {}) {
  const id = `${PREFIX}-${suffix}`;
  await query(
    `INSERT INTO artworks (id, title, category, status, show_on_website, sku, description, dimensions, materials, notes,
                          featured, quantity, image, image_filename, price_inr, price_usd, fx_rate_used, multiplier_used, created_at, updated_at)
     VALUES ($1,$2,'test',$3,$4,$5,'synthetic fixture',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now(),now())`,
    [id, f.title || `SB ${suffix}`, f.status || 'IN_STOCK', f.show ?? true, f.sku ?? null, f.dimensions ?? null,
      f.materials ?? null, f.notes ?? null, f.featured ?? false, f.quantity ?? null, f.image ?? null, f.imageFilename ?? null,
      f.price_inr ?? null, f.price_usd ?? null, f.fx ?? null, f.mult ?? null]
  );
  return id;
}
const size = async (a, label, price = 100) => (await query(
  'INSERT INTO artwork_sizes (artwork_id, size_label, price, created_at) VALUES ($1,$2,$3,now()) RETURNING id', [mustBeFixture(a), label, price]))[0].id;
const sizeRows = (a) => query('SELECT id, size_label, price::float8 AS price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY id', [a]);
const unit = async (a, sizeId, status = 'AVAILABLE') => (await query(
  `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at)
   VALUES ($1,$2,$3,'sz01b-test',now(),now()) RETURNING id`, [mustBeFixture(a), sizeId, status]))[0].id;
const piRows = (a) => query('SELECT id, artwork_size_id FROM physical_inventory WHERE artwork_id = $1 ORDER BY id', [a]);

async function updateFields(artId, over = {}) {
  const [r] = await query('SELECT * FROM artworks WHERE id = $1', [artId]);
  return {
    title: r.title, category: r.category, price: r.price, price_inr: r.price_inr, price_usd: r.price_usd,
    fx_rate_used: r.fx_rate_used, multiplier_used: r.multiplier_used, description: r.description,
    dimensions: r.dimensions, materials: r.materials, image: r.image, featured: r.featured, status: r.status,
    quantity: r.quantity, sku: r.sku, image_filename: r.image_filename, notes: r.notes,
    show_on_website: r.show_on_website, ...over,
  };
}

describe('INV-SIZE-01 part B — unsized saves, order size validation, targeted price recalculation', () => {
  let before_fp;

  before(async () => {
    const [{ current_database: dbName }] = await query('SELECT current_database()');
    console.log(`# SIZE-01B tests target database: ${dbName} (loopback); fixture prefix ${PREFIX}`);
    before_fp = await fingerprint();
  });

  after(async () => {
    let failure = null;
    try {
      await query('DELETE FROM inventory_movements WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM order_requests WHERE customer_email = $1', [TEST_EMAIL]);
      await query('DELETE FROM physical_inventory WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM shipment_items WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM shipments WHERE reference_number LIKE $1', [LIKE]);
      await query('DELETE FROM artwork_sizes WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM artworks WHERE id LIKE $1', [LIKE]);
      try {
        assert.deepEqual(await fingerprint(), before_fp, 'pre-existing local records changed during the SIZE-01B suite');
      } catch (e) { failure = e; }
      const [left] = await query(
        `SELECT (SELECT COUNT(*) FROM artworks WHERE id LIKE $1)::int AS artworks,
                (SELECT COUNT(*) FROM artwork_sizes WHERE artwork_id LIKE $1)::int AS sizes,
                (SELECT COUNT(*) FROM physical_inventory WHERE artwork_id LIKE $1)::int AS pi,
                (SELECT COUNT(*) FROM order_requests WHERE customer_email = $2)::int AS orders`, [LIKE, TEST_EMAIL]);
      console.log('# SIZE-01B fixture leftovers after cleanup:', JSON.stringify(left));
      if (!failure && Object.values(left).some(v => v !== 0)) failure = new Error('fixture rows left behind: ' + JSON.stringify(left));
    } finally {
      await pool.end();
    }
    if (failure) throw failure;
  });

  // ── A. Order item size resolution (pure) ───────────────────────────────────

  describe('A — resolveOrderItemSize (pure)', () => {
    const sized = { id: 'art-1', title: 'Sized Art', sizes: [{ id: 11, size_label: '12x16', price: '100.00', price_usd: 2 }, { id: 12, size_label: '24x36', price: '300.00', price_usd: 6 }] };
    const unsized = { id: 'art-2', title: 'Unsized Art', sizes: [] };

    it('A1: a sized artwork with no size is rejected with a clear, actionable message', () => {
      for (const raw of [undefined, null, '']) {
        const r = resolveOrderItemSize(sized, raw, 3);
        assert.equal(r.ok, false);
        assert.equal(r.status, 400);
        assert.equal(r.code, 'SIZE_REQUIRED');
        assert.match(r.error, /^Item 3: "Sized Art" is available in more than one size/);
        assert.match(r.error, /12x16, 24x36/);
      }
    });

    it('A2: a valid size of the artwork is accepted (number or numeric string) and returned', () => {
      assert.equal(resolveOrderItemSize(sized, 12, 1).size.size_label, '24x36');
      assert.equal(resolveOrderItemSize(sized, '11', 1).size.price_usd, 2);
    });

    it('A3: a size from another artwork, a nonexistent size and a malformed id are rejected', () => {
      const other = resolveOrderItemSize(sized, 999, 1);
      assert.equal(other.code, 'SIZE_NOT_FOR_ARTWORK');
      assert.match(other.error, /does not belong to artwork "art-1"/);
      assert.equal(resolveOrderItemSize(sized, 'abc', 1).code, 'INVALID_SIZE_ID');
      assert.equal(resolveOrderItemSize(sized, 1.5, 1).code, 'INVALID_SIZE_ID');
    });

    it('A4: an unsized artwork takes no size; supplying one is rejected', () => {
      assert.deepEqual(resolveOrderItemSize(unsized, undefined, 1), { ok: true, size: null });
      assert.deepEqual(resolveOrderItemSize(unsized, null, 1), { ok: true, size: null });
      assert.equal(resolveOrderItemSize(unsized, 11, 1).code, 'SIZE_NOT_FOR_ARTWORK');
      assert.deepEqual(resolveOrderItemSize({ id: 'a', title: 't' }, undefined, 1), { ok: true, size: null }, 'missing sizes array = unsized');
    });
  });

  // ── B. Against the database (public artwork enrichment, order creation) ────

  describe('B — public artworks and order creation (database)', () => {
    let sizedA, sizedMto, unsizedA, unsizedMto, hidden, sS, sMto;

    before(async () => {
      sizedA = await artwork('B-SIZED', { status: 'IN_STOCK', price_inr: 1000 });
      sS = await size(sizedA, '12x16', 100);
      await size(sizedA, '24x36', 300);
      sizedMto = await artwork('B-SIZED-MTO', { status: 'MADE_TO_ORDER', price_inr: 500 });
      sMto = await size(sizedMto, 'A3', 50);
      unsizedA = await artwork('B-UNSIZED', { status: 'IN_STOCK', price_inr: 200 });
      unsizedMto = await artwork('B-UNSIZED-MTO', { status: 'MADE_TO_ORDER' }); // inquiry-first: price on request
      hidden = await artwork('B-HIDDEN', { show: false });
    });

    const orderCount = async () => (await query('SELECT COUNT(*)::int AS n FROM order_requests WHERE customer_email = $1', [TEST_EMAIL]))[0].n;

    const itemFor = (artwork, size) => ({
      artwork_id: artwork.id, artwork_size_id: size ? size.id : null, quantity: 1,
      snapshot_sku: artwork.sku || null, snapshot_title: artwork.title, snapshot_category: artwork.category || null,
      snapshot_size_label: size ? size.size_label : (artwork.dimensions || null),
      snapshot_price_inr: size ? size.price : artwork.price_inr,
      snapshot_price_usd: size ? (size.price_usd ?? null) : artwork.price_usd,
      snapshot_image: artwork.image || null, snapshot_availability: artwork.status,
    });

    it('B1: the public artwork lookup carries the size rows the resolver validates against', async () => {
      const a = await db.getArtworkById(sizedA, true);
      assert.equal(a.sizes.length, 2);
      assert.ok(a.sizes.every(s => Number.isInteger(s.id) && s.size_label && 'price_usd' in s));
      assert.equal(await db.getArtworkById(hidden, true), null, 'non-public artworks are not orderable');
      const u = await db.getArtworkById(unsizedA, true);
      assert.deepEqual(u.sizes, []);
    });

    it('B2: sized IN_STOCK requests — missing size rejected, wrong-artwork size rejected, valid size creates the order', async () => {
      const a = await db.getArtworkById(sizedA, true);
      const other = await db.getArtworkById(sizedMto, true);
      const before_n = await orderCount();

      assert.equal(resolveOrderItemSize(a, undefined, 1).ok, false);
      assert.equal(resolveOrderItemSize(a, other.sizes[0].id, 1).code, 'SIZE_NOT_FOR_ARTWORK');
      assert.equal(await orderCount(), before_n, 'rejected requests write nothing');

      const ok = resolveOrderItemSize(a, sS, 1);
      assert.equal(ok.ok, true);
      const created = await db.createOrderRequest({
        customer_name: 'SB Test', customer_email: TEST_EMAIL, items: [itemFor(a, ok.size)],
      });
      assert.equal(created.items[0].artwork_size_id, sS);
      assert.equal(created.items[0].snapshot_size_label, '12x16');
      assert.equal(await orderCount(), before_n + 1);
    });

    it('B3: unsized IN_STOCK and unsized MADE_TO_ORDER (inquiry-first) requests are valid with a NULL size', async () => {
      for (const id of [unsizedA, unsizedMto]) {
        const a = await db.getArtworkById(id, true);
        const r = resolveOrderItemSize(a, undefined, 1);
        assert.deepEqual(r, { ok: true, size: null });
        const created = await db.createOrderRequest({ customer_name: 'SB Test', customer_email: TEST_EMAIL, items: [itemFor(a, null)] });
        assert.equal(created.items[0].artwork_size_id, null);
        assert.equal(created.items[0].snapshot_availability, a.status);
      }
    });

    it('B4: sized MADE_TO_ORDER still needs a size; with one it is valid', async () => {
      const a = await db.getArtworkById(sizedMto, true);
      assert.equal(resolveOrderItemSize(a, undefined, 1).code, 'SIZE_REQUIRED');
      const ok = resolveOrderItemSize(a, sMto, 1);
      assert.equal(ok.ok, true);
      const created = await db.createOrderRequest({ customer_name: 'SB Test', customer_email: TEST_EMAIL, items: [itemFor(a, ok.size)] });
      assert.equal(created.items[0].snapshot_availability, 'MADE_TO_ORDER');
    });

    it('B5: order creation is atomic — a bad item in the middle leaves no order and no items', async () => {
      const a = await db.getArtworkById(sizedA, true);
      const before_n = await orderCount();
      const bad = { ...itemFor(a, a.sizes[0]), snapshot_title: null }; // violates NOT NULL
      await assert.rejects(db.createOrderRequest({
        customer_name: 'SB Test', customer_email: TEST_EMAIL, items: [itemFor(a, a.sizes[0]), bad],
      }));
      assert.equal(await orderCount(), before_n);
    });
  });

  // ── C. Unsized artworks stay unsized on save ───────────────────────────────

  describe('C — saving an unsized artwork does not create a size', () => {
    it('C1: ordinary saves (sizes omitted, or an empty list) leave an unsized artwork unsized — dimensions text is not a size', async () => {
      const id = await artwork('C-UNSIZED', { dimensions: '12" x 16" framed', price_inr: 400 });
      const unitId = await unit(id, null);
      assert.deepEqual(await sizeRows(id), []);

      await db.updateArtwork(id, await updateFields(id, { title: 'edited once' }));            // Review-Queue-style (no sizes)
      await db.updateArtwork(id, await updateFields(id, { title: 'edited twice', sizes: [] })); // Dashboard-style for an unsized artwork
      assert.deepEqual(await sizeRows(id), [], 'no size may appear from the dimensions text');
      assert.deepEqual(await piRows(id), [{ id: unitId, artwork_size_id: null }]);
      const [row] = await query('SELECT dimensions FROM artworks WHERE id = $1', [id]);
      assert.equal(row.dimensions, '12" x 16" framed', 'dimensions text itself is preserved');
    });

    it('C2: an admin can still explicitly add sizes; later saves keep the new size ids stable', async () => {
      const id = await artwork('C-EXPLICIT', { dimensions: '10x10' });
      await db.updateArtwork(id, await updateFields(id, { sizes: [{ size: '10x10 in', price: 120 }, { size: '20x20 in', price: 240 }] }));
      const created = await sizeRows(id);
      assert.deepEqual(created.map(s => s.size_label), ['10x10 in', '20x20 in']);

      await db.updateArtwork(id, await updateFields(id, { sizes: created.map(s => ({ id: s.id, size: s.size_label, price: s.price })) }));
      assert.deepEqual(await sizeRows(id), created, 'ids unchanged by a plain save');
    });

    it('C3: existing sized artworks keep stable ids across repeated saves, and size-less units are not silently re-linked', async () => {
      const id = await artwork('C-STABLE');
      const s1 = await size(id, 'A', 10);
      const s2 = await size(id, 'B', 20);
      const withSize = await unit(id, s1);
      const noSize = await unit(id, null);
      const before_ids = await sizeRows(id);
      for (let i = 0; i < 3; i++) {
        await db.updateArtwork(id, await updateFields(id, { title: `save ${i}`, sizes: (await sizeRows(id)).map(s => ({ id: s.id, size: s.size_label, price: s.price })) }));
      }
      assert.deepEqual(await sizeRows(id), before_ids);
      assert.deepEqual(await piRows(id), [{ id: withSize, artwork_size_id: s1 }, { id: noSize, artwork_size_id: null }]);
      assert.ok(s2);
    });

    it('C4: the Dashboard edit form no longer builds a size from the dimensions text', () => {
      const dash = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pages', 'AdminDashboard.js'), 'utf8');
      assert.ok(!/artwork\.dimensions\s*\)\s*\{\s*sizes\s*=/.test(dash), 'no `else if (artwork.dimensions) { sizes = ... }` fallback');
      assert.ok(!/size:\s*artwork\.dimensions/.test(dash));
      assert.match(dash, /id:\s*sp\.id/, 'existing sizes still carry their ids');
    });
  });

  // ── D. Targeted price recalculation ────────────────────────────────────────

  describe('D — recalculateUsdPrices updates only pricing columns', () => {
    it('D1: only price_usd / fx_rate_used / multiplier_used (and updated_at) change; everything else, sizes and relationships are preserved', async () => {
      const id = await artwork('D-MAIN', {
        status: 'NEEDS_REVIEW', show: false, sku: 'KEEP-SKU-1', dimensions: '8x10', materials: 'ink', notes: 'keep these notes',
        featured: true, quantity: 3, image: '/uploads/keep-this-image.jpg', imageFilename: 'keep.jpg',
        price_inr: 8300, price_usd: 1, fx: 83, mult: 1.75,
      });
      const s1 = await size(id, 'Small', 100);
      const s2 = await size(id, 'Large', 300);
      const u1 = await unit(id, s1);
      const u2 = await unit(id, s2);
      const ship = await db.createShipmentAdmin({ reference_number: `${PREFIX}-D-SHIP`, status: 'DRAFT' });
      await query('INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity) VALUES ($1,$2,$3,1)', [ship.id, id, s1]);
      const [o] = await query(`INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('D', $1, 'NEW') RETURNING id`, [TEST_EMAIL]);
      await query(`INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title) VALUES ($1,$2,$3,1,'D')`, [o.id, id, s2]);

      const pricing = ['price_usd', 'fx_rate_used', 'multiplier_used', 'updated_at'];
      const [rowBefore] = await query('SELECT * FROM artworks WHERE id = $1', [id]);
      const sizesBefore = await sizeRows(id);
      const refs = async () => ({
        pi: await piRows(id),
        ship: await query('SELECT id, artwork_size_id FROM shipment_items WHERE artwork_id = $1 ORDER BY id', [id]),
        orders: await query('SELECT id, artwork_size_id FROM order_request_items WHERE artwork_id = $1 ORDER BY id', [id]),
      });
      const refsBefore = await refs();

      // FIX-06: a size without a persisted USD price is "legacy"; its artwork is skipped by the bulk recalculation (it would
      // silently reprice the size). This fixture's sizes only qualify for recalculation once their USD is persisted.
      const caps = await db.getSchemaCaps();
      if (!caps.sizeUsd) {
        assert.equal(await db.recalculateUsdPrices({ fxRate: 90, multiplier: 2, artworkIds: [id] }), 0, 'without the migration every size is legacy: skipped');
        return;
      }
      await query('UPDATE artwork_sizes SET price_usd = 1.99 WHERE artwork_id = $1', [id]);
      const sizesBefore2 = await sizeRows(id);
      sizesBefore.splice(0, sizesBefore.length, ...sizesBefore2);

      const count = await db.recalculateUsdPrices({ fxRate: 90, multiplier: 2, artworkIds: [id] });
      assert.equal(count, 1);

      const [rowAfter] = await query('SELECT * FROM artworks WHERE id = $1', [id]);
      const strip = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => !pricing.includes(k)));
      assert.deepEqual(strip(rowAfter), strip(rowBefore), 'every non-pricing column is unchanged (image, status, visibility, sku, notes, …)');
      assert.equal(Number(rowAfter.price_usd), calculateUsdPrice(rowBefore.price_inr, 90, 2));
      assert.equal(Number(rowAfter.fx_rate_used), 90);
      assert.equal(Number(rowAfter.multiplier_used), 2);
      assert.equal(rowAfter.image, '/uploads/keep-this-image.jpg');
      assert.equal(rowAfter.status, 'NEEDS_REVIEW');
      assert.equal(rowAfter.show_on_website, false);
      assert.deepEqual(await sizeRows(id), sizesBefore, 'size ids and prices untouched');
      assert.deepEqual(await refs(), refsBefore, 'inventory, shipment and order size associations untouched');
      assert.deepEqual(refsBefore.pi.map(r => r.id), [u1, u2]);
    });

    it('D2: artworks outside the given id list, and artworks with no INR price, are not modified', async () => {
      const inList = await artwork('D-IN', { price_inr: 1000, price_usd: 5, fx: 80, mult: 1.5 });
      const outList = await artwork('D-OUT', { price_inr: 2000, price_usd: 7, fx: 81, mult: 1.6 });
      const noPrice = await artwork('D-NOPRICE', { price_inr: null, price_usd: null });
      const outBefore = (await query('SELECT price_usd, fx_rate_used, multiplier_used, updated_at FROM artworks WHERE id = $1', [outList]))[0];
      const noPriceBefore = (await query('SELECT * FROM artworks WHERE id = $1', [noPrice]))[0];

      const n = await db.recalculateUsdPrices({ fxRate: 100, multiplier: 2, artworkIds: [inList, noPrice] });
      assert.equal(n, 1, 'only the artwork that has an INR price is updated');
      assert.deepEqual((await query('SELECT price_usd, fx_rate_used, multiplier_used, updated_at FROM artworks WHERE id = $1', [outList]))[0], outBefore);
      assert.deepEqual((await query('SELECT * FROM artworks WHERE id = $1', [noPrice]))[0], noPriceBefore);
      assert.equal(Number((await query('SELECT fx_rate_used FROM artworks WHERE id = $1', [inList]))[0].fx_rate_used), 100);
    });

    it('D3: an empty id list updates nothing (it cannot fall through to "all artworks")', async () => {
      const n = await db.recalculateUsdPrices({ fxRate: 90, multiplier: 2, artworkIds: [] });
      assert.equal(n, 0);
    });
  });

  // ── E. Route/form wiring (static; no server started) ───────────────────────

  describe('E — wiring (static source checks)', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const orderRoute = server.match(/app\.post\('\/api\/order-requests'[\s\S]*?\n\}\);/)[0];
    const recalc = server.match(/app\.post\('\/api\/artworks\/recalculate-prices'[\s\S]*?\n\}\);/)[0];

    it('E1: the public order route validates every item size before creating anything', () => {
      assert.ok(orderRoute.includes('resolveOrderItemSize('));
      assert.ok(orderRoute.indexOf('resolveOrderItemSize(') < orderRoute.indexOf('createOrderRequest('));
      assert.ok(!orderRoute.includes('getArtworkSizeForArtwork'), 'size membership is decided by the resolver, not trusted input');
      assert.ok(orderRoute.includes('code: sizeResult.code'));
    });

    it('E2: bulk recalculation uses the targeted function and no longer round-trips whole artwork rows', () => {
      assert.ok(recalc.includes('db.recalculateUsdPrices({ fxRate, multiplier })'));
      assert.ok(!recalc.includes('updateArtwork('));
      assert.ok(!recalc.includes('getArtworksAdmin'));
    });

    it('E3: the recalculation SQL writes only the pricing columns', () => {
      const q = fs.readFileSync(path.join(__dirname, '..', 'dbQueries.js'), 'utf8');
      const fn = q.match(/async function recalculateUsdPrices[\s\S]*?\r?\n\}\r?\n/)[0];
      assert.match(fn, /SET price_usd = \$2, fx_rate_used = \$3, multiplier_used = \$4, updated_at = CURRENT_TIMESTAMP/);
      assert.ok(!/image|status|show_on_website|sku|artwork_sizes/.test(fn.replace(/--.*$/gm, '').replace(/\/\/.*$/gm, '')), 'no other columns or tables referenced in code');
    });
  });
});
