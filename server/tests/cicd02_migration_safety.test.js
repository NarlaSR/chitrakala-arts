'use strict';
// ARCH-CICD-01 Phase 2 — migration verification on disposable databases.
//
//   - every schema profile builds from an EMPTY database using repository files only, and equals its reviewed expected schema;
//   - the current schema only ADDS to the older one (nothing is removed or changed);
//   - upgrade path: the older schema holding representative inventory, shipment, reservation, order and pricing records,
//     plus the customer-pricing migration, equals a fresh current build, and every existing value is unchanged;
//   - the rollback returns exactly to the older schema without losing original data, and re-applying works;
//   - every migration marked idempotent can be re-run without changing schema or data; the others fail loudly;
//   - a failing migration stops the build: nothing after it is applied and the failing file leaves nothing behind;
//   - the builder refuses unsafe targets before connecting, and a disposable database can be dropped.
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). This suite creates and drops only
// databases named <that name>_m_*, on the same disposable server, and needs the CREATEDB privilege there. All data is
// synthetic. The builder runs as a child process without the CI preload guard because it must reach the server's
// maintenance database to CREATE/DROP; it applies the same scratch-only rule itself (see build-test-database.cjs).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const BASE_DB = require('./helpers/dbTargetSafety').assertScratchDatabase(); // ARCH-CICD-01 Phase 2: fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');
const { snapshot, compare } = require('../../.github/ci/db/schema-snapshot.cjs');

const ROOT = path.resolve(__dirname, '..', '..');
const BUILDER = path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs');
const BUILD = require('../../.github/ci/db/schema-build.json');
const EXPECTED = { current: require('../../.github/ci/db/expected-schema/current.json'), pre_inv10: require('../../.github/ci/db/expected-schema/pre_inv10.json') };
const INV10 = 'server/dbMigration/migrate_arch_inv10_customer_pricing.sql';
const ROLLBACK = BUILD.rollbacks.find((r) => r.reverts === INV10).file;
const sql = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const created = new Set();
const pools = new Map();
const dbName = (suffix) => { const n = `${BASE_DB}_m_${suffix}`; assert.ok(n.length <= 63, 'database name too long'); return n; };
const urlFor = (name) => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${name}`; return u.toString(); };
function runBuilder(name, extraArgs, envOverride = {}) {
  // NODE_OPTIONS is inherited: in CI the builder runs under the database safety guard too (the guard allows only the
  // reviewed builder to reach the loopback maintenance database).
  const env = { ...process.env, DATABASE_URL: urlFor(name), ...envOverride };
  return spawnSync(process.execPath, [BUILDER, ...extraArgs], { env, encoding: 'utf8', timeout: 120000 });
}
function build(name, profile, extra = []) {
  created.add(name);
  const r = runBuilder(name, ['--profile', profile, ...extra]);
  return r;
}
function poolFor(name) { if (!pools.has(name)) pools.set(name, new Pool({ connectionString: urlFor(name), max: 2 })); return pools.get(name); }
const q = async (name, text, params) => (await poolFor(name).query(text, params)).rows;
async function schemaOf(name) { const c = await poolFor(name).connect(); try { return await snapshot(c); } finally { c.release(); } }
function assertSame(actual, expected, label) {
  const d = compare(actual, expected);
  assert.ok(d.same, `${label}:\n${[...d.onlyInA.map((k) => `  only in actual: ${k}`), ...d.onlyInB.map((k) => `  missing: ${k}`), ...d.changed.map((k) => `  changed: ${k}`)].join('\n')}`);
}

const DATA_TABLES = ['artworks', 'artwork_sizes', 'categories', 'pricing_settings', 'app_settings', 'shipments', 'shipment_items',
  'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items'];
// Every row of every data table, restricted to the given columns per table (all current columns by default), ordered.
async function fingerprint(name, columnsByTable) {
  const out = {};
  for (const t of DATA_TABLES) {
    const cols = columnsByTable ? columnsByTable[t] : (await q(name, `SELECT column_name c FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [t])).map((r) => r.c);
    const list = cols.map((c) => `"${c}"`).join(', ');
    out[t] = (await q(name, `SELECT json_build_array(${list})::text AS r FROM ${t} ORDER BY 1`)).map((r) => r.r);
  }
  return out;
}
async function columnsOf(name) {
  const m = {};
  for (const t of DATA_TABLES) m[t] = (await q(name, `SELECT column_name c FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`, [t])).map((r) => r.c);
  return m;
}

