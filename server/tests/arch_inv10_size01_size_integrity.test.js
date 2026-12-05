'use strict';
// INV-SIZE-01 (ARCH-INV-10 Checkpoint 2.5) — artwork size-record integrity and NULL-size matching.
// Uses Node 22 built-in test runner (node:test + node:assert).
// Run with: node --test server/tests/arch_inv10_size01_size_integrity.test.js
//
// Covers the data layer (dbQueries.js), the pure payload parser (artworkSizes.js) and static checks
// that the routes are wired to them. It does NOT start a server, so live HTTP behaviour is not covered.
//
// ── Isolation ────────────────────────────────────────────────────────────────
// Runs against the LOCAL dev database (DATABASE_URL from server/.env), which also holds pre-existing
// development records. To make sure those can never be damaged:
//   1. A guard refuses to run unless the DB host is a loopback address.
//   2. Every row written is synthetic and identifiable (ids/references prefixed
//      TEST-ARCH-INV10-SZ-<run>; orders use sz01-test@test.invalid); cleanup deletes strictly by prefix.
//   3. before() fingerprints ALL non-fixture rows of the relevant tables; after() — once cleanup has
//      run — recomputes it and FAILS THE SUITE if anything pre-existing changed or any fixture remains.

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
const { parseSizesPayload, normalizeSizesArray } = require('../artworkSizes');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const query = async (sql, params = []) => (await pool.query(sql, params)).rows;

const RUN = Date.now().toString(36); // short: artworks.id is VARCHAR(50)
const PREFIX = `TEST-ARCH-INV10-SZ-${RUN}`;
const LIKE = `${PREFIX}%`;
const TEST_EMAIL = 'sz01-test@test.invalid';

// ── fingerprint of everything that is NOT ours ───────────────────────────────

async function fingerprint() {
  const parts = {
    artworks: 'SELECT id, title, status, show_on_website, quantity, sku, price_inr FROM artworks WHERE id NOT LIKE $1',
    artwork_sizes: 'SELECT id, artwork_id, size_label, price FROM artwork_sizes WHERE artwork_id NOT LIKE $1',
    shipments: 'SELECT id, reference_number, status FROM shipments WHERE reference_number NOT LIKE $1',
    shipment_items: 'SELECT id, shipment_id, artwork_id, artwork_size_id, quantity FROM shipment_items WHERE artwork_id NOT LIKE $1',
    physical_inventory: 'SELECT id, artwork_id, artwork_size_id, status, shipment_id FROM physical_inventory WHERE artwork_id NOT LIKE $1',
    inventory_movements: 'SELECT id, physical_inventory_id, artwork_id, movement_type, created_at FROM inventory_movements WHERE artwork_id NOT LIKE $1',
    order_requests: "SELECT id, status FROM order_requests WHERE customer_email <> '" + TEST_EMAIL + "' AND $1::text IS NOT NULL",
    order_request_items: 'SELECT id, order_request_id, artwork_id, artwork_size_id, physical_inventory_id FROM order_request_items WHERE artwork_id NOT LIKE $1',
  };
  const out = {};
  for (const [table, sql] of Object.entries(parts)) {
    const rows = await query(
      `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(t::text, '|' ORDER BY t.id), '')) AS h FROM (${sql}) t`,
      [LIKE]
    );
    out[table] = rows[0];
  }
  return out;
}

// ── fixture helpers ──────────────────────────────────────────────────────────

const mustBeFixture = (id) => {
  if (!String(id).startsWith(PREFIX)) throw new Error(`refusing to touch non-fixture id ${id}`);
  return id;
};

async function artwork(suffix, { status = 'IN_STOCK', title } = {}) {
  const id = `${PREFIX}-${suffix}`;
  await query(
    `INSERT INTO artworks (id, title, category, status, show_on_website, description, created_at, updated_at)
     VALUES ($1, $2, 'test', $3, true, 'synthetic size integrity fixture', now(), now())`,
    [id, title || `SZ ${suffix}`, status]
  );
  return id;
}

async function size(artworkId, label, price = 100) {
  return (await query(
    'INSERT INTO artwork_sizes (artwork_id, size_label, price, created_at) VALUES ($1,$2,$3,now()) RETURNING id',
    [mustBeFixture(artworkId), label, price]
  ))[0].id;
}

