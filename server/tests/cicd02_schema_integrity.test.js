'use strict';
// ARCH-CICD-01 Phase 2 — schema and record integrity on a disposable database built from repository files.
//
// 1. The schema of the test database equals the reviewed expected schema for its profile
//    (.github/ci/db/expected-schema/<profile>.json): a change to db.js or to a migration cannot slip through unreviewed.
// 2. The database itself protects inventory, shipment, reservation and order history: the foreign keys, CHECK and UNIQUE
//    constraints are exercised with synthetic rows.
//
// SAFETY: loopback chitrakala_scratch_* database only (fail closed). Every check runs inside a transaction that is always
// rolled back, so this suite leaves no row behind; the last test proves that.
// CHITRAKALA_SCHEMA_PROFILE must name the profile the database was built with (current or pre_inv10).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { snapshot, compare } = require('../../.github/ci/db/schema-snapshot.cjs');

const PROFILE = process.env.CHITRAKALA_SCHEMA_PROFILE;
const PROFILES = require('../../.github/ci/test-manifest.json').backend.db.profiles;
if (!PROFILES.includes(PROFILE)) throw new Error(`CHITRAKALA_SCHEMA_PROFILE must be one of ${PROFILES.join(', ')} (it names the schema the test database was built with).`);
const EXPECTED = require(`../../.github/ci/db/expected-schema/${PROFILE}.json`);
const TAG = 'CICD02-INT';

let pool;
// Runs fn(client) in a transaction that is ALWAYS rolled back.
async function inTx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK'); c.release(); }
}
// Expects the statement to fail with the given SQLSTATE; uses a savepoint so the transaction can continue.
async function refused(c, sql, params, sqlstate, constraint) {
  await c.query('SAVEPOINT s');
  try {
    await c.query(sql, params);
    assert.fail(`expected SQLSTATE ${sqlstate} for: ${sql}`);
  } catch (e) {
    if (e.code === 'ERR_ASSERTION') throw e;
    assert.equal(e.code, sqlstate, `${sql} -> ${e.message}`);
    if (Array.isArray(constraint)) assert.ok(constraint.includes(e.constraint), `${sql} -> refused by ${e.constraint}, expected one of ${constraint.join(', ')}`);
    else if (constraint) assert.equal(e.constraint, constraint);
  } finally { await c.query('ROLLBACK TO SAVEPOINT s'); }
}
const one = async (c, sql, params) => (await c.query(sql, params)).rows[0];

async function seed(c, n = 1) {
  const a = `${TAG}-A${n}`;
  await c.query(`INSERT INTO artworks (id, title, category, price, status, sku) VALUES ($1, $2, 'warli-art', 1000, 'IN_STOCK', $3)`, [a, `Synthetic ${a}`, `${TAG}-SKU-${n}`]);
  const size = (await one(c, `INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ($1, '12x16', 1000) RETURNING id`, [a])).id;
  const ship = (await one(c, `INSERT INTO shipments (reference_number, status) VALUES ($1, 'DRAFT') RETURNING id`, [`${TAG}-SHIP-${n}`])).id;
  const line = (await one(c, `INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity) VALUES ($1, $2, $3, 1) RETURNING id`, [ship, a, size])).id;
  const unit = (await one(c, `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, shipment_id) VALUES ($1, $2, 'AVAILABLE', $3) RETURNING id`, [a, size, ship])).id;
  const mv = (await one(c, `INSERT INTO inventory_movements (physical_inventory_id, artwork_id, movement_type, quantity_change, reference_type) VALUES ($1, $2, 'CREATED', 1, 'manual') RETURNING id`, [unit, a])).id;
  const order = (await one(c, `INSERT INTO order_requests (customer_name, customer_email, status) VALUES ('Synthetic Customer', 'cicd02@example.invalid', 'CONFIRMED') RETURNING id`)).id;
  const item = (await one(c, `INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_price_inr, physical_inventory_id)
                              VALUES ($1, $2, $3, 1, 'Synthetic snapshot title', 1000, $4) RETURNING id`, [order, a, size, unit])).id;
  return { a, size, ship, line, unit, mv, order, item };
}

