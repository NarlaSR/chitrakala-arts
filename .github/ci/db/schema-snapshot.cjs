'use strict';
// ARCH-CICD-01 Phase 2: catalog-only snapshot of a database schema (no business data, no row counts), using the same
// read-only query as the release tooling (server/scripts/gate3b/schema_snapshot_readonly.sql), plus a comparison that
// ignores differences that are only PostgreSQL-version formatting.
//
//   node .github/ci/db/schema-snapshot.cjs [--out file.json]     (DATABASE_URL must be a loopback chitrakala_scratch_* database)
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SNAPSHOT_SQL = path.join(ROOT, 'server', 'scripts', 'gate3b', 'schema_snapshot_readonly.sql');

async function snapshot(client) {
  const results = await client.query(fs.readFileSync(SNAPSHOT_SQL, 'utf8'));
  const row = [].concat(results).find((r) => r && r.rows && r.rows[0] && r.rows[0].schema_snapshot !== undefined);
  if (!row) throw new Error('the schema snapshot query returned no result');
  const s = row.rows[0].schema_snapshot;
  return typeof s === 'string' ? JSON.parse(s) : s;
}

// Normalized key -> value map. Ignored: server version, column ordinal position (columns added later by ALTER TABLE land
// at the end, so position depends on history, not on the schema), cast decorations in defaults, and the way different
// PostgreSQL versions print equivalent CHECK expressions (redundant parentheses and ::text casts).
const normExpr = (s) => String(s || '').replace(/::[a-z_ ]+(\[\])?/gi, '').replace(/[()\s]/g, '').toLowerCase();
function index(s) {
  const m = new Map();
  for (const c of s.tables || []) m.set(`column ${c.table}.${c.column}`, JSON.stringify({ t: c.udt || c.type, l: c.length, p: c.precision, s: c.scale, n: c.nullable, d: c.default ? normExpr(c.default) : null, i: c.identity, g: c.generated }));
  // PostgreSQL 18 also lists every NOT NULL as a catalog constraint (type "n"); 17 does not. Nullability is compared
  // through the columns above, so these entries are skipped.
  for (const k of s.constraints || []) if (k.type !== 'n') m.set(`constraint ${k.table}.${k.name}`, `${k.type}:${normExpr(k.definition)}`);
  for (const k of s.indexes || []) m.set(`index ${k.table}.${k.name}`, normExpr(k.definition));
  for (const k of s.sequences || []) m.set(`sequence ${k.name}`, JSON.stringify({ t: k.type, st: String(k.start), inc: String(k.increment), min: String(k.min), max: String(k.max), c: k.cycle }));
  for (const k of s.sequence_owners || []) m.set(`sequence-owner ${k.sequence}`, `${k.table}.${k.column}`);
  for (const k of s.triggers || []) m.set(`trigger ${k.table}.${k.name}`, normExpr(k.definition));
  for (const k of s.functions || []) m.set(`function ${k.name}(${k.arguments})`, k.body_md5);
  for (const k of s.views || []) m.set(`view ${k.name}`, k.definition_md5);
  for (const k of s.materialized_views || []) m.set(`matview ${k}`, '1');
  for (const k of s.enums || []) m.set(`enum ${k.type}`, JSON.stringify(k.labels));
  for (const k of s.extensions || []) m.set(`extension ${k}`, '1');
  return m;
}

// { onlyInA, onlyInB, changed } as sorted arrays of keys.
function compare(a, b) {
  const A = index(a); const B = index(b);
  const onlyInA = [...A.keys()].filter((k) => !B.has(k)).sort();
  const onlyInB = [...B.keys()].filter((k) => !A.has(k)).sort();
  const changed = [...A.keys()].filter((k) => B.has(k) && A.get(k) !== B.get(k)).sort();
  return { onlyInA, onlyInB, changed, same: !onlyInA.length && !onlyInB.length && !changed.length };
}

module.exports = { snapshot, compare, index };

if (require.main === module) {
  (async () => {
    const safety = require(path.join(ROOT, 'server', 'tests', 'helpers', 'dbTargetSafety.js'));
    safety.assertScratchDatabase(process.env.DATABASE_URL);
    const { Client } = require(path.join(ROOT, 'server', 'node_modules', 'pg'));
    const c = new Client({ connectionString: process.env.DATABASE_URL });
    await c.connect();
    try {
      const s = await snapshot(c);
      const i = process.argv.indexOf('--out');
      const text = JSON.stringify(s, null, 2) + '\n';
      if (i >= 0) fs.writeFileSync(process.argv[i + 1], text); else process.stdout.write(text);
    } finally { await c.end(); }
  })().catch((e) => { console.error(`SCHEMA SNAPSHOT FAILED: ${e.message}`); process.exit(1); });
}