async function pi(artworkId, sizeId, status = 'AVAILABLE') {
  return (await query(
    `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at)
     VALUES ($1,$2,$3,'sz01-test',now(),now()) RETURNING id`,
    [mustBeFixture(artworkId), sizeId, status]
  ))[0].id;
}

async function order(status = 'CONFIRMED') {
  return (await query(
    `INSERT INTO order_requests (customer_name, customer_email, status, created_at, updated_at)
     VALUES ('SZ01 Test', $1, $2, now(), now()) RETURNING *`,
    [TEST_EMAIL, status]
  ))[0];
}

async function orderItem(orderId, artworkId, sizeId, { availability = 'IN_STOCK', label = null } = {}) {
  return (await query(
    `INSERT INTO order_request_items
       (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_size_label, snapshot_availability, created_at)
     VALUES ($1,$2,$3,1,'SZ01 Test',$4,$5,now()) RETURNING *`,
    [orderId, mustBeFixture(artworkId), sizeId, label, availability]
  ))[0];
}

// The fields PUT /api/artworks/:id hands to db.updateArtwork, taken from the stored row.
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

const sizeRows = (artId) => query('SELECT id, size_label, price::float8 AS price FROM artwork_sizes WHERE artwork_id = $1 ORDER BY id', [artId]);

// Everything that points at a size, for before/after comparison.
async function references(artId) {
  return {
    pi: await query('SELECT id, artwork_size_id FROM physical_inventory WHERE artwork_id = $1 ORDER BY id', [artId]),
    shipment_items: await query('SELECT id, artwork_size_id FROM shipment_items WHERE artwork_id = $1 ORDER BY id', [artId]),
    order_items: await query('SELECT id, artwork_size_id FROM order_request_items WHERE artwork_id = $1 ORDER BY id', [artId]),
  };
}

// A sized artwork whose sizes are referenced by inventory, a shipment item and an order line.
let fixtureCounter = 0;
async function sizedFixture() {
  const n = ++fixtureCounter;
  const art = await artwork(`S${n}`);
  const S = await size(art, '12x16 in', 100);
  const L = await size(art, '24x36 in', 300);
  const X = await size(art, 'XL spare', 500); // unreferenced
  const ship = await db.createShipmentAdmin({ reference_number: `${PREFIX}-SHIP${n}`, status: 'DRAFT' });
  await db.addShipmentItemAdmin(ship.id, { artwork_id: art, artwork_size_id: S, quantity: 2 }, 'sz01-admin');
  await db.addShipmentItemAdmin(ship.id, { artwork_id: art, artwork_size_id: L, quantity: 1 }, 'sz01-admin');
  const o = await order();
  const itemS = await orderItem(o.id, art, S, { label: '12x16 in' });
  const itemL = await orderItem(o.id, art, L, { label: '24x36 in' });
  return { art, S, L, X, ship, o, itemS, itemL };
}

// ── suite ────────────────────────────────────────────────────────────────────

