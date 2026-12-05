'use strict';
// ARCH-INV-10 Checkpoint 1 — shipment item artwork/size integrity, artwork-options
// query, and shipment manifest tests.
// Uses Node 22 built-in test runner (node:test + node:assert).
// Run with: node --test server/tests/arch_inv10_cp1_shipment_item_integrity.test.js
//
// These tests exercise the data layer (dbQueries.js) and the pure request parser
// (shipmentItemInput.js). They do NOT start the Express server, so HTTP wiring of
// POST /api/admin/shipments/:id/items and GET /api/admin/artwork-options is NOT covered here.
//
// Tests run against the LOCAL dev database (DATABASE_URL from server/.env).
// NEVER run against staging or production. A guard below refuses to run unless the
// database host is a loopback address.
//
// All rows are synthetic (ids/references prefixed TEST-ARCH-INV10-) and removed in after().

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database

// ── safety guard: loopback database only ─────────────────────────────────────
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
(function assertLocalDatabase() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set — refusing to run ARCH-INV-10 CP1 tests.');
  }
  const { hostname } = new URL(process.env.DATABASE_URL);
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to run: DATABASE_URL host "${hostname}" is not a loopback address. ` +
      'These tests must only run against the local dev database.'
    );
  }
})();

const db = require('../dbQueries');
const { parseShipmentItemInput } = require('../shipmentItemInput');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function query(sql, params = []) {
  const res = await pool.query(sql, params);
  return res.rows;
}

// ── fixtures ─────────────────────────────────────────────────────────────────

const RUN = Date.now();
const PREFIX = `TEST-ARCH-INV10-${RUN}`;

const createdArtworkIds = [];
const createdShipmentIds = [];

async function createArtwork(suffix, { sku = null, status = 'IN_STOCK', title } = {}) {
  const id = `${PREFIX}-${suffix}`;
  await query(
    `INSERT INTO artworks (id, title, category, status, sku, created_at, updated_at)
     VALUES ($1, $2, 'test', $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, title || `CP1 Test ${suffix}`, status, sku]
  );
  createdArtworkIds.push(id);
  return id;
}

async function createSize(artworkId, label, price = 100) {
  const rows = await query(
    `INSERT INTO artwork_sizes (artwork_id, size_label, price, created_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP) RETURNING id`,
    [artworkId, label, price]
  );
  return rows[0].id;
}

async function createShipment(suffix) {
  const s = await db.createShipmentAdmin({
    reference_number: `${PREFIX}-${suffix}`,
    status: 'DRAFT',
  });
  createdShipmentIds.push(s.id);
  return s;
}

// Snapshot of everything a failed add must NOT change.
async function counts(shipmentId, artworkIds) {
  const [items] = await query(
    'SELECT COUNT(*)::int AS n FROM shipment_items WHERE shipment_id = $1', [shipmentId]);
  const [pis] = await query(
    'SELECT COUNT(*)::int AS n FROM physical_inventory WHERE shipment_id = $1', [shipmentId]);
  const [movs] = await query(
    'SELECT COUNT(*)::int AS n FROM inventory_movements WHERE artwork_id = ANY($1)', [artworkIds]);
  const [allPis] = await query(
    'SELECT COUNT(*)::int AS n FROM physical_inventory WHERE artwork_id = ANY($1)', [artworkIds]);
  return { items: items.n, pis: pis.n, movements: movs.n, allPis: allPis.n };
}

// ── suite ────────────────────────────────────────────────────────────────────