// Representative synthetic records for the older (pre-customer-pricing) schema: a closed shipment, units in several states,
// movements, a confirmed order holding a reservation, a fulfilled order, a cancelled order and an order line whose artwork
// was deleted (snapshot kept).
async function seedRepresentative(name) {
  const T = 'CICD02-MIG';
  await q(name, `INSERT INTO artworks (id, title, category, price, price_inr, price_usd, fx_rate_used, multiplier_used, status, sku, quantity, show_on_website, notes)
    VALUES ('${T}-A1','Synthetic Warli','warli-art',4000,4000,108.43,83,2.25,'IN_STOCK','${T}-SKU1',1,true,'synthetic'),
           ('${T}-A2','Synthetic Mandala','dot-mandala',2500,2500,67.77,83,2.25,'IN_STOCK','${T}-SKU2',2,true,NULL),
           ('${T}-A3','Synthetic Lippan','lippan-art',NULL,NULL,NULL,NULL,NULL,'NEEDS_REVIEW',NULL,1,false,NULL)`);
  const sz = await q(name, `INSERT INTO artwork_sizes (artwork_id, size_label, price) VALUES ('${T}-A1','12x16',4000),('${T}-A1','18x24',7000),('${T}-A2','Round 12',2500) RETURNING id`);
  const ship = (await q(name, `INSERT INTO shipments (reference_number, status, carrier, shipped_date, delivered_date, notes) VALUES ('${T}-SHIP','CLOSED','DHL',NULL,'2026-11-09','synthetic') RETURNING id`))[0].id;
  await q(name, `INSERT INTO shipment_items (shipment_id, artwork_id, artwork_size_id, quantity) VALUES ($1,'${T}-A1',$2,2),($1,'${T}-A2',$3,2)`, [ship, sz[0].id, sz[2].id]);
  const units = await q(name, `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, shipment_id, received_date) VALUES
    ('${T}-A1',$1,'AVAILABLE',$3,'2026-11-10 10:00'),('${T}-A1',$1,'RESERVED',$3,'2026-11-10 10:00'),
    ('${T}-A2',$2,'SOLD',$3,'2026-11-10 10:00'),('${T}-A2',$2,'DAMAGED',$3,'2026-11-10 10:00') RETURNING id, status`, [sz[0].id, sz[2].id, ship]);
  for (const u of units) {
    await q(name, `INSERT INTO inventory_movements (physical_inventory_id, artwork_id, movement_type, quantity_change, reference_type, reference_id, created_by)
      SELECT id, artwork_id, 'RECEIVED', 1, 'shipment', $2, 'synthetic' FROM physical_inventory WHERE id = $1`, [u.id, String(ship)]);
  }
  const [o1, o2, o3] = await q(name, `INSERT INTO order_requests (customer_name, customer_email, status) VALUES
    ('Synthetic One','cicd02-mig@example.invalid','CONFIRMED'),('Synthetic Two','cicd02-mig@example.invalid','FULFILLED'),('Synthetic Three','cicd02-mig@example.invalid','CANCELLED') RETURNING id`);
  await q(name, `INSERT INTO order_request_items (order_request_id, artwork_id, artwork_size_id, quantity, snapshot_title, snapshot_price_inr, snapshot_price_usd, physical_inventory_id) VALUES
    ($1,'${T}-A1',$4,1,'Synthetic Warli',4000,108.43,$5),($2,'${T}-A2',$6,1,'Synthetic Mandala',2500,67.77,$7),($3,'${T}-A3',NULL,1,'Synthetic Lippan',NULL,NULL,NULL)`,
  [o1.id, o2.id, o3.id, sz[0].id, units[1].id, sz[2].id, units[2].id]);
  await q(name, `DELETE FROM artworks WHERE id = '${T}-A3'`); // the cancelled order keeps its snapshot; artwork_id becomes NULL
}