describe('INV-SIZE-01 — size integrity and NULL-size matching', () => {
  let before_fp;

  before(async () => {
    const [{ current_database: dbName }] = await query('SELECT current_database()');
    console.log(`# SIZE-01 tests target database: ${dbName} (loopback); fixture prefix ${PREFIX}`);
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
        assert.deepEqual(await fingerprint(), before_fp, 'pre-existing local records changed during the SIZE-01 suite');
      } catch (e) { failure = e; }

      const [left] = await query(
        `SELECT (SELECT COUNT(*) FROM artworks WHERE id LIKE $1)::int AS artworks,
                (SELECT COUNT(*) FROM artwork_sizes WHERE artwork_id LIKE $1)::int AS sizes,
                (SELECT COUNT(*) FROM shipments WHERE reference_number LIKE $1)::int AS shipments,
                (SELECT COUNT(*) FROM physical_inventory WHERE artwork_id LIKE $1)::int AS pi,
                (SELECT COUNT(*) FROM inventory_movements WHERE artwork_id LIKE $1)::int AS movements,
                (SELECT COUNT(*) FROM order_requests WHERE customer_email = $2)::int AS orders`,
        [LIKE, TEST_EMAIL]
      );
      console.log('# SIZE-01 fixture leftovers after cleanup:', JSON.stringify(left));
      if (!failure && Object.values(left).some(v => v !== 0)) failure = new Error('fixture rows left behind: ' + JSON.stringify(left));
    } finally {
      await pool.end();
    }
    if (failure) throw failure;
  });

  // ── A. Payload parsing (pure) ──────────────────────────────────────────────

  describe('A — sizes payload parsing', () => {
    it('A1: an omitted sizes field means "not provided" (never "delete all sizes")', () => {
      for (const raw of [undefined, null, '', '   ']) {
        assert.deepEqual(parseSizesPayload(raw), { ok: true, provided: false }, `raw=${JSON.stringify(raw)}`);
      }
    });

    it('A2: malformed JSON or a non-array is rejected, never turned into an empty list', () => {
      const bad = ['{not json', '[1,2', '{"a":1}', '"text"', '5', 'null'.replace('null', '{}'), { size: 'x' }, 7];
      for (const raw of bad) {
        const r = parseSizesPayload(raw);
        assert.equal(r.ok, false, `raw=${JSON.stringify(raw)} should be rejected`);
      }
      assert.equal(parseSizesPayload('{not json').code, 'INVALID_SIZES_JSON');
    });

    it('A3: an explicit empty array is "provided, empty"', () => {
      assert.deepEqual(parseSizesPayload('[]'), { ok: true, provided: true, sizes: [] });
      assert.deepEqual(parseSizesPayload([]), { ok: true, provided: true, sizes: [] });
    });

    it('A4: blank form rows are ignored; half-filled rows are rejected', () => {
      const ok = parseSizesPayload(JSON.stringify([{ size: '', price: '' }, { size: 'A', price: '10' }]));
      assert.deepEqual(ok.sizes, [{ id: null, size_label: 'A', price: 10 }]);
      assert.equal(parseSizesPayload(JSON.stringify([{ size: 'A', price: '' }])).ok, false);
      assert.equal(parseSizesPayload(JSON.stringify([{ size: '', price: '12' }])).ok, false);
      assert.equal(parseSizesPayload(JSON.stringify([null])).ok, false);
    });

    it('A5: duplicate labels (case/whitespace-insensitive), duplicate ids, bad ids and bad prices are rejected', () => {
      const dup = parseSizesPayload([{ size: 'Large  Size', price: 1 }, { size_label: ' large size ', price: 2 }]);
      assert.equal(dup.ok, false);
      assert.equal(dup.code, 'DUPLICATE_SIZE_LABEL');
      assert.equal(parseSizesPayload([{ id: 5, size: 'A', price: 1 }, { id: 5, size: 'B', price: 1 }]).code, 'DUPLICATE_SIZE_ID');
      for (const id of [0, -1, 1.5, 'abc']) {
        assert.equal(parseSizesPayload([{ id, size: 'A', price: 1 }]).code, 'INVALID_SIZE_ID', `id=${id}`);
      }
      for (const price of [-1, 'abc', '1); DROP TABLE artwork_sizes;--', 1e10, Infinity]) {
        assert.equal(parseSizesPayload([{ size: 'A', price }]).ok, false, `price=${String(price)}`);
      }
      assert.equal(parseSizesPayload([{ size: 'x'.repeat(101), price: 1 }]).ok, false);
    });

    it('A6: accepts size or size_label, string ids/prices, and normalisation is idempotent', () => {
      const first = normalizeSizesArray([{ id: '7', size: ' A ', price: '10.5' }, { size_label: 'B', price: 20 }]);
      assert.deepEqual(first.sizes, [{ id: 7, size_label: 'A', price: 10.5 }, { id: null, size_label: 'B', price: 20 }]);
      assert.deepEqual(normalizeSizesArray(first.sizes), first);
    });
  });

  // ── B. Size reconcile against the database ─────────────────────────────────

  describe('B — size reconcile (database)', () => {
    it('B1: saving an unchanged artwork (Dashboard style, ids included) preserves size ids and every reference', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);

      await db.updateArtwork(f.art, await updateFields(f.art, { sizes: sizesBefore.map(s => ({ id: s.id, size: s.size_label, price: s.price })) }));

      assert.deepEqual(await sizeRows(f.art), sizesBefore);
      assert.deepEqual(await references(f.art), refsBefore);
      assert.ok(refsBefore.pi.every(r => r.artwork_size_id !== null), 'fixture sanity: references exist');
    });

    it('B2: saving with labels only (no ids) still matches existing sizes and preserves their ids', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);
      await db.updateArtwork(f.art, await updateFields(f.art, {
        sizes: sizesBefore.map(s => ({ size: s.size_label.toUpperCase(), price: s.price })), // case differs
      }));
      const after = await sizeRows(f.art);
      assert.deepEqual(after.map(s => s.id), sizesBefore.map(s => s.id));
      assert.deepEqual(await references(f.art), refsBefore);
    });

    it('B3: changing a size price updates it in place — same id, references intact', async () => {
      const f = await sizedFixture();
      const refsBefore = await references(f.art);
      const sizes = (await sizeRows(f.art)).map(s => ({ id: s.id, size: s.size_label, price: s.id === f.S ? 150 : s.price }));
      await db.updateArtwork(f.art, await updateFields(f.art, { sizes }));
      const after = await sizeRows(f.art);
      assert.equal(after.find(s => s.id === f.S).price, 150);
      assert.deepEqual(after.map(s => s.id), [f.S, f.L, f.X]);
      assert.deepEqual(await references(f.art), refsBefore);
    });

    it('B4: adding a new size does not disturb existing ids or references', async () => {
      const f = await sizedFixture();
      const refsBefore = await references(f.art);
      const sizes = [...(await sizeRows(f.art)).map(s => ({ id: s.id, size: s.size_label, price: s.price })), { size: '36x48 in', price: 900 }];
      await db.updateArtwork(f.art, await updateFields(f.art, { sizes }));
      const after = await sizeRows(f.art);
      assert.deepEqual(after.slice(0, 3).map(s => s.id), [f.S, f.L, f.X]);
      assert.equal(after.length, 4);
      assert.equal(after[3].size_label, '36x48 in');
      assert.ok(after[3].id > f.X);
      assert.deepEqual(await references(f.art), refsBefore);
    });

    it('B5: renaming a size by id keeps its id and references', async () => {
      const f = await sizedFixture();
      const refsBefore = await references(f.art);
      const sizes = (await sizeRows(f.art)).map(s => ({ id: s.id, size: s.id === f.S ? '12x16 inches (renamed)' : s.size_label, price: s.price }));
      await db.updateArtwork(f.art, await updateFields(f.art, { sizes }));
      const after = await sizeRows(f.art);
      assert.equal(after.find(s => s.id === f.S).size_label, '12x16 inches (renamed)');
      assert.deepEqual(await references(f.art), refsBefore);
    });

    it('B6: an unreferenced size can be removed', async () => {
      const f = await sizedFixture();
      const sizes = (await sizeRows(f.art)).filter(s => s.id !== f.X).map(s => ({ id: s.id, size: s.size_label, price: s.price }));
      await db.updateArtwork(f.art, await updateFields(f.art, { sizes }));
      assert.deepEqual((await sizeRows(f.art)).map(s => s.id), [f.S, f.L]);
    });

    it('B7: removing a referenced size fails with SIZE_IN_USE (409) and the WHOLE update is rolled back', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);
      const keep = sizesBefore.filter(s => s.id !== f.L).map(s => ({ id: s.id, size: s.size_label, price: s.price }));

      await assert.rejects(
        db.updateArtwork(f.art, await updateFields(f.art, { title: 'CHANGED TITLE', sizes: keep })),
        (err) => {
          assert.equal(err.code, 'SIZE_IN_USE');
          assert.equal(err.httpStatus, 409);
          assert.equal(err.isArtworkSizeError, true);
          assert.match(err.message, /24x36 in/);
          assert.equal(err.details.length, 1);
          assert.equal(err.details[0].size_id, f.L);
          assert.equal(err.details[0].inventory_units, 1);
          assert.equal(err.details[0].shipment_items, 1);
          assert.equal(err.details[0].order_items, 1);
          return true;
        }
      );

      assert.deepEqual(await sizeRows(f.art), sizesBefore, 'sizes untouched');
      assert.deepEqual(await references(f.art), refsBefore, 'references untouched');
      const [row] = await query('SELECT title FROM artworks WHERE id = $1', [f.art]);
      assert.notEqual(row.title, 'CHANGED TITLE', 'artwork fields must roll back with the rejected size change');
    });

    it('B8: the route pre-check (dry run) reports the same 409 and writes nothing', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      await assert.rejects(db.validateArtworkSizesChange(f.art, []), { code: 'SIZE_IN_USE', httpStatus: 409 });
      await assert.doesNotReject(db.validateArtworkSizesChange(f.art, sizesBefore.map(s => ({ id: s.id, size: s.size_label, price: s.price }))));
      assert.deepEqual(await sizeRows(f.art), sizesBefore);
    });

    it('B9: omitted sizes (undefined — the Review Queue save) leave every size alone while other fields still update', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);
      const updated = await db.updateArtwork(f.art, await updateFields(f.art, { title: 'Review Queue edit', sizes: undefined }));
      assert.equal(updated.title, 'Review Queue edit');
      assert.deepEqual(await sizeRows(f.art), sizesBefore);
      assert.deepEqual(await references(f.art), refsBefore);
      // route-level parse of an omitted field says "not provided"
      assert.deepEqual(parseSizesPayload(undefined), { ok: true, provided: false });
    });

    it('B10: an explicit empty array deletes only if nothing references the sizes', async () => {
      const f = await sizedFixture();
      await assert.rejects(db.updateArtwork(f.art, await updateFields(f.art, { sizes: [] })), { code: 'SIZE_IN_USE' });
      const lone = await artwork('B10-LONE');
      await size(lone, 'only size', 10);
      await db.updateArtwork(lone, await updateFields(lone, { sizes: [] }));
      assert.deepEqual(await sizeRows(lone), []);
    });

    it('B11: a size id from another artwork is rejected and nothing changes', async () => {
      const f = await sizedFixture();
      const other = await artwork('B11-OTHER');
      const foreign = await size(other, 'foreign', 5);
      const sizesBefore = await sizeRows(f.art);
      await assert.rejects(
        db.updateArtwork(f.art, await updateFields(f.art, { title: 'X', sizes: [{ id: foreign, size: 'foreign', price: 5 }] })),
        { code: 'SIZE_ID_NOT_FOR_ARTWORK', httpStatus: 400 }
      );
      assert.deepEqual(await sizeRows(f.art), sizesBefore);
      assert.deepEqual(await sizeRows(other), [{ id: foreign, size_label: 'foreign', price: 5 }]);
    });

    it('B12: duplicate labels are rejected; ambiguous existing duplicates require an id', async () => {
      const f = await sizedFixture();
      await assert.rejects(
        db.updateArtwork(f.art, await updateFields(f.art, { sizes: [{ size: 'A', price: 1 }, { size: ' a ', price: 2 }] })),
        { code: 'DUPLICATE_SIZE_LABEL' }
      );
      const amb = await artwork('B12-AMB');
      await size(amb, 'Same', 1);
      await size(amb, 'same', 2); // two existing rows share a label key
      await assert.rejects(
        db.updateArtwork(amb, await updateFields(amb, { sizes: [{ size: 'SAME', price: 3 }] })),
        { code: 'AMBIGUOUS_SIZE_LABEL' }
      );
      assert.equal((await sizeRows(amb)).length, 2);
    });

    it('B13: a database failure part-way through rolls back the whole update atomically', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);
      const sizes = [
        ...sizesBefore.map(s => ({ id: s.id, size: s.size_label, price: s.id === f.S ? 777 : s.price })), // an update first
        { size: 'bad\u0000label', price: 5 },                                                            // insert fails in PostgreSQL
      ];
      await assert.rejects(db.updateArtwork(f.art, await updateFields(f.art, { title: 'SHOULD ROLL BACK', sizes })));
      assert.deepEqual(await sizeRows(f.art), sizesBefore, 'the price update made before the failure must be rolled back');
      assert.deepEqual(await references(f.art), refsBefore);
      const [row] = await query('SELECT title FROM artworks WHERE id = $1', [f.art]);
      assert.notEqual(row.title, 'SHOULD ROLL BACK');
    });

    it('B14: bulk price recalculation preserves size ids and every reference (current and legacy-style calls)', async () => {
      const f = await sizedFixture();
      const sizesBefore = await sizeRows(f.art);
      const refsBefore = await references(f.art);

      // what POST /api/artworks/recalculate-prices now does for each artwork
      const enriched = await db.getArtworkById(f.art);
      await db.updateArtwork(f.art, { ...enriched, price_usd: 12.34, fx_rate_used: 90, multiplier_used: 2, sizes: undefined });
      assert.deepEqual(await sizeRows(f.art), sizesBefore);
      assert.deepEqual(await references(f.art), refsBefore);

      // what it used to do: hand back the enriched sizes (with ids). That is now harmless as well.
      await db.updateArtwork(f.art, { ...enriched, price_usd: 56.78, sizes: enriched.sizes });
      assert.deepEqual(await sizeRows(f.art), sizesBefore);
      assert.deepEqual(await references(f.art), refsBefore);
    });

    it('B15: creating an artwork stores sizes with parameterized SQL (quotes and injection-style text stay literal)', async () => {
      const id = `${PREFIX}-B15`;
      const nasty = "x'); DROP TABLE artwork_sizes;--";
      await db.createArtwork({
        id, title: 'SZ create', category: 'test', price: 1, price_inr: 1, price_usd: 1, fx_rate_used: null, multiplier_used: null,
        description: 'synthetic', dimensions: '', materials: '', image: null, featured: false, status: 'NEEDS_REVIEW',
        show_on_website: false, sku: null,
        sizes: [{ size: "O'Brien 12x16", price: 10 }, { size: nasty, price: 20 }],
      });
      const rows = await sizeRows(id);
      assert.deepEqual(rows.map(r => r.size_label), ["O'Brien 12x16", nasty]);
      await assert.rejects(
        db.createArtwork({
          id: `${PREFIX}-B15B`, title: 'SZ create bad', category: 'test', price: 1, price_inr: 1, price_usd: 1, fx_rate_used: null,
          multiplier_used: null, description: 'synthetic', dimensions: '', materials: '', image: null, featured: false,
          status: 'NEEDS_REVIEW', show_on_website: false, sku: null, sizes: [{ size: 'a', price: '1); DROP TABLE artworks;--' }],
        }),
        { isArtworkSizeError: true }
      );
      const [{ n }] = await query('SELECT COUNT(*)::int AS n FROM artwork_sizes');
      assert.ok(n > 0, 'artwork_sizes still exists');
      await query('DELETE FROM artworks WHERE id = $1', [`${PREFIX}-B15B`]); // createArtwork inserts the row before sizes
    });
  });

  // ── C. NULL-size reservation / fulfillment safety ──────────────────────────

  describe('C — NULL-size matching', () => {
    const movementCount = async (piId) => (await query('SELECT COUNT(*)::int AS n FROM inventory_movements WHERE physical_inventory_id = $1', [piId]))[0].n;

    it('C1: control — sized artwork, matching size on unit and order line: reserve then fulfill work', async () => {
      const art = await artwork('C1');
      const S = await size(art, '12x16', 100);
      const unit = await pi(art, S);
      const o = await order();
      const item = await orderItem(o.id, art, S);
      await db.reservePhysicalInventoryForOrderItem(o.id, item.id, unit, 'sz01-admin');
      await db.fulfillOrderRequest(o.id, 'sz01-admin');
      assert.equal((await query('SELECT status FROM physical_inventory WHERE id=$1', [unit]))[0].status, 'SOLD');
    });

    it('C2: sized artwork + size-less unit + size-less order line: reservation is rejected (SIZE_AMBIGUOUS) with no side effects', async () => {
      const art = await artwork('C2');
      await size(art, '12x16', 100);
      const unit = await pi(art, null);
      const o = await order();
      const item = await orderItem(o.id, art, null);
      const moves = await movementCount(unit);

      await assert.rejects(db.reservePhysicalInventoryForOrderItem(o.id, item.id, unit, 'sz01-admin'), { code: 'SIZE_AMBIGUOUS' });

      assert.equal((await query('SELECT status FROM physical_inventory WHERE id=$1', [unit]))[0].status, 'AVAILABLE');
      assert.equal((await query('SELECT physical_inventory_id FROM order_request_items WHERE id=$1', [item.id]))[0].physical_inventory_id, null);
      assert.equal(await movementCount(unit), moves);
    });

    it('C3: reservation candidates — none for a size-less line on a sized artwork; correct for sized and unsized lines', async () => {
      const art = await artwork('C3');
      const S = await size(art, '12x16', 100);
      const nullUnit = await pi(art, null);
      const sizedUnit = await pi(art, S);
      const o = await order();
      const nullItem = await orderItem(o.id, art, null);
      const sizedItem = await orderItem(o.id, art, S);
      assert.deepEqual(await db.getReservationCandidatesForItem(o.id, nullItem.id), [], 'ambiguous size-less line gets no candidates');
      assert.deepEqual((await db.getReservationCandidatesForItem(o.id, sizedItem.id)).map(c => c.id), [sizedUnit]);

      const unsized = await artwork('C3-UNSIZED');
      const u = await pi(unsized, null);
      const item2 = await orderItem(o.id, unsized, null);
      assert.deepEqual((await db.getReservationCandidatesForItem(o.id, item2.id)).map(c => c.id), [u]);
      assert.ok(nullUnit); // fixture sanity
    });

    it('C4: fulfillment rejects a size-less reserved unit + size-less line on a sized artwork, and the whole order rolls back', async () => {
      const art = await artwork('C4');
      const S = await size(art, '12x16', 100);
      const goodUnit = await pi(art, S, 'RESERVED');
      const badUnit = await pi(art, null, 'RESERVED');
      const o = await order();
      const good = await orderItem(o.id, art, S);
      const bad = await orderItem(o.id, art, null);
      // reproduce the state the pre-fix code could create: both lines reserved
      await query('UPDATE order_request_items SET physical_inventory_id = $1 WHERE id = $2', [goodUnit, good.id]);
      await query('UPDATE order_request_items SET physical_inventory_id = $1 WHERE id = $2', [badUnit, bad.id]);

      await assert.rejects(db.fulfillOrderRequest(o.id, 'sz01-admin'), { code: 'FULFILLMENT_SIZE_AMBIGUOUS' });

      assert.equal((await query('SELECT status FROM order_requests WHERE id=$1', [o.id]))[0].status, 'CONFIRMED');
      assert.equal((await query('SELECT status FROM physical_inventory WHERE id=$1', [goodUnit]))[0].status, 'RESERVED', 'the valid line must not be sold either');
      assert.equal((await query('SELECT status FROM physical_inventory WHERE id=$1', [badUnit]))[0].status, 'RESERVED');
      assert.equal((await query("SELECT COUNT(*)::int AS n FROM inventory_movements WHERE movement_type='SOLD' AND physical_inventory_id = ANY($1)", [[goodUnit, badUnit]]))[0].n, 0);
    });

    it('C5: genuinely unsized artwork — size-less unit and line still reserve and fulfill', async () => {
      const art = await artwork('C5');
      const unit = await pi(art, null);
      const o = await order();
      const item = await orderItem(o.id, art, null, { label: 'dimensions text (not a size)' });
      assert.deepEqual((await db.getReservationCandidatesForItem(o.id, item.id)).map(c => c.id), [unit]);
      await db.reservePhysicalInventoryForOrderItem(o.id, item.id, unit, 'sz01-admin');
      await db.fulfillOrderRequest(o.id, 'sz01-admin');
      assert.equal((await query('SELECT status FROM physical_inventory WHERE id=$1', [unit]))[0].status, 'SOLD');
      assert.equal((await query('SELECT status FROM order_requests WHERE id=$1', [o.id]))[0].status, 'FULFILLED');
    });

    it('C6: existing mismatch errors keep their codes and precedence', async () => {
      const art = await artwork('C6');
      const S = await size(art, 'S', 1);
      const L = await size(art, 'L', 2);
      const o = await order();
      const itemL = await orderItem(o.id, art, L);
      const unitS = await pi(art, S);
      await assert.rejects(db.reservePhysicalInventoryForOrderItem(o.id, itemL.id, unitS, 'sz01-admin'), { code: 'SIZE_MISMATCH' });

      const unitNull = await pi(art, null);
      await assert.rejects(db.reservePhysicalInventoryForOrderItem(o.id, itemL.id, unitNull, 'sz01-admin'), { code: 'SIZE_MISMATCH' });

      const itemNull = await orderItem(o.id, art, null);
      await assert.rejects(db.reservePhysicalInventoryForOrderItem(o.id, itemNull.id, unitS, 'sz01-admin'), { code: 'SIZE_MISMATCH' });
    });

    it('C7: size-less MADE_TO_ORDER lines on a sized artwork still fulfill (no unit involved)', async () => {
      const art = await artwork('C7', { status: 'MADE_TO_ORDER' });
      await size(art, '12x16', 100);
      const o = await order();
      await orderItem(o.id, art, null, { availability: 'MADE_TO_ORDER' });
      await db.fulfillOrderRequest(o.id, 'sz01-admin');
      assert.equal((await query('SELECT status FROM order_requests WHERE id=$1', [o.id]))[0].status, 'FULFILLED');
    });
  });

  // ── D. Route wiring (static; no server started) ────────────────────────────

  describe('D — route and code wiring (static source checks)', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const queries = fs.readFileSync(path.join(__dirname, '..', 'dbQueries.js'), 'utf8');
    const put = server.match(/app\.put\('\/api\/artworks\/:id'[\s\S]*?\n\}\);/)[0];
    const post = server.match(/app\.post\('\/api\/artworks',[\s\S]*?\n\}\);/)[0];
    const recalc = server.match(/app\.post\('\/api\/artworks\/recalculate-prices'[\s\S]*?\n\}\);/)[0];

    it('D1: create and update routes use parseSizesPayload and no longer default to an empty sizes list', () => {
      for (const route of [put, post]) {
        assert.ok(route.includes('parseSizesPayload(req.body.sizes)'));
        assert.ok(!/let sizes = \[\]/.test(route), 'no silent `let sizes = []` default');
        assert.ok(!route.includes('sizes = [];'));
      }
    });

    it('D2: the update route validates sizes (dry run) before storing an uploaded image, and maps size errors', () => {
      assert.ok(put.indexOf('validateArtworkSizesChange') !== -1);
      assert.ok(put.indexOf('validateArtworkSizesChange') < put.indexOf('storeArtworkImage'));
      assert.ok(put.includes('error.isArtworkSizeError'));
      assert.ok(put.includes('sizes !== undefined') || put.includes('parsedSizes.provided ? parsedSizes.sizes : undefined'));
    });

    it('D3: bulk price recalculation no longer goes through updateArtwork (it cannot touch size rows)', () => {
      // superseded by the targeted db.recalculateUsdPrices (see arch_inv10_size01b_orders_and_pricing.test.js)
      assert.ok(!recalc.includes('updateArtwork('));
      assert.ok(recalc.includes('db.recalculateUsdPrices('));
    });

    it('D4: the delete-and-recreate primitives are gone; size SQL is parameterized', () => {
      assert.ok(!/function updateArtworkSizes|function deleteArtworkSizes/.test(queries));
      assert.ok(!/DELETE FROM artwork_sizes WHERE artwork_id = \$1'/.test(queries), 'no blanket delete of an artwork\'s sizes');
      assert.ok(!/INSERT INTO artwork_sizes[^`]*\$\{/.test(queries), 'no string-interpolated size insert');
    });

    it('D5: size-ambiguity errors are mapped to HTTP 409 in the reserve and fulfill routes', () => {
      assert.match(server, /error\.code === 'SIZE_AMBIGUOUS'/);
      assert.match(server, /FULFILLMENT_SIZE_AMBIGUOUS/);
    });

    it('D6: the Review Queue save form does not send a sizes field', () => {
      const rq = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pages', 'AdminReviewQueue.js'), 'utf8');
      assert.ok(!/append\('sizes'/.test(rq));
    });

    it('D7: the Dashboard edit form sends each size\'s id back', () => {
      const dash = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'pages', 'AdminDashboard.js'), 'utf8');
      assert.match(dash, /id:\s*sp\.id/);
    });
  });
});