describe('ARCH-INV-10 CP1 — shipment item integrity, options, manifest', () => {
  let sizedId;                      // artwork with size variants
  let otherSizedId;                  // second sized artwork (source of "foreign" sizes)
  let unsizedSkuId, unsizedNoSkuId;  // artworks without sizes
  let archivedId, soldId;            // excluded from default options
  let sizeSmall, sizeLarge;          // sizes of sizedId
  let foreignSize;                   // size of otherSizedId
  let shipment;
  let allArtworkIds;

  before(async () => {
    sizedId = await createArtwork('SIZED', { sku: `${PREFIX}-SKU-S`, title: `${PREFIX} Sized` });
    otherSizedId = await createArtwork('OTHER-SIZED', { title: `${PREFIX} Other` });
    unsizedSkuId = await createArtwork('UNSIZED-SKU', { sku: `${PREFIX}-SKU-U`, title: `${PREFIX} Unsized` });
    unsizedNoSkuId = await createArtwork('UNSIZED-NOSKU', { title: `${PREFIX} NoSku` });
    archivedId = await createArtwork('ARCHIVED', { status: 'ARCHIVED' });
    soldId = await createArtwork('SOLD', { status: 'SOLD' });

    // Insert the larger size first to prove option ordering is by price, not insertion.
    sizeLarge = await createSize(sizedId, `${PREFIX} Large 24x36`, 300);
    sizeSmall = await createSize(sizedId, `${PREFIX} Small 12x16`, 100);
    foreignSize = await createSize(otherSizedId, `${PREFIX} Foreign 8x10`, 50);

    allArtworkIds = [sizedId, otherSizedId, unsizedSkuId, unsizedNoSkuId, archivedId, soldId];
    shipment = await createShipment('MAIN');
  });

  after(async () => {
    try {
      // movements first (FK to PI is ON DELETE SET NULL, so delete by artwork id)
      await query('DELETE FROM inventory_movements WHERE artwork_id = ANY($1)', [createdArtworkIds]);
      await query('DELETE FROM physical_inventory WHERE artwork_id = ANY($1)', [createdArtworkIds]);
      await query('DELETE FROM shipment_items WHERE artwork_id = ANY($1)', [createdArtworkIds]);
      await query('DELETE FROM shipments WHERE id = ANY($1)', [createdShipmentIds]);
      await query('DELETE FROM artwork_sizes WHERE artwork_id = ANY($1)', [createdArtworkIds]);
      await query('DELETE FROM artworks WHERE id = ANY($1)', [createdArtworkIds]);
    } finally {
      await pool.end();
    }
  });

  // ── A. Artwork/size validation (authoritative, at the DB layer) ────────────

  describe('A — artwork/size validation', () => {
    it('A1: sized artwork + correct size is accepted; PI rows and CREATED movements preserved', async () => {
      const result = await db.addShipmentItemAdmin(
        shipment.id,
        { artwork_id: sizedId, artwork_size_id: sizeSmall, quantity: 3, notes: 'cp1 note' },
        'cp1-admin'
      );

      assert.equal(result.shipmentItem.artwork_id, sizedId);
      assert.equal(result.shipmentItem.artwork_size_id, sizeSmall);
      assert.equal(result.shipmentItem.quantity, 3);
      assert.equal(result.shipmentItem.notes, 'cp1 note');

      // existing per-unit PI creation behaviour
      assert.equal(result.physicalInventoryRows.length, 3);
      for (const pi of result.physicalInventoryRows) {
        assert.equal(pi.artwork_id, sizedId);
        assert.equal(pi.artwork_size_id, sizeSmall);
        assert.equal(pi.shipment_id, shipment.id);
        assert.equal(pi.status, 'PENDING_SHIPMENT');
        assert.equal(pi.source, 'India - Artist Studio');

        const movs = await query(
          'SELECT * FROM inventory_movements WHERE physical_inventory_id = $1', [pi.id]);
        assert.equal(movs.length, 1);
        assert.equal(movs[0].movement_type, 'CREATED');
        assert.equal(movs[0].quantity_change, 1);
        assert.equal(movs[0].reference_type, 'shipment');
        assert.equal(movs[0].reference_id, String(shipment.id));
        assert.equal(movs[0].created_by, 'cp1-admin');
      }
    });

    it('A2: sized artwork + NULL size is rejected (SIZE_REQUIRED) and lists the size labels', async () => {
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: sizedId, artwork_size_id: null, quantity: 1 }, 'cp1-admin'),
        (err) => {
          assert.equal(err.code, 'SIZE_REQUIRED');
          assert.equal(err.httpStatus, 400);
          assert.equal(err.isShipmentItemValidation, true);
          assert.match(err.message, /Small 12x16/);
          assert.match(err.message, /Large 24x36/);
          return true;
        }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });

    it('A2b: undefined size on a sized artwork is treated as NULL and rejected', async () => {
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: sizedId, quantity: 1 }, 'cp1-admin'),
        { code: 'SIZE_REQUIRED' }
      );
    });

    it("A3: sized artwork + a size belonging to another artwork is rejected", async () => {
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: sizedId, artwork_size_id: foreignSize, quantity: 1 }, 'cp1-admin'),
        (err) => {
          assert.equal(err.code, 'SIZE_NOT_FOR_ARTWORK');
          assert.equal(err.httpStatus, 400);
          assert.equal(err.message, 'artwork_size_id does not belong to this artwork');
          return true;
        }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });

    it('A4: sized artwork + nonexistent size id is rejected', async () => {
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: sizedId, artwork_size_id: 2147483000, quantity: 1 }, 'cp1-admin'),
        { code: 'SIZE_NOT_FOR_ARTWORK' }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });

    it('A5: unsized artwork + NULL size is accepted', async () => {
      const result = await db.addShipmentItemAdmin(
        shipment.id,
        { artwork_id: unsizedSkuId, artwork_size_id: null, quantity: 2 },
        'cp1-admin'
      );
      assert.equal(result.shipmentItem.artwork_size_id, null);
      assert.equal(result.physicalInventoryRows.length, 2);
      for (const pi of result.physicalInventoryRows) {
        assert.equal(pi.artwork_size_id, null);
        assert.equal(pi.status, 'PENDING_SHIPMENT');
      }
    });

    it('A6: unsized artwork + non-NULL size is rejected (SIZE_NOT_APPLICABLE)', async () => {
      const before = await counts(shipment.id, allArtworkIds);
      // Even a perfectly real size id (belonging to a different artwork) must be rejected.
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: unsizedNoSkuId, artwork_size_id: foreignSize, quantity: 1 }, 'cp1-admin'),
        (err) => {
          assert.equal(err.code, 'SIZE_NOT_APPLICABLE');
          assert.equal(err.httpStatus, 400);
          return true;
        }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });

    it('A7: invalid artwork id is rejected (ARTWORK_NOT_FOUND, 404) and writes nothing', async () => {
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: `${PREFIX}-DOES-NOT-EXIST`, artwork_size_id: null, quantity: 1 }, 'cp1-admin'),
        (err) => {
          assert.equal(err.code, 'ARTWORK_NOT_FOUND');
          assert.equal(err.httpStatus, 404);
          return true;
        }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });

    it('A8: the non-locking route pre-check gives the same verdicts', async () => {
      await assert.doesNotReject(db.validateShipmentItemTarget(sizedId, sizeLarge));
      await assert.doesNotReject(db.validateShipmentItemTarget(unsizedSkuId, null));
      await assert.rejects(db.validateShipmentItemTarget(sizedId, null), { code: 'SIZE_REQUIRED' });
      await assert.rejects(db.validateShipmentItemTarget(sizedId, foreignSize), { code: 'SIZE_NOT_FOR_ARTWORK' });
      await assert.rejects(db.validateShipmentItemTarget(unsizedSkuId, foreignSize), { code: 'SIZE_NOT_APPLICABLE' });
      await assert.rejects(db.validateShipmentItemTarget('nope', null), { code: 'ARTWORK_NOT_FOUND' });
    });

    it('A9: a failed validation in the middle of a multi-unit add leaves no partial rows', async () => {
      // qty 5 with an invalid combo: nothing — not even the first unit — may be written.
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: sizedId, artwork_size_id: null, quantity: 5 }, 'cp1-admin'),
        { code: 'SIZE_REQUIRED' }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);
    });
  });

  // ── B. Request parsing (quantity / ids) ─────────────────────────────────────

  describe('B — request parsing rules', () => {
    const ok = (body) => parseShipmentItemInput(body);

    it('B1: invalid quantities are rejected', () => {
      for (const q of [0, -1, 1.5, 'abc', 101, 1000, '0', '1.5', NaN]) {
        const r = ok({ artwork_id: 'a', quantity: q });
        assert.equal(r.ok, false, `quantity ${String(q)} should be rejected`);
        assert.equal(r.status, 400);
        assert.match(r.error, /quantity must be an integer between 1 and 100/);
      }
    });

    it('B2: valid / defaulted quantities are accepted', () => {
      assert.equal(ok({ artwork_id: 'a' }).qty, 1);
      assert.equal(ok({ artwork_id: 'a', quantity: '' }).qty, 1);
      assert.equal(ok({ artwork_id: 'a', quantity: null }).qty, 1);
      assert.equal(ok({ artwork_id: 'a', quantity: '5' }).qty, 5);
      assert.equal(ok({ artwork_id: 'a', quantity: 100 }).qty, 100);
      assert.equal(ok({ artwork_id: 'a', quantity: 1 }).qty, 1);
    });

    it('B3: malformed size ids are rejected with INVALID_SIZE_ID', () => {
      for (const s of [0, -3, 'abc', 1.5, '1.5', '0']) {
        const r = ok({ artwork_id: 'a', artwork_size_id: s });
        assert.equal(r.ok, false, `size ${String(s)} should be rejected`);
        assert.equal(r.code, 'INVALID_SIZE_ID');
        assert.equal(r.status, 400);
      }
    });

    it('B4: blank sizes normalise to NULL; numeric strings normalise to integers', () => {
      assert.equal(ok({ artwork_id: 'a' }).sizeId, null);
      assert.equal(ok({ artwork_id: 'a', artwork_size_id: null }).sizeId, null);
      assert.equal(ok({ artwork_id: 'a', artwork_size_id: '' }).sizeId, null);
      assert.equal(ok({ artwork_id: 'a', artwork_size_id: '12' }).sizeId, 12);
      assert.equal(ok({ artwork_id: 'a', artwork_size_id: 12 }).sizeId, 12);
    });

    it('B5: artwork_id is required and trimmed', () => {
      for (const body of [{}, null, undefined, { artwork_id: '' }, { artwork_id: '   ' }]) {
        const r = ok(body);
        assert.equal(r.ok, false);
        assert.equal(r.error, 'artwork_id is required');
      }
      assert.equal(ok({ artwork_id: '  abc  ' }).artworkId, 'abc');
    });

    it('B6: direct-API style payloads that skip the UI are still stopped by the DB layer', async () => {
      // Payload a script might POST: valid shape, but a sized artwork with no size.
      const parsed = parseShipmentItemInput({ artwork_id: sizedId, quantity: 1 });
      assert.equal(parsed.ok, true, 'shape is valid — the size rule is enforced from the DB');
      const before = await counts(shipment.id, allArtworkIds);
      await assert.rejects(
        db.validateShipmentItemTarget(parsed.artworkId, parsed.sizeId),
        { code: 'SIZE_REQUIRED' }
      );
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: parsed.artworkId, artwork_size_id: parsed.sizeId, quantity: parsed.qty }, 'x'),
        { code: 'SIZE_REQUIRED' }
      );
      assert.deepEqual(await counts(shipment.id, allArtworkIds), before);

      // Unsized artwork + a stray size id.
      const parsed2 = parseShipmentItemInput({ artwork_id: unsizedSkuId, artwork_size_id: foreignSize });
      assert.equal(parsed2.ok, true);
      await assert.rejects(
        db.addShipmentItemAdmin(shipment.id, { artwork_id: parsed2.artworkId, artwork_size_id: parsed2.sizeId, quantity: parsed2.qty }, 'x'),
        { code: 'SIZE_NOT_APPLICABLE' }
      );
    });
  });

  // ── C. Manifest query ───────────────────────────────────────────────────────

  describe('C — shipment manifest', () => {
    let manifestShipment;

    before(async () => {
      manifestShipment = await createShipment('MANIFEST');
      await db.addShipmentItemAdmin(manifestShipment.id, { artwork_id: sizedId, artwork_size_id: sizeLarge, quantity: 1, notes: 'fragile' }, 'cp1-admin');
      await db.addShipmentItemAdmin(manifestShipment.id, { artwork_id: unsizedNoSkuId, artwork_size_id: null, quantity: 2 }, 'cp1-admin');
      // Legacy shape: a sized artwork recorded earlier with a NULL size (inserted directly,
      // as the pre-CP1 backend would have allowed).
      await query(
        `INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity)
         VALUES ($1, $2, NULL, 1)`,
        [manifestShipment.id, otherSizedId]
      );
    });

    it('C1: returns artwork title, SKU, size label, quantity and notes', async () => {
      const s = await db.getShipmentByIdAdmin(manifestShipment.id);
      const item = s.items.find(i => i.artwork_id === sizedId);
      assert.ok(item);
      assert.equal(item.artwork_title, `${PREFIX} Sized`);
      assert.equal(item.artwork_sku, `${PREFIX}-SKU-S`);
      assert.equal(item.size_label, `${PREFIX} Large 24x36`);
      assert.equal(item.artwork_size_id, sizeLarge);
      assert.equal(item.artwork_has_sizes, true);
      assert.equal(item.quantity, 1);
      assert.equal(item.notes, 'fragile');
    });

    it('C2: NULL size and NULL SKU are handled (unsized artwork without a SKU)', async () => {
      const s = await db.getShipmentByIdAdmin(manifestShipment.id);
      const item = s.items.find(i => i.artwork_id === unsizedNoSkuId);
      assert.ok(item);
      assert.equal(item.artwork_sku, null);
      assert.equal(item.size_label, null);
      assert.equal(item.artwork_size_id, null);
      assert.equal(item.artwork_has_sizes, false);
      assert.equal(item.quantity, 2);
      assert.equal(item.notes, null);
    });

    it('C3: legacy NULL-size row on a sized artwork still loads and is distinguishable', async () => {
      const s = await db.getShipmentByIdAdmin(manifestShipment.id);
      const item = s.items.find(i => i.artwork_id === otherSizedId);
      assert.ok(item);
      assert.equal(item.size_label, null);
      assert.equal(item.artwork_size_id, null);
      assert.equal(item.artwork_has_sizes, true, 'lets the UI show "Not specified" instead of "Not applicable"');
    });

    it('C4: item order is stable (by item id) and no item is duplicated by the joins', async () => {
      const s = await db.getShipmentByIdAdmin(manifestShipment.id);
      assert.equal(s.items.length, 3);
      const ids = s.items.map(i => i.id);
      assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    });

    it('C5: every pre-existing shipment in the local DB still loads', async () => {
      const all = await query('SELECT id FROM shipments ORDER BY id');
      assert.ok(all.length > 0);
      for (const { id } of all) {
        const s = await db.getShipmentByIdAdmin(id);
        assert.ok(s, `shipment ${id} should load`);
        assert.ok(Array.isArray(s.items));
        for (const item of s.items) {
          assert.ok('artwork_title' in item && 'artwork_sku' in item && 'size_label' in item && 'artwork_has_sizes' in item);
        }
      }
    });
  });

  // ── D. Lightweight artwork options ──────────────────────────────────────────

  describe('D — artwork options (selector data)', () => {
    const mine = (rows) => rows.filter(r => r.id.startsWith(PREFIX));

    it('D1: default excludes ARCHIVED and SOLD artworks', async () => {
      const rows = mine(await db.getShipmentArtworkOptionsAdmin());
      const ids = rows.map(r => r.id);
      assert.ok(ids.includes(sizedId));
      assert.ok(ids.includes(unsizedSkuId));
      assert.ok(ids.includes(unsizedNoSkuId));
      assert.ok(!ids.includes(archivedId));
      assert.ok(!ids.includes(soldId));
    });

    it('D2: includeAll adds ARCHIVED and SOLD artworks', async () => {
      const ids = mine(await db.getShipmentArtworkOptionsAdmin({ includeAll: true })).map(r => r.id);
      assert.ok(ids.includes(archivedId));
      assert.ok(ids.includes(soldId));
    });

    it('D3: exposes only id/title/sku/status/sizes — nothing unrelated', async () => {
      const rows = mine(await db.getShipmentArtworkOptionsAdmin());
      for (const r of rows) {
        assert.deepEqual(Object.keys(r).sort(), ['id', 'sizes', 'sku', 'status', 'title']);
        for (const s of r.sizes) {
          assert.deepEqual(Object.keys(s).sort(), ['id', 'size_label']);
        }
      }
    });

    it('D4: sizes belong to their artwork, carry labels, and are ordered by price', async () => {
      const rows = mine(await db.getShipmentArtworkOptionsAdmin());
      const sized = rows.find(r => r.id === sizedId);
      assert.deepEqual(sized.sizes, [
        { id: sizeSmall, size_label: `${PREFIX} Small 12x16` },
        { id: sizeLarge, size_label: `${PREFIX} Large 24x36` },
      ]);
      const other = rows.find(r => r.id === otherSizedId);
      assert.deepEqual(other.sizes, [{ id: foreignSize, size_label: `${PREFIX} Foreign 8x10` }]);
    });

    it('D5: unsized artworks have an empty sizes array; NULL SKU is returned as null', async () => {
      const rows = mine(await db.getShipmentArtworkOptionsAdmin());
      const noSku = rows.find(r => r.id === unsizedNoSkuId);
      assert.deepEqual(noSku.sizes, []);
      assert.equal(noSku.sku, null);
      const withSku = rows.find(r => r.id === unsizedSkuId);
      assert.equal(withSku.sku, `${PREFIX}-SKU-U`);
    });

    it('D6: options are read-only — no artwork status changed', async () => {
      await db.getShipmentArtworkOptionsAdmin({ includeAll: true });
      const rows = await query('SELECT id, status FROM artworks WHERE id = ANY($1)', [[archivedId, soldId, sizedId]]);
      const byId = Object.fromEntries(rows.map(r => [r.id, r.status]));
      assert.equal(byId[archivedId], 'ARCHIVED');
      assert.equal(byId[soldId], 'SOLD');
      assert.equal(byId[sizedId], 'IN_STOCK');
    });
  });

  // ── E. Draft item deletion — characterisation (must not be worsened) ────────

  describe('E — draft item removal behaviour is unchanged', () => {
    it('E1: removal deletes the PENDING_SHIPMENT PI rows; CREATED movements remain with NULL physical_inventory_id', async () => {
      const ship = await createShipment('REMOVE');
      const added = await db.addShipmentItemAdmin(
        ship.id, { artwork_id: sizedId, artwork_size_id: sizeSmall, quantity: 2 }, 'cp1-admin');
      const piIds = added.physicalInventoryRows.map(p => p.id);

      const result = await db.removeShipmentItemAdmin(ship.id, added.shipmentItem.id);
      assert.deepEqual(result, { deleted: true });

      const pis = await query('SELECT id FROM physical_inventory WHERE id = ANY($1)', [piIds]);
      assert.equal(pis.length, 0);

      // Pre-existing audit-traceability gap (documented for Checkpoint 2): the CREATED
      // movements survive but are orphaned (physical_inventory_id NULL).
      const orphans = await query(
        `SELECT * FROM inventory_movements
         WHERE artwork_id = $1 AND reference_id = $2 AND movement_type = 'CREATED'`,
        [sizedId, String(ship.id)]
      );
      assert.equal(orphans.length, 2);
      for (const m of orphans) assert.equal(m.physical_inventory_id, null);
    });
  });
});