describe('ARCH-CICD-01 Phase 2 — migration verification', () => {
  after(async () => {
    for (const p of pools.values()) await p.end().catch(() => {});
    const failures = [];
    for (const n of created) { const r = runBuilder(n, ['--drop']); if (r.status !== 0) failures.push(`${n}: ${r.stderr}`); }
    assert.deepEqual(failures, [], 'every disposable migration database is dropped');
  });

  it('the current schema only adds to the older schema: nothing is removed or changed', () => {
    const d = compare(EXPECTED.pre_inv10, EXPECTED.current);
    assert.deepEqual(d.onlyInA, [], 'objects of the older schema missing from the current one');
    assert.deepEqual(d.changed, [], 'objects changed between the older and the current schema');
    assert.ok(d.onlyInB.length > 0);
  });

  for (const profile of Object.keys(BUILD.profiles)) {
    it(`profile "${profile}" builds from an empty database with repository files only and equals its expected schema`, async () => {
      const name = dbName(`fresh_${profile}`);
      const r = build(name, profile);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /SCHEMA BUILD PASS/);
      assertSame(await schemaOf(name), EXPECTED[profile], `fresh ${profile} build`);
      for (const t of ['shipments', 'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items', 'artwork_sizes']) {
        assert.equal((await q(name, `SELECT count(*)::int n FROM ${t}`))[0].n, 0, `${t} starts empty: no business data is imported`);
      }
    });
  }

  describe('upgrade, idempotency and rollback on representative records', () => {
    const name = dbName('upgrade');
    let originalColumns; let before0;
    before(async () => {
      const r = build(name, 'pre_inv10');
      assert.equal(r.status, 0, r.stderr + r.stdout);
      await seedRepresentative(name);
      originalColumns = await columnsOf(name);
      before0 = await fingerprint(name, originalColumns);
    });

    it('applying the customer-pricing migration to the older schema gives exactly the current schema and keeps every value', async () => {
      await q(name, sql(INV10));
      assertSame(await schemaOf(name), EXPECTED.current, 'older schema + migration');
      assert.deepEqual(await fingerprint(name, originalColumns), before0, 'existing records unchanged');
      const filled = await q(name, `SELECT
        (SELECT count(*) FROM artwork_sizes WHERE price_usd IS NOT NULL)::int AS sizes,
        (SELECT count(*) FROM order_request_items WHERE quoted_currency IS NOT NULL OR quoted_unit_price IS NOT NULL OR quoted_line_total IS NOT NULL OR quote_country_code IS NOT NULL OR quote_basis IS NOT NULL OR inquiry_type IS NOT NULL)::int AS items,
        (SELECT count(*) FROM order_requests WHERE quote_country_code IS NOT NULL OR quote_currency IS NOT NULL OR quote_total IS NOT NULL)::int AS orders`);
      assert.deepEqual(filled[0], { sizes: 0, items: 0, orders: 0 }, 'historical rows are not given invented quote values');
    });

    it('applying it a second time changes neither the schema nor any record', async () => {
      const all = await fingerprint(name);
      await q(name, sql(INV10));
      assertSame(await schemaOf(name), EXPECTED.current, 'second application');
      assert.deepEqual(await fingerprint(name), all);
    });

    it('every migration marked idempotent can be re-run without changing schema or data; the others fail loudly', async () => {
      const all = await fingerprint(name);
      for (const m of BUILD.schemaMigrations) {
        if (m.idempotent) {
          await q(name, sql(m.file));
        } else {
          await assert.rejects(q(name, sql(m.file)), (e) => ['42P07', '42710'].includes(e.code), `${m.file} must fail on a second run, not be ignored`);
        }
      }
      assertSame(await schemaOf(name), EXPECTED.current, 'after re-running the migrations');
      assert.deepEqual(await fingerprint(name), all, 'no record changed');
    });

    it('the rollback returns exactly to the older schema, keeps all original data, and re-applying restores the current schema', async () => {
      await q(name, sql(ROLLBACK));
      assertSame(await schemaOf(name), EXPECTED.pre_inv10, 'after rollback');
      assert.deepEqual(await fingerprint(name, originalColumns), before0, 'original records unchanged by the rollback');
      await q(name, sql(INV10));
      assertSame(await schemaOf(name), EXPECTED.current, 'after re-applying');
      assert.deepEqual(await fingerprint(name, originalColumns), before0);
    });
  });

  it('a failing migration stops the build: later migrations are not applied and the failing file leaves nothing behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cicd02-mig-'));
    try {
      const broken = path.join(dir, 'broken_migration.sql');
      fs.writeFileSync(broken, 'CREATE TABLE cicd02_partial (id integer);\nSELEC this_is_not_sql;\n');
      const manifest = path.join(dir, 'schema-build.json');
      fs.writeFileSync(manifest, JSON.stringify({
        base: 'server/db.js#initializeDatabase',
        schemaMigrations: [{ file: 'server/dbMigration/migrate_add_artwork_sizes.sql' }, { file: broken }, { file: 'server/dbMigration/migrate_add_inventory_columns.sql' }],
        profiles: { failing: { exclude: [] } },
      }));
      const name = dbName('failing');
      const r = build(name, 'failing', ['--manifest', manifest]);
      assert.equal(r.status, 1, 'the build must fail');
      assert.match(r.stderr, /SCHEMA BUILD FAILED: .*broken_migration\.sql: syntax error/);
      assert.match(r.stderr, /no later migration was applied/);
      assert.doesNotMatch(r.stdout, /applied {2}server\/dbMigration\/migrate_add_inventory_columns\.sql/);
      const t = await q(name, `SELECT to_regclass('public.artwork_sizes') IS NOT NULL AS sizes, to_regclass('public.cicd02_partial') IS NOT NULL AS partial,
        EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='artworks' AND column_name='sku') AS sku`);
      assert.deepEqual(t[0], { sizes: true, partial: false, sku: false });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the builder refuses unsafe targets before connecting, and prints no credential', () => {
    // Under the CI database safety guard the builder is never even started for an unsafe target (the guard refuses the
    // child process); without the guard the builder refuses by itself with exit 3. Either way nothing connects.
    // (The builder's own refusal is also covered by the CI self-test, which runs without the guard.)
    const guardActive = Boolean(global[Symbol.for('chitrakala.ci.dbSafetyGuard')]);
    const pw = 'cicd02-synthetic-pw-' + Date.now();
    for (const url of [`postgresql://u:${pw}@127.0.0.1:1/chitrakala_dev`, `postgresql://u:${pw}@db.cicd02.invalid:5432/chitrakala_scratch_x`, `postgresql://u:${pw}@127.0.0.1:1/postgres`, '']) {
      let r; let err;
      try { r = spawnSync(process.execPath, [BUILDER, '--profile', 'current'], { env: { ...process.env, NODE_OPTIONS: '', DATABASE_URL: url }, encoding: 'utf8' }); } catch (e) { err = e; }
      if (guardActive) {
        assert.equal(err && err.code, 'CI_DB_SAFETY_GUARD', 'the CI guard refuses to start the builder for an unsafe target');
        assert.ok(!err.message.includes(pw) && !err.message.includes('cicd02.invalid'));
      } else {
        assert.equal(err, undefined);
        assert.equal(r.status, 3, `refused with exit 3: ${r.stderr}`);
        assert.match(r.stderr, /Refusing to run against this database/);
        assert.ok(!r.stderr.includes(pw) && !r.stdout.includes(pw) && !r.stderr.includes('cicd02.invalid'));
      }
    }
  });

  it('a disposable database can be discarded: --drop removes it and nothing else', async () => {
    const name = dbName('discard');
    assert.equal(build(name, 'pre_inv10').status, 0);
    await poolFor(name).end(); pools.delete(name);
    const r = runBuilder(name, ['--drop']);
    assert.equal(r.status, 0, r.stderr);
    created.delete(name);
    const left = await q(dbName('fresh_current'), 'SELECT datname FROM pg_database WHERE datname = $1 OR datname = $2', [name, BASE_DB]);
    assert.deepEqual(left.map((x) => x.datname), [BASE_DB], 'only the dropped database is gone');
  });
});