describe(`ARCH-CICD-01 Phase 2 — schema and record integrity [${PROFILE}]`, () => {
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await pool.query('SELECT current_database() d')).rows[0].d, /^chitrakala_scratch_/);
  });
  after(async () => { if (pool) await pool.end(); });

  it('the schema equals the reviewed expected schema for this profile', async () => {
    const c = await pool.connect();
    let actual; try { actual = await snapshot(c); } finally { c.release(); }
    const d = compare(actual, EXPECTED);
    assert.ok(d.same, `schema differs from .github/ci/db/expected-schema/${PROFILE}.json:\n` +
      [...d.onlyInA.map((k) => `  only in this database: ${k}`), ...d.onlyInB.map((k) => `  missing here: ${k}`), ...d.changed.map((k) => `  changed: ${k}`)].join('\n'));
  });

  it('an artwork with physical units or shipment lines cannot be deleted (RESTRICT); its history stays', () => inTx(async (c) => {
    // ON DELETE RESTRICT is reported as foreign_key_violation (23503) up to PostgreSQL 17 (production and CI run 17.11)
    // and as restrict_violation (23001) from PostgreSQL 18. Either way the refusing constraint must be the RESTRICT one.
    const version = Number((await one(c, 'SHOW server_version_num')).server_version_num);
    const restrictState = version >= 180000 ? '23001' : '23503';
    const s = await seed(c);
    await refused(c, 'DELETE FROM artworks WHERE id = $1', [s.a], restrictState, ['physical_inventory_artwork_id_fkey', 'shipment_items_artwork_id_fkey']);
    await c.query('DELETE FROM physical_inventory WHERE id = $1', [s.unit]);
    await c.query('UPDATE order_request_items SET physical_inventory_id = NULL WHERE id = $1', [s.item]);
    await refused(c, 'DELETE FROM artworks WHERE id = $1', [s.a], restrictState, 'shipment_items_artwork_id_fkey'); // the shipment line still holds it
    assert.equal((await one(c, 'SELECT count(*)::int n FROM artworks WHERE id = $1', [s.a])).n, 1);
  }));

  it('deleting an artwork referenced only by an order keeps the order line and its snapshot (SET NULL)', () => inTx(async (c) => {
    const a = `${TAG}-ORDONLY`;
    await c.query(`INSERT INTO artworks (id, title, category) VALUES ($1, 'Order-only artwork', 'warli-art')`, [a]);
    const order = (await one(c, `INSERT INTO order_requests (customer_name, customer_email) VALUES ('Synthetic', 'cicd02@example.invalid') RETURNING id`)).id;
    const item = (await one(c, `INSERT INTO order_request_items (order_request_id, artwork_id, snapshot_title, snapshot_price_inr) VALUES ($1, $2, 'Kept title', 2500) RETURNING id`, [order, a])).id;
    await c.query('DELETE FROM artworks WHERE id = $1', [a]);
    const row = await one(c, 'SELECT artwork_id, snapshot_title, snapshot_price_inr FROM order_request_items WHERE id = $1', [item]);
    assert.deepEqual([row.artwork_id, row.snapshot_title, Number(row.snapshot_price_inr)], [null, 'Kept title', 2500]);
  }));

  it('deleting a size detaches shipments, units and orders instead of deleting them (SET NULL)', () => inTx(async (c) => {
    const s = await seed(c);
    await c.query('DELETE FROM artwork_sizes WHERE id = $1', [s.size]);
    assert.equal((await one(c, 'SELECT artwork_size_id FROM shipment_items WHERE id = $1', [s.line])).artwork_size_id, null);
    assert.equal((await one(c, 'SELECT artwork_size_id FROM physical_inventory WHERE id = $1', [s.unit])).artwork_size_id, null);
    assert.equal((await one(c, 'SELECT artwork_size_id FROM order_request_items WHERE id = $1', [s.item])).artwork_size_id, null);
  }));

  it('movement history survives the removal of its unit (SET NULL), and the reservation link is released', () => inTx(async (c) => {
    const s = await seed(c);
    await c.query('DELETE FROM physical_inventory WHERE id = $1', [s.unit]);
    const mv = await one(c, 'SELECT physical_inventory_id, artwork_id, movement_type FROM inventory_movements WHERE id = $1', [s.mv]);
    assert.deepEqual([mv.physical_inventory_id, mv.artwork_id, mv.movement_type], [null, s.a, 'CREATED']);
    assert.equal((await one(c, 'SELECT physical_inventory_id FROM order_request_items WHERE id = $1', [s.item])).physical_inventory_id, null);
  }));

  it('a physical unit can be reserved by at most one order line (uq_ori_physical_inventory_id)', () => inTx(async (c) => {
    const s = await seed(c);
    const order2 = (await one(c, `INSERT INTO order_requests (customer_name, customer_email) VALUES ('Second', 'cicd02@example.invalid') RETURNING id`)).id;
    await refused(c, `INSERT INTO order_request_items (order_request_id, artwork_id, snapshot_title, physical_inventory_id) VALUES ($1, $2, 'x', $3)`,
      [order2, s.a, s.unit], '23505', 'uq_ori_physical_inventory_id');
  }));

  it('records must point at existing artworks, shipments and units (foreign keys)', () => inTx(async (c) => {
    await refused(c, `INSERT INTO physical_inventory (artwork_id, status) VALUES ('${TAG}-MISSING', 'AVAILABLE')`, [], '23503');
    await refused(c, `INSERT INTO shipment_items (shipment_id, artwork_id) VALUES (-1, '${TAG}-MISSING')`, [], '23503');
    await refused(c, `INSERT INTO order_request_items (order_request_id, snapshot_title) VALUES (-1, 'x')`, [], '23503');
    await refused(c, `INSERT INTO inventory_movements (physical_inventory_id, artwork_id, movement_type) VALUES (-1, 'x', 'CREATED')`, [], '23503');
  }));

  it('unknown statuses and movement types are refused (CHECK)', () => inTx(async (c) => {
    const s = await seed(c);
    await refused(c, `UPDATE shipments SET status = 'LOST' WHERE id = $1`, [s.ship], '23514');
    await refused(c, `UPDATE physical_inventory SET status = 'GONE' WHERE id = $1`, [s.unit], '23514');
    await refused(c, `UPDATE order_requests SET status = 'PAID' WHERE id = $1`, [s.order], '23514');
    await refused(c, `INSERT INTO inventory_movements (artwork_id, movement_type) VALUES ($1, 'TELEPORTED')`, [s.a], '23514');
  }));

  it('quantities must be positive on shipment lines and order lines (CHECK)', () => inTx(async (c) => {
    const s = await seed(c);
    await refused(c, 'UPDATE shipment_items SET quantity = 0 WHERE id = $1', [s.line], '23514');
    await refused(c, 'UPDATE order_request_items SET quantity = -1 WHERE id = $1', [s.item], '23514');
  }));

  it('SKUs and shipment references are unique; several artworks may have no SKU', () => inTx(async (c) => {
    const s = await seed(c);
    await refused(c, `INSERT INTO artworks (id, title, category, sku) VALUES ('${TAG}-DUP', 'Dup', 'warli-art', $1)`, [`${TAG}-SKU-1`], '23505');
    await c.query(`INSERT INTO artworks (id, title, category, sku) VALUES ('${TAG}-N1', 'No SKU 1', 'warli-art', NULL), ('${TAG}-N2', 'No SKU 2', 'warli-art', NULL)`);
    await refused(c, `INSERT INTO shipments (reference_number) VALUES ($1)`, [`${TAG}-SHIP-1`], '23505');
    assert.ok(s.ship);
  }));

  it('deleting an order request removes only its own lines (CASCADE) and never the artwork or the unit', () => inTx(async (c) => {
    const s = await seed(c);
    await c.query('DELETE FROM order_requests WHERE id = $1', [s.order]);
    assert.equal((await one(c, 'SELECT count(*)::int n FROM order_request_items WHERE id = $1', [s.item])).n, 0);
    assert.equal((await one(c, 'SELECT count(*)::int n FROM artworks WHERE id = $1', [s.a])).n, 1);
    assert.equal((await one(c, 'SELECT count(*)::int n FROM physical_inventory WHERE id = $1', [s.unit])).n, 1);
  }));

  it(PROFILE === 'current' ? 'customer-pricing quote values are restricted to the approved bases, currencies and inquiry types'
    : 'the older schema has no customer-pricing columns (the application must work without them)', () => inTx(async (c) => {
    const s = await seed(c);
    if (PROFILE === 'current') {
      await c.query(`UPDATE order_request_items SET quote_basis = 'USD_INTL_15', quoted_currency = 'USD', inquiry_type = 'ORDER' WHERE id = $1`, [s.item]);
      await refused(c, `UPDATE order_request_items SET quote_basis = 'FREE' WHERE id = $1`, [s.item], '23514', 'ck_ori_quote_basis');
      await refused(c, `UPDATE order_request_items SET quoted_currency = 'EUR' WHERE id = $1`, [s.item], '23514', 'ck_ori_quoted_currency');
      await refused(c, `UPDATE order_request_items SET inquiry_type = 'BID' WHERE id = $1`, [s.item], '23514', 'ck_ori_inquiry_type');
      await refused(c, `UPDATE order_requests SET quote_currency = 'GBP' WHERE id = $1`, [s.order], '23514', 'ck_or_quote_currency');
    } else {
      const cols = (await c.query(`SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public'
        AND column_name IN ('price_usd','quoted_currency','quoted_unit_price','quoted_line_total','quote_country_code','quote_basis','inquiry_type','quote_currency','quote_total')
        AND table_name IN ('artwork_sizes','order_request_items','order_requests') ORDER BY 1`)).rows.map((r) => r.c);
      assert.deepEqual(cols, []);
    }
  }));

  it('this suite left no row behind (every check was rolled back)', async () => {
    const counts = (await pool.query(`SELECT
      (SELECT count(*) FROM artworks WHERE id LIKE $1)::int AS artworks,
      (SELECT count(*) FROM shipments WHERE reference_number LIKE $1)::int AS shipments,
      (SELECT count(*) FROM order_requests WHERE customer_email = 'cicd02@example.invalid')::int AS orders,
      (SELECT count(*) FROM inventory_movements WHERE artwork_id LIKE $1)::int AS movements`, [`${TAG}%`])).rows[0];
    assert.deepEqual(counts, { artworks: 0, shipments: 0, orders: 0, movements: 0 });
  });
});
