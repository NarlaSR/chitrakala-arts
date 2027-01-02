'use strict';
// ARCH-INV-10 Checkpoint 2 — inventory movement history filters and availability warnings.
// Uses Node 22 built-in test runner (node:test + node:assert).
// Run with: node --test server/tests/arch_inv10_cp2_history_and_alerts.test.js
//
// What this covers: the data layer (dbQueries.js), the pure classifier
// (inventoryAvailability.js), the pure query-string parser (inventoryMovementFilters.js), and a
// static check that the new/extended routes are registered behind authenticateToken.
// What it does NOT cover: live HTTP behaviour (no server is started).
//
// ── Isolation ────────────────────────────────────────────────────────────────
// Runs against the LOCAL dev database (DATABASE_URL from server/.env), which also holds
// pre-existing development records. To make sure those can never be damaged:
//   1. A guard refuses to run unless the DB host is a loopback address.
//   2. Every row this suite writes is synthetic and identifiable (ids / references prefixed
//      TEST-ARCH-INV10-CP2-<run>, orders use cp2-test@test.invalid); cleanup deletes strictly by
//      that prefix.
//   3. before() fingerprints ALL non-fixture rows of the inventory-related tables; after() — once
//      cleanup has run — recomputes the fingerprint and FAILS THE SUITE if anything pre-existing
//      changed (including leftover fixture rows).
// The alert queries are global (they look at every public IN_STOCK artwork), so assertions only
// ever target fixture artworks and never depend on pre-existing data.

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
const { classifyAvailability } = require('../inventoryAvailability');
const { parseMovementFilters, MAX_MOVEMENT_LIMIT } = require('../inventoryMovementFilters');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const query = async (sql, params = []) => (await pool.query(sql, params)).rows;

const RUN = Date.now().toString(36); // short: artworks.id is VARCHAR(50)
const PREFIX = `TEST-ARCH-INV10-CP2-${RUN}`;
const LIKE = `${PREFIX}%`;
const TEST_EMAIL = 'cp2-test@test.invalid';

// ── fingerprint of everything that is NOT ours ───────────────────────────────

async function fingerprint() {
  const parts = {
    artworks: ['SELECT id, status, show_on_website, quantity, sku FROM artworks WHERE id NOT LIKE $1', 'id'],
    artwork_sizes: ['SELECT id, artwork_id, size_label FROM artwork_sizes WHERE artwork_id NOT LIKE $1', 'id'],
    shipments: ['SELECT id, reference_number, status FROM shipments WHERE reference_number NOT LIKE $1', 'id'],
    shipment_items: ['SELECT id, shipment_id, artwork_id, artwork_size_id, quantity FROM shipment_items WHERE artwork_id NOT LIKE $1', 'id'],
    physical_inventory: ['SELECT id, artwork_id, artwork_size_id, status, shipment_id FROM physical_inventory WHERE artwork_id NOT LIKE $1', 'id'],
    inventory_movements: ['SELECT id, physical_inventory_id, artwork_id, movement_type, created_at FROM inventory_movements WHERE artwork_id NOT LIKE $1', 'id'],
    order_requests: ["SELECT id, status FROM order_requests WHERE customer_email <> '" + TEST_EMAIL + "' AND $1::text IS NOT NULL", 'id'],
    order_request_items: ['SELECT id, order_request_id, artwork_id, physical_inventory_id FROM order_request_items WHERE artwork_id NOT LIKE $1', 'id'],
  };
  const out = {};
  for (const [table, [sql, orderBy]] of Object.entries(parts)) {
    const rows = await query(
      `SELECT COUNT(*)::int AS n, md5(COALESCE(string_agg(t::text, '|' ORDER BY t.${orderBy}), '')) AS h FROM (${sql}) t`,
      [LIKE]
    );
    out[table] = rows[0];
  }
  return out;
}

// ── fixture helpers ──────────────────────────────────────────────────────────

const artworkIds = [];
const shipmentIds = [];

const mustBeFixture = (id) => {
  if (!String(id).startsWith(PREFIX)) throw new Error(`refusing to touch non-fixture id ${id}`);
  return id;
};

async function artwork(suffix, { status = 'IN_STOCK', show = true, sku = null, title } = {}) {
  const id = `${PREFIX}-${suffix}`;
  await query(
    `INSERT INTO artworks (id, title, category, status, show_on_website, sku, created_at, updated_at)
     VALUES ($1, $2, 'test', $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [id, title || `CP2 ${suffix}`, status, show, sku]
  );
  artworkIds.push(id);
  return id;
}

async function size(artworkId, label, price = 100) {
  const rows = await query(
    `INSERT INTO artwork_sizes (artwork_id, size_label, price, created_at)
     VALUES ($1, $2, $3, CURRENT_TIMESTAMP) RETURNING id`,
    [mustBeFixture(artworkId), label, price]
  );
  return rows[0].id;
}

async function pi(artworkId, sizeId, status = 'AVAILABLE') {
  const rows = await query(
    `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at)
     VALUES ($1, $2, $3, 'cp2-test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING id`,
    [mustBeFixture(artworkId), sizeId, status]
  );
  return rows[0].id;
}

async function shipment(suffix) {
  const s = await db.createShipmentAdmin({ reference_number: `${PREFIX}-${suffix}`, status: 'DRAFT' });
  shipmentIds.push(s.id);
  return s;
}

async function confirmedOrder() {
  const rows = await query(
    `INSERT INTO order_requests (customer_name, customer_email, status, created_at, updated_at)
     VALUES ('CP2 Test', $1, 'CONFIRMED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
    [TEST_EMAIL]
  );
  return rows[0];
}

async function orderItem(orderId, artworkId, sizeId = null) {
  const rows = await query(
    `INSERT INTO order_request_items
       (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_availability, created_at)
     VALUES ($1, $2, $3, 1, 'CP2 Test', 'IN_STOCK', CURRENT_TIMESTAMP) RETURNING *`,
    [orderId, mustBeFixture(artworkId), sizeId]
  );
  return rows[0];
}

// Raw movement insert with an explicit New York time (history fixtures, incl. NULL-PI orphans), stored as the session's
// clock time, as the application stores it. In a UTC session the late-evening rows fall on the next UTC day.
async function movement({ piId = null, artworkId, type = 'CREATED', refType = 'shipment', refId = null, at, notes = null, by = 'cp2-test' }) {
  const rows = await query(
    `INSERT INTO inventory_movements
       (physical_inventory_id, artwork_id, movement_type, quantity_change, reference_type, reference_id, notes, created_by, created_at)
     VALUES ($1, $2, $3, 0, $4, $5, $6, $7, COALESCE(($8::timestamp AT TIME ZONE 'America/New_York')::timestamp, CURRENT_TIMESTAMP)) RETURNING *`,
    [piId, mustBeFixture(artworkId), type, refType, refId, notes, by, at || null]
  );
  return rows[0];
}

const findAlert = (res, id) => [...res.depleted, ...res.untracked].find(a => a.artwork_id === id);
const tierOf = (res, id) => findAlert(res, id)?.tier || null;

// ── suite ────────────────────────────────────────────────────────────────────

describe('ARCH-INV-10 CP2 — movement history and availability warnings', () => {
  let before_fp;

  before(async () => {
    const [{ current_database: dbName }] = await query('SELECT current_database()');
    console.log(`# CP2 tests target database: ${dbName} (loopback); fixture prefix ${PREFIX}`);
    before_fp = await fingerprint();
  });

  after(async () => {
    let fingerprintError = null;
    try {
      // strictly fixture-scoped cleanup
      await query('DELETE FROM inventory_movements WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM order_requests WHERE customer_email = $1', [TEST_EMAIL]);
      await query('DELETE FROM physical_inventory WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM shipment_items WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM shipments WHERE reference_number LIKE $1', [LIKE]);
      await query('DELETE FROM artwork_sizes WHERE artwork_id LIKE $1', [LIKE]);
      await query('DELETE FROM artworks WHERE id LIKE $1', [LIKE]);

      const after_fp = await fingerprint();
      try {
        assert.deepEqual(after_fp, before_fp, 'pre-existing local records changed during the CP2 suite');
      } catch (e) { fingerprintError = e; }

      const leftovers = await query(
        `SELECT (SELECT COUNT(*) FROM artworks WHERE id LIKE $1)::int AS artworks,
                (SELECT COUNT(*) FROM shipments WHERE reference_number LIKE $1)::int AS shipments,
                (SELECT COUNT(*) FROM physical_inventory WHERE artwork_id LIKE $1)::int AS pi,
                (SELECT COUNT(*) FROM inventory_movements WHERE artwork_id LIKE $1)::int AS movements,
                (SELECT COUNT(*) FROM order_requests WHERE customer_email = $2)::int AS orders`,
        [LIKE, TEST_EMAIL]
      );
      console.log('# CP2 fixture leftovers after cleanup:', JSON.stringify(leftovers[0]));
      for (const v of Object.values(leftovers[0])) {
        if (v !== 0 && !fingerprintError) fingerprintError = new Error('fixture rows left behind: ' + JSON.stringify(leftovers[0]));
      }
    } finally {
      await pool.end();
    }
    if (fingerprintError) throw fingerprintError;
  });

  // ── A. Movement filter parsing (pure) ──────────────────────────────────────

  describe('A — movement filter parsing', () => {
    it('A1: no parameters = legacy behaviour (newest 500, no filters)', () => {
      const r = parseMovementFilters({});
      assert.equal(r.ok, true);
      assert.deepEqual(r.filters, {
        physicalInventoryId: null, artworkId: null, movementType: null,
        dateFrom: null, dateTo: null, limit: 500, offset: 0,
      });
    });

    it('A2: valid filters are parsed; blank values are ignored', () => {
      const r = parseMovementFilters({
        physical_inventory_id: '12', artwork_id: ' art-1 ', movement_type: 'sold',
        date_from: '2026-01-31', date_to: '2026-02-01', limit: '50', offset: '100', extra: 'x',
      });
      assert.equal(r.ok, true);
      assert.deepEqual(r.filters, {
        physicalInventoryId: 12, artworkId: 'art-1', movementType: 'SOLD',
        dateFrom: '2026-01-31', dateTo: '2026-02-01', limit: 50, offset: 100,
      });
      assert.equal(parseMovementFilters({ artwork_id: '', movement_type: '  ', date_from: '' }).ok, true);
    });

    it('A3: invalid values are rejected with a clear error', () => {
      const bad = [
        { physical_inventory_id: '0' }, { physical_inventory_id: 'abc' }, { physical_inventory_id: '1.5' },
        { movement_type: 'NOT_A_TYPE' },
        { date_from: '2026-13-01' }, { date_from: '2026-02-30' }, { date_from: 'yesterday' }, { date_to: '26-01-01' },
        { date_from: '2026-03-02', date_to: '2026-03-01' },
        { limit: '0' }, { limit: String(MAX_MOVEMENT_LIMIT + 1) }, { limit: 'x' },
        { offset: '-1' }, { offset: '1.2' },
      ];
      for (const q of bad) {
        const r = parseMovementFilters(q);
        assert.equal(r.ok, false, `expected rejection for ${JSON.stringify(q)}`);
        assert.ok(r.error && r.error.length > 5);
      }
    });

    it('A4: repeated query parameters (arrays) use the first value', () => {
      const r = parseMovementFilters({ artwork_id: ['a', 'b'], movement_type: ['RESERVED', 'SOLD'] });
      assert.equal(r.filters.artworkId, 'a');
      assert.equal(r.filters.movementType, 'RESERVED');
    });
  });

  // ── B. Movement history (database) ─────────────────────────────────────────

  describe('B — movement history', () => {
    let artA, artB, artC, ship, shipItemResult, piA;
    let orphans;

    before(async () => {
      artA = await artwork('MOV-A', { sku: `${PREFIX}-SKU-A`, title: `${PREFIX} Movement A` });
      artB = await artwork('MOV-B', { title: `${PREFIX} Movement B` });
      artC = await artwork('MOV-C', { title: `${PREFIX} Movement C (history only)` });
      const sizeA = await size(artA, `${PREFIX} 12x16`);
      ship = await shipment('MOV-SHIP');

      // Real code path: item add (CREATED movements) then a status change.
      shipItemResult = await db.addShipmentItemAdmin(
        ship.id, { artwork_id: artA, artwork_size_id: sizeA, quantity: 2 }, 'cp2-admin');
      piA = shipItemResult.physicalInventoryRows[0].id;
      await db.addShipmentItemAdmin(ship.id, { artwork_id: artB, artwork_size_id: null, quantity: 1 }, 'cp2-admin');

      // Historical orphan movements (NULL physical_inventory_id) for artwork C, all in year 2001
      // so they are far older than anything else in the local database.
      orphans = [];
      for (const at of ['2001-03-05 23:59:59', '2001-03-06 00:00:00', '2001-03-06 23:59:59', '2001-03-07 00:00:00']) {
        orphans.push(await movement({ artworkId: artC, refId: String(ship.id), at, notes: `orphan ${at}` }));
      }
      // Same-timestamp pair to check the id tie-break.
      orphans.push(await movement({ artworkId: artC, type: 'ARCHIVED', refId: String(ship.id), at: '2001-04-01 12:00:00' }));
      orphans.push(await movement({ artworkId: artC, type: 'DAMAGED', refId: String(ship.id), at: '2001-04-01 12:00:00' }));
    });

    it('B1: filter by artwork returns only that artwork\'s movements, with title and SKU', async () => {
      const rows = await db.getInventoryMovementsAdmin({ artworkId: artA });
      assert.ok(rows.length >= 2);
      for (const r of rows) {
        assert.equal(r.artwork_id, artA);
        assert.equal(r.artwork_title, `${PREFIX} Movement A`);
        assert.equal(r.artwork_sku, `${PREFIX}-SKU-A`);
      }
    });

    it('B2: filter by movement type', async () => {
      const created = await db.getInventoryMovementsAdmin({ artworkId: artA, movementType: 'CREATED' });
      assert.equal(created.length, 2);
      assert.ok(created.every(r => r.movement_type === 'CREATED'));
      const none = await db.getInventoryMovementsAdmin({ artworkId: artA, movementType: 'SOLD' });
      assert.equal(none.length, 0);
    });

    it('B3: filter by physical inventory id, and size label / unit link are resolved', async () => {
      const rows = await db.getInventoryMovementsAdmin({ physicalInventoryId: piA });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].physical_inventory_id, piA);
      assert.equal(rows[0].physical_inventory_linked, true);
      assert.equal(rows[0].physical_inventory_status, 'PENDING_SHIPMENT');
      assert.equal(rows[0].size_label, `${PREFIX} 12x16`);
    });

    it('B4: shipment references are human-readable', async () => {
      const [row] = await db.getInventoryMovementsAdmin({ physicalInventoryId: piA });
      assert.equal(row.reference_type, 'shipment');
      assert.equal(row.shipment_id, ship.id);
      assert.equal(row.shipment_reference, `${PREFIX}-MOV-SHIP`);
      assert.equal(row.created_by, 'cp2-admin');
      assert.equal(row.quantity_change, 1);
    });

    it('B5: date range is inclusive of both days and excludes neighbours', async () => {
      const rows = await db.getInventoryMovementsAdmin({ artworkId: artC, dateFrom: '2001-03-06', dateTo: '2001-03-06' });
      const notes = rows.map(r => r.notes).sort();
      assert.deepEqual(notes, ['orphan 2001-03-06 00:00:00', 'orphan 2001-03-06 23:59:59']);
      // open-ended ranges
      const fromOnly = await db.getInventoryMovementsAdmin({ artworkId: artC, dateFrom: '2001-03-07' });
      assert.equal(fromOnly.length, 3); // 03-07 00:00 + the two 04-01 rows
      const toOnly = await db.getInventoryMovementsAdmin({ artworkId: artC, dateTo: '2001-03-05' });
      assert.equal(toOnly.length, 1);
    });

    it('B6: movements with NULL physical_inventory_id remain visible and are not given an invented identity', async () => {
      const rows = await db.getInventoryMovementsAdmin({ artworkId: artC });
      assert.equal(rows.length, orphans.length);
      for (const r of rows) {
        assert.equal(r.physical_inventory_id, null);
        assert.equal(r.physical_inventory_linked, false);
        assert.equal(r.physical_inventory_status, null, 'no unit status may be invented');
        assert.equal(r.size_label, null, 'size is unknown for an orphan — must not be guessed');
        // what IS recorded is preserved
        assert.equal(r.artwork_title, `${PREFIX} Movement C (history only)`);
        assert.equal(r.reference_type, 'shipment');
        assert.equal(r.shipment_id, ship.id);
        assert.equal(r.shipment_reference, `${PREFIX}-MOV-SHIP`);
      }
    });

    it('B7: filtering happens BEFORE the limit (older matching rows are not crowded out by newer ones)', async () => {
      // Unfiltered newest-2 are (by construction) newer than year 2001, so none belong to artwork C.
      const newest = await db.getInventoryMovementsAdmin({ limit: 2 });
      assert.equal(newest.length, 2);
      assert.ok(newest.every(r => r.artwork_id !== artC));

      // Filtered with the same limit: the 2 newest of C's rows, not an empty/odd page.
      const page1 = await db.getInventoryMovementsAdmin({ artworkId: artC, limit: 2 });
      assert.equal(page1.length, 2);
      assert.ok(page1.every(r => r.artwork_id === artC));

      // Paging through the filtered set yields every row exactly once.
      const seen = new Set();
      for (let offset = 0; offset < 20; offset += 2) {
        const page = await db.getInventoryMovementsAdmin({ artworkId: artC, limit: 2, offset });
        if (page.length === 0) break;
        page.forEach(r => seen.add(r.id));
      }
      assert.deepEqual([...seen].sort((a, b) => a - b), orphans.map(o => o.id).sort((a, b) => a - b));
    });

    it('B8: newest first, with id as a stable tie-break for equal timestamps', async () => {
      const rows = await db.getInventoryMovementsAdmin({ artworkId: artC });
      for (let i = 1; i < rows.length; i++) {
        const prev = rows[i - 1];
        const cur = rows[i];
        assert.ok(new Date(prev.created_at) >= new Date(cur.created_at));
        if (+new Date(prev.created_at) === +new Date(cur.created_at)) assert.ok(prev.id > cur.id);
      }
      const apr = rows.filter(r => new Date(r.created_at).getUTCMonth() === 3);
      assert.equal(apr.length, 2);
      assert.ok(apr[0].id > apr[1].id);
    });

    it('B9: order references resolve; free-text and out-of-range reference ids never break the query', async () => {
      const order = await confirmedOrder();
      const artO = await artwork('MOV-ORD');
      const piO = await pi(artO, null, 'AVAILABLE');
      const item = await orderItem(order.id, artO);
      await db.reservePhysicalInventoryForOrderItem(order.id, item.id, piO, 'cp2-admin');

      const rows = await db.getInventoryMovementsAdmin({ artworkId: artO });
      const reserved = rows.find(r => r.movement_type === 'RESERVED');
      assert.ok(reserved);
      assert.equal(reserved.reference_type, 'order_request');
      assert.equal(reserved.order_request_id, order.id);
      assert.equal(reserved.order_request_status, 'CONFIRMED');

      await movement({ artworkId: artO, refType: 'manual', refId: 'not-a-number-123', at: '2001-05-01 00:00:00' });
      await movement({ artworkId: artO, refType: 'shipment', refId: '99999999999', at: '2001-05-02 00:00:00' });
      await movement({ artworkId: artO, refType: 'order_request', refId: '987654321', at: '2001-05-03 00:00:00' });
      const all = await db.getInventoryMovementsAdmin({ artworkId: artO });
      const free = all.find(r => r.reference_id === 'not-a-number-123');
      assert.equal(free.shipment_id, null);
      assert.equal(free.order_request_id, null);
      const missingShip = all.find(r => r.reference_id === '99999999999');
      assert.equal(missingShip.shipment_reference, null);
      const missingOrder = all.find(r => r.reference_id === '987654321');
      assert.equal(missingOrder.order_request_id, null);
    });

    it('B10: backward compatible — legacy numeric argument and no argument still work', async () => {
      const legacy = await db.getInventoryMovementsAdmin(piA);
      assert.equal(legacy.length, 1);
      assert.equal(legacy[0].physical_inventory_id, piA);
      const all = await db.getInventoryMovementsAdmin();
      assert.ok(Array.isArray(all) && all.length > 0 && all.length <= 500);
      // original columns are still present alongside the additions
      for (const k of ['id', 'physical_inventory_id', 'artwork_id', 'artwork_title', 'movement_type',
        'quantity_change', 'reference_type', 'reference_id', 'notes', 'created_at', 'created_by']) {
        assert.ok(k in all[0], `missing legacy column ${k}`);
      }
    });

    it('B11: reading history is read-only (append-only table unchanged)', async () => {
      const [{ n: before_n }] = await query('SELECT COUNT(*)::int AS n FROM inventory_movements');
      await db.getInventoryMovementsAdmin({ artworkId: artC });
      await db.getInventoryMovementsAdmin({ dateFrom: '2001-01-01', dateTo: '2001-12-31' });
      const [{ n: after_n }] = await query('SELECT COUNT(*)::int AS n FROM inventory_movements');
      assert.equal(after_n, before_n);
    });

    it('B12: the historical context survives removal of a draft shipment item (existing behaviour)', async () => {
      const artD = await artwork('MOV-REMOVED');
      const ship2 = await shipment('MOV-REMOVE');
      const added = await db.addShipmentItemAdmin(ship2.id, { artwork_id: artD, artwork_size_id: null, quantity: 1 }, 'cp2-admin');
      await db.removeShipmentItemAdmin(ship2.id, added.shipmentItem.id);

      const rows = await db.getInventoryMovementsAdmin({ artworkId: artD });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].movement_type, 'CREATED');
      assert.equal(rows[0].physical_inventory_id, null);
      assert.equal(rows[0].physical_inventory_linked, false);
      assert.equal(rows[0].shipment_reference, `${PREFIX}-MOV-REMOVE`);
    });
  });

  // ── C. Availability classification (pure) ──────────────────────────────────

  describe('C — availability classification (pure)', () => {
    const art = (id, extra = {}) => ({ id, title: id, sku: null, status: 'IN_STOCK', ...extra });
    const c = (artworks, { sizes = [], piCounts = [], movementCounts = [] } = {}) =>
      classifyAvailability({ artworks, sizes, piCounts, movementCounts });

    it('C1: available stock means no warning', () => {
      const r = c([art('a')], { piCounts: [{ artwork_id: 'a', artwork_size_id: null, status: 'AVAILABLE', n: 1 }] });
      assert.deepEqual(r.summary, { depleted_count: 0, untracked_count: 0, partly_available_count: 0, none_available_count: 0 });
    });

    it('C2: causes — reserved / sold / damaged / archived / inbound / history only', () => {
      const cases = [
        ['RESERVED', 'ALL_RESERVED'], ['SOLD', 'SOLD_OUT'], ['DAMAGED', 'DAMAGED'], ['ARCHIVED', 'ARCHIVED'],
        ['IN_TRANSIT', 'INBOUND_ONLY'], ['PENDING_SHIPMENT', 'INBOUND_ONLY'], ['INSPECTED', 'INBOUND_ONLY'],
      ];
      for (const [status, cause] of cases) {
        const r = c([art('a')], { piCounts: [{ artwork_id: 'a', artwork_size_id: null, status, n: 1 }] });
        assert.equal(r.depleted.length, 1, status);
        assert.equal(r.depleted[0].likely_cause, cause, status);
      }
      const h = c([art('a')], { movementCounts: [{ artwork_id: 'a', n: 3 }] });
      assert.equal(h.depleted[0].likely_cause, 'HISTORY_ONLY');
    });

    it('C3: no PI and no movements = UNTRACKED (informational), never DEPLETED', () => {
      const r = c([art('a')]);
      assert.equal(r.untracked.length, 1);
      assert.equal(r.depleted.length, 0);
      assert.equal(r.untracked[0].likely_cause, 'NO_TRACKING');
    });

    it('C4: per-size counts — stock of one size does not cover another', () => {
      const sizes = [{ id: 1, artwork_id: 'a', size_label: 'S' }, { id: 2, artwork_id: 'a', size_label: 'L' }];
      const r = c([art('a')], {
        sizes,
        piCounts: [
          { artwork_id: 'a', artwork_size_id: 1, status: 'AVAILABLE', n: 4 },
          { artwork_id: 'a', artwork_size_id: 2, status: 'SOLD', n: 1 },
        ],
      });
      assert.equal(r.depleted.length, 1);
      const item = r.depleted[0];
      assert.equal(item.has_sizes, true);
      assert.deepEqual(item.sizes.map(s => [s.size_label, s.tier, s.available]), [['S', 'OK', 4], ['L', 'DEPLETED', 0]]);
      assert.equal(item.sizes[1].likely_cause, 'SOLD_OUT');
      assert.equal(item.available_total, 4, 'artwork total stays honest but is not what decides the tier');
    });

    it('C5: sized artwork, one size untracked and the rest fine = UNTRACKED overall; depleted beats untracked', () => {
      const sizes = [{ id: 1, artwork_id: 'a', size_label: 'S' }, { id: 2, artwork_id: 'a', size_label: 'L' }];
      const onlyS = c([art('a')], { sizes, piCounts: [{ artwork_id: 'a', artwork_size_id: 1, status: 'AVAILABLE', n: 1 }] });
      assert.equal(onlyS.untracked.length, 1);
      assert.equal(onlyS.untracked[0].sizes.find(s => s.size_label === 'L').tier, 'UNTRACKED');

      const mixed = c([art('a')], {
        sizes,
        piCounts: [{ artwork_id: 'a', artwork_size_id: 1, status: 'SOLD', n: 1 }], // S depleted, L untracked
      });
      assert.equal(mixed.depleted.length, 1);
      assert.equal(mixed.untracked.length, 0);
    });

    it('C6: units recorded without a size on a sized artwork are surfaced, not counted for any size', () => {
      const sizes = [{ id: 1, artwork_id: 'a', size_label: 'S' }];
      const r = c([art('a')], { sizes, piCounts: [{ artwork_id: 'a', artwork_size_id: null, status: 'AVAILABLE', n: 2 }] });
      // The artwork HAS inventory records, so it is not "never tracked": it is action required (nothing can be offered).
      assert.equal(r.untracked.length, 0);
      assert.equal(r.depleted.length, 1);
      assert.deepEqual(r.depleted[0].unspecified_size_units, { total: 2, available: 2 });
      assert.equal(r.depleted[0].sizes[0].tier, 'UNTRACKED');
      assert.equal(r.depleted[0].issue, 'UNSIZED_STOCK_ONLY');
      assert.equal(r.depleted[0].public_state, 'NONE');
      assert.equal(r.depleted[0].eligible_available_total, 0);
      assert.equal(r.depleted[0].available_total, 2, 'raw AVAILABLE count stays visible, but it is not eligible');
    });

    it('C6b: size-aware public state — an artwork with a size in stock is partly available, never "no available units"', () => {
      const sizes = [
        { id: 1, artwork_id: 'a', size_label: 'Small' }, { id: 2, artwork_id: 'a', size_label: 'Medium' },
        { id: 3, artwork_id: 'a', size_label: 'Large' }, { id: 4, artwork_id: 'a', size_label: 'XL' },
      ];
      const r = c([art('a')], {
        sizes,
        piCounts: [
          { artwork_id: 'a', artwork_size_id: 1, status: 'AVAILABLE', n: 2 },
          { artwork_id: 'a', artwork_size_id: 2, status: 'AVAILABLE', n: 1 },
          { artwork_id: 'a', artwork_size_id: 3, status: 'DAMAGED', n: 1 },
        ],
      });
      const item = r.depleted[0];
      assert.equal(item.public_state, 'SOME_SIZES');
      assert.equal(item.issue, 'SOME_SIZES_UNAVAILABLE');
      assert.equal(item.eligible_available_total, 3);
      assert.deepEqual(item.sizes_summary, { total: 4, available: 2, unavailable: 1, untracked: 1 });
      assert.deepEqual(r.summary, { depleted_count: 1, untracked_count: 0, partly_available_count: 1, none_available_count: 0 });
    });

    it('C6c: an artwork with nothing eligible is NONE; the summary splits partly/none', () => {
      const sizes = [{ id: 1, artwork_id: 'a', size_label: 'S' }, { id: 2, artwork_id: 'b', size_label: 'S' }];
      const r = c([art('a'), art('b')], {
        sizes,
        piCounts: [
          { artwork_id: 'a', artwork_size_id: 1, status: 'SOLD', n: 1 },
          { artwork_id: 'b', artwork_size_id: 2, status: 'AVAILABLE', n: 1 },
          { artwork_id: 'b', artwork_size_id: null, status: 'SOLD', n: 1 },
        ],
      });
      assert.equal(r.depleted.length, 1);
      assert.equal(r.depleted[0].artwork_id, 'a');
      assert.equal(r.depleted[0].public_state, 'NONE');
      assert.equal(r.depleted[0].issue, 'NO_AVAILABLE_UNITS');
      assert.equal(r.summary.none_available_count, 1);
      assert.equal(r.summary.partly_available_count, 0);
    });

    it('C6d: D6 — a unit with a size is never eligible for an artwork without sizes', () => {
      const r = c([art('a')], { piCounts: [{ artwork_id: 'a', artwork_size_id: 9, status: 'AVAILABLE', n: 1 }] });
      assert.equal(r.untracked.length, 0);
      assert.equal(r.depleted.length, 1);
      assert.equal(r.depleted[0].eligible_available_total, 0);
      assert.equal(r.depleted[0].likely_cause, 'SIZED_UNITS_ONLY');
    });

    it('C7: unknown PI statuses are ignored and ordering is by title', () => {
      const r = c([art('b', { title: 'Beta' }), art('a', { title: 'alpha' })], {
        piCounts: [{ artwork_id: 'a', artwork_size_id: null, status: 'WEIRD', n: 5 }],
      });
      assert.deepEqual(r.untracked.map(i => i.title), ['alpha', 'Beta']);
    });
  });

  // ── D. Availability warnings against the database ──────────────────────────

  describe('D — availability warnings (database)', () => {
    const ids = {};
    const orders = {};

    before(async () => {
      ids.ok = await artwork('AL-OK', { sku: `${PREFIX}-OK` });
      await pi(ids.ok, null, 'AVAILABLE');

      ids.reserved = await artwork('AL-RESERVED');
      ids.sold = await artwork('AL-SOLD');
      ids.damaged = await artwork('AL-DAMAGED');
      ids.archived = await artwork('AL-ARCHIVED');
      ids.inbound = await artwork('AL-INBOUND');
      ids.untracked = await artwork('AL-UNTRACKED');
      ids.historyOnly = await artwork('AL-HISTORY');

      ids.mto = await artwork('AL-MTO', { status: 'MADE_TO_ORDER' });
      ids.review = await artwork('AL-REVIEW', { status: 'NEEDS_REVIEW' });
      ids.hidden = await artwork('AL-HIDDEN', { show: false });
      ids.oos = await artwork('AL-OOS', { status: 'OUT_OF_STOCK' });
      // a depleted history on each excluded artwork proves exclusion is about status/visibility, not data
      for (const k of ['mto', 'review', 'hidden', 'oos']) await pi(ids[k], null, 'SOLD');

      ids.sized = await artwork('AL-SIZED');
      orders.sizedS = await size(ids.sized, `${PREFIX} Small`, 100);
      orders.sizedL = await size(ids.sized, `${PREFIX} Large`, 200);
      await pi(ids.sized, orders.sizedS, 'AVAILABLE');
      await pi(ids.sized, orders.sizedL, 'SOLD');

      ids.sizedUntracked = await artwork('AL-SIZED-UNTRACKED');
      const suA = await size(ids.sizedUntracked, `${PREFIX} A`, 100);
      await size(ids.sizedUntracked, `${PREFIX} B`, 200);
      await pi(ids.sizedUntracked, suA, 'AVAILABLE');

      ids.sizedOk = await artwork('AL-SIZED-OK');
      const soA = await size(ids.sizedOk, `${PREFIX} A`, 100);
      const soB = await size(ids.sizedOk, `${PREFIX} B`, 200);
      await pi(ids.sizedOk, soA, 'AVAILABLE');
      await pi(ids.sizedOk, soB, 'AVAILABLE');

      ids.sizedLegacy = await artwork('AL-SIZED-LEGACY');
      await size(ids.sizedLegacy, `${PREFIX} Only`, 100);
      await pi(ids.sizedLegacy, null, 'AVAILABLE');

      ids.piReserved = await pi(ids.reserved, null, 'AVAILABLE');
      ids.piSold = await pi(ids.sold, null, 'AVAILABLE');
      ids.piDamaged = await pi(ids.damaged, null, 'AVAILABLE');
      ids.piArchived = await pi(ids.archived, null, 'AVAILABLE');
      await pi(ids.inbound, null, 'IN_TRANSIT');
      await movement({ artworkId: ids.historyOnly, refId: '1', at: '2001-06-01 00:00:00' });
    });

    it('D1: public IN_STOCK with AVAILABLE inventory is not depleted', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(findAlert(res, ids.ok), undefined);
      assert.equal(findAlert(res, ids.sizedOk), undefined);
    });

    it('D2: last unit reserved => DEPLETED (ALL_RESERVED); releasing the reservation clears the warning', async () => {
      const order = await confirmedOrder();
      const item = await orderItem(order.id, ids.reserved);
      await db.reservePhysicalInventoryForOrderItem(order.id, item.id, ids.piReserved, 'cp2-admin');

      let res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.reserved), 'DEPLETED');
      assert.equal(findAlert(res, ids.reserved).likely_cause, 'ALL_RESERVED');

      await db.releasePhysicalInventoryForOrderItem(order.id, item.id, 'cp2-admin');
      res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(findAlert(res, ids.reserved), undefined, 'warning must clear when AVAILABLE is restored');
    });

    it('D3: last unit sold => DEPLETED (SOLD_OUT), and the artwork itself is NOT modified', async () => {
      const order = await confirmedOrder();
      const item = await orderItem(order.id, ids.sold);
      await db.reservePhysicalInventoryForOrderItem(order.id, item.id, ids.piSold, 'cp2-admin');
      await db.fulfillOrderRequest(order.id, 'cp2-admin');

      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.sold), 'DEPLETED');
      assert.equal(findAlert(res, ids.sold).likely_cause, 'SOLD_OUT');
      const [art] = await query('SELECT status, show_on_website FROM artworks WHERE id = $1', [ids.sold]);
      assert.equal(art.status, 'IN_STOCK');
      assert.equal(art.show_on_website, true);
    });

    it('D4: last unit damaged => DEPLETED (DAMAGED); recovery (Gate 3A D4: re-inspection, documented inspection, then AVAILABLE) clears it', async () => {
      await db.updatePhysicalInventoryStatusAdmin(ids.piDamaged, 'DAMAGED', 'cp2-admin', 'cracked frame');
      let res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.damaged), 'DEPLETED');
      assert.equal(findAlert(res, ids.damaged).likely_cause, 'DAMAGED');

      // Approved D4: no direct DAMAGED -> AVAILABLE; the unit stays unavailable until recovery completes.
      await assert.rejects(
        db.updatePhysicalInventoryStatusAdmin(ids.piDamaged, 'AVAILABLE', 'cp2-admin', null),
        (e) => e.code === 'INVALID_PI_TRANSITION');
      assert.equal(tierOf(await db.getInventoryAvailabilityWarningsAdmin(), ids.damaged), 'DEPLETED');

      await db.updatePhysicalInventoryStatusAdmin(ids.piDamaged, 'INSPECTION_REQUIRED', 'cp2-admin', null);
      await db.updatePhysicalInventoryStatusAdmin(ids.piDamaged, 'INSPECTED', 'cp2-admin', 'frame repaired, re-inspected OK');
      await db.updatePhysicalInventoryStatusAdmin(ids.piDamaged, 'AVAILABLE', 'cp2-admin', null);
      res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(findAlert(res, ids.damaged), undefined);
    });

    it('D5: last unit archived => DEPLETED (ARCHIVED)', async () => {
      await db.updatePhysicalInventoryStatusAdmin(ids.piArchived, 'ARCHIVED', 'cp2-admin', null);
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.archived), 'DEPLETED');
      assert.equal(findAlert(res, ids.archived).likely_cause, 'ARCHIVED');
    });

    it('D6: only inbound units (none AVAILABLE yet) => DEPLETED (INBOUND_ONLY)', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.inbound), 'DEPLETED');
      assert.equal(findAlert(res, ids.inbound).likely_cause, 'INBOUND_ONLY');
    });

    it('D7: never-tracked artwork is UNTRACKED (informational)', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.untracked), 'UNTRACKED');
      assert.ok(res.untracked.some(a => a.artwork_id === ids.untracked));
      assert.ok(!res.depleted.some(a => a.artwork_id === ids.untracked));
    });

    it('D8: previously tracked artwork with no current PI rows is classified from movement history', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(tierOf(res, ids.historyOnly), 'DEPLETED');
      const a = findAlert(res, ids.historyOnly);
      assert.equal(a.likely_cause, 'HISTORY_ONLY');
      assert.deepEqual(a.evidence, { physical_inventory_rows: 0, movement_rows: 1 });
    });

    it('D9: multi-size artwork uses per-size counts', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      const a = findAlert(res, ids.sized);
      assert.equal(a.tier, 'DEPLETED');
      const byLabel = Object.fromEntries(a.sizes.map(s => [s.size_label, s]));
      assert.equal(byLabel[`${PREFIX} Small`].tier, 'OK');
      assert.equal(byLabel[`${PREFIX} Small`].available, 1);
      assert.equal(byLabel[`${PREFIX} Large`].tier, 'DEPLETED');
      assert.equal(byLabel[`${PREFIX} Large`].likely_cause, 'SOLD_OUT');
      // sizes arrive in price order
      assert.deepEqual(a.sizes.map(s => s.size_label), [`${PREFIX} Small`, `${PREFIX} Large`]);

      const su = findAlert(res, ids.sizedUntracked);
      assert.equal(su.tier, 'UNTRACKED');
      assert.equal(su.sizes.find(s => s.size_label === `${PREFIX} B`).tier, 'UNTRACKED');
      assert.equal(su.sizes.find(s => s.size_label === `${PREFIX} A`).tier, 'OK');
    });

    it('D10: units without a size on a sized artwork are reported separately', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      const a = findAlert(res, ids.sizedLegacy);
      assert.equal(a.tier, 'DEPLETED', 'has an inventory record, so it is not "never tracked"');
      assert.equal(a.issue, 'UNSIZED_STOCK_ONLY');
      assert.deepEqual(a.unspecified_size_units, { total: 1, available: 1 });
    });

    it('D10b: whole-screen consistency — a sized artwork stays partly available through reserve, cancel and fulfil, and rows agree', async () => {
      const art = await artwork('AL-PARTIAL', { sku: `${PREFIX}-PART` });
      const sS = await size(art, `${PREFIX} PS`, 100);
      const sM = await size(art, `${PREFIX} PM`, 200);
      const sL = await size(art, `${PREFIX} PL`, 300);
      const s1 = await pi(art, sS, 'AVAILABLE');
      await pi(art, sM, 'AVAILABLE');
      await pi(art, sL, 'DAMAGED');
      const sizeOf = (res, label) => findAlert(res, art).sizes.find(x => x.size_label === `${PREFIX} ${label}`);

      // Small + Medium are In Stock, Large is not: partly available (NOT "no available units").
      let res = await db.getInventoryAvailabilityWarningsAdmin();
      let a = findAlert(res, art);
      assert.equal(a.public_state, 'SOME_SIZES');
      assert.equal(a.issue, 'SOME_SIZES_UNAVAILABLE');
      assert.equal(a.eligible_available_total, 2);
      assert.equal(sizeOf(res, 'PS').tier, 'OK');
      assert.equal(sizeOf(res, 'PM').tier, 'OK');
      assert.equal(sizeOf(res, 'PL').tier, 'DEPLETED');

      // Reserving the only Small unit: Small becomes ALL_RESERVED, Medium still In Stock.
      const order = await confirmedOrder();
      const item = await orderItem(order.id, art, sS);
      await db.reservePhysicalInventoryForOrderItem(order.id, item.id, s1, 'cp2-admin');
      res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(sizeOf(res, 'PS').likely_cause, 'ALL_RESERVED');
      assert.equal(findAlert(res, art).eligible_available_total, 1);
      assert.equal(findAlert(res, art).public_state, 'SOME_SIZES');
      const rows = await db.getPhysicalInventoryAdmin();
      assert.equal(rows.find(r => r.id === s1).status, 'RESERVED');
      assert.equal(rows.find(r => r.id === s1).artwork_has_sizes, true, 'rows carry the D6 eligibility context');
      assert.equal(rows.find(r => r.id === s1).artwork_status, 'IN_STOCK');
      assert.equal(rows.find(r => r.id === s1).artwork_show_on_website, true);

      // Cancelling the request releases the unit: back to partly available with both sizes OK.
      await db.updateOrderRequestStatus(order.id, 'CANCELLED', 'cp2-admin');
      res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(sizeOf(res, 'PS').tier, 'OK');
      assert.equal(findAlert(res, art).eligible_available_total, 2);
      assert.equal((await db.getPhysicalInventoryAdmin()).find(r => r.id === s1).status, 'AVAILABLE');

      // Fulfilling a new request sells the Small unit: Small is SOLD_OUT, Medium unaffected.
      const order2 = await confirmedOrder();
      const item2 = await orderItem(order2.id, art, sS);
      await db.reservePhysicalInventoryForOrderItem(order2.id, item2.id, s1, 'cp2-admin');
      await db.fulfillOrderRequest(order2.id, 'cp2-admin');
      res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(sizeOf(res, 'PS').likely_cause, 'SOLD_OUT');
      assert.equal(sizeOf(res, 'PM').tier, 'OK');
      assert.equal(findAlert(res, art).public_state, 'SOME_SIZES');
      a = findAlert(res, art);
      // The raw per-artwork AVAILABLE count equals the sum of the size counts that are OK (no hidden size-less units here).
      assert.equal(a.available_total, a.eligible_available_total);
      assert.equal(findAlert(res, art).sizes.reduce((n, x) => n + x.available, 0), a.eligible_available_total);
    });

    it('D11: MADE_TO_ORDER, NEEDS_REVIEW, non-public and OUT_OF_STOCK artworks are never flagged', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      for (const k of ['mto', 'review', 'hidden', 'oos']) {
        assert.equal(findAlert(res, ids[k]), undefined, `${k} must be excluded`);
      }
    });

    it('D12: the warning query has no write side effects', async () => {
      const snap = async () => ({
        pi: await query('SELECT COUNT(*)::int AS n, md5(string_agg(status || id::text, \',\' ORDER BY id)) AS h FROM physical_inventory WHERE artwork_id LIKE $1', [LIKE]),
        mov: await query('SELECT COUNT(*)::int AS n FROM inventory_movements WHERE artwork_id LIKE $1', [LIKE]),
        art: await query('SELECT md5(string_agg(id || status || show_on_website::text, \',\' ORDER BY id)) AS h FROM artworks WHERE id LIKE $1', [LIKE]),
        orders: await query('SELECT md5(COALESCE(string_agg(id::text || status, \',\' ORDER BY id), \'\')) AS h FROM order_requests WHERE customer_email = $1', [TEST_EMAIL]),
      });
      const before_snap = await snap();
      await db.getInventoryAvailabilityWarningsAdmin();
      await db.getInventoryAvailabilityWarningsAdmin();
      assert.deepEqual(await snap(), before_snap);
    });

    it('D13: response shape — summary counts match the lists', async () => {
      const res = await db.getInventoryAvailabilityWarningsAdmin();
      assert.equal(res.summary.depleted_count, res.depleted.length);
      assert.equal(res.summary.untracked_count, res.untracked.length);
      assert.equal(res.summary.partly_available_count + res.summary.none_available_count, res.depleted.length);
      assert.ok(Number.isInteger(res.summary.made_to_order_count));
      assert.ok(res.summary.made_to_order_count >= 1, 'the AL-MTO artwork is counted, not classified');
      for (const a of [...res.depleted, ...res.untracked]) {
        for (const k of ['artwork_id', 'title', 'sku', 'tier', 'has_sizes', 'sizes', 'status_counts', 'evidence', 'eligible_available_total', 'public_state', 'issue']) {
          assert.ok(k in a, `missing ${k}`);
        }
      }
    });
  });

  // ── E. Authentication wiring (static) ──────────────────────────────────────

  describe('E — route registration (static source check; no server started)', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

    it('E1: both history and alerts routes require authenticateToken', () => {
      assert.match(source, /app\.get\('\/api\/admin\/inventory-movements',\s*authenticateToken,/);
      assert.match(source, /app\.get\('\/api\/admin\/inventory-alerts',\s*authenticateToken,/);
    });

    it('E2: the movements route validates filters before querying, and the alerts route is read-only', () => {
      const m = source.match(/app\.get\('\/api\/admin\/inventory-movements'[\s\S]*?\n\}\);/)[0];
      assert.ok(m.indexOf('parseMovementFilters') !== -1 && m.indexOf('parseMovementFilters') < m.indexOf('getInventoryMovementsAdmin'));
      const a = source.match(/app\.get\('\/api\/admin\/inventory-alerts'[\s\S]*?\n\}\);/)[0];
      assert.ok(a.includes('getInventoryAvailabilityWarningsAdmin'));
      assert.ok(!/app\.(post|put|patch|delete)\('\/api\/admin\/inventory-alerts/.test(source));
    });

    it('E3: the alerts query runs inside a READ ONLY transaction', () => {
      const dbSource = fs.readFileSync(path.join(__dirname, '..', 'dbQueries.js'), 'utf8');
      assert.match(dbSource, /BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/);
    });
  });
});
