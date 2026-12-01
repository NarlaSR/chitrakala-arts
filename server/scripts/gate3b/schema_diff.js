'use strict';
// Three-way schema comparison from read-only snapshots (schema_snapshot_readonly.sql): PRODUCTION vs STAGING (the validated, migrated target) vs LOCAL.
//   node scripts/gate3b/schema_diff.js --production prod.json --staging staging.json --local local.json --out report.md
// Pure file comparison: touches no database. "Expected" differences are exactly the objects the reviewed migration adds
// (parsed from server/dbMigration/migrate_arch_inv10_customer_pricing.sql); everything else is reported as DRIFT.
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const get = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const load = (n) => { const f = get(n); if (!f) { console.error(`--${n} is required`); process.exit(2); } return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '').trim()); };
const ENV = { production: load('production'), staging: load('staging'), local: load('local') };
const out = get('out');

// objects the reviewed migration adds
const mig = fs.readFileSync(path.join(__dirname, '..', '..', 'dbMigration', 'migrate_arch_inv10_customer_pricing.sql'), 'utf8').replace(/--.*$/gm, '');
const expected = new Set(); let table = null;
for (const stmt of mig.split(';')) {
  const t = /ALTER TABLE\s+(\w+)/i.exec(stmt); if (t) table = t[1];
  for (const m of stmt.matchAll(/ADD COLUMN IF NOT EXISTS\s+(\w+)/gi)) expected.add(`column:${table}.${m[1]}`);
  for (const m of stmt.matchAll(/ADD CONSTRAINT\s+(\w+)/gi)) expected.add(`constraint:${table}.${m[1]}`);
}

// flatten every snapshot into "kind:key" -> canonical value
function flatten(s) {
  const m = new Map();
  for (const c of s.tables) m.set(`column:${c.table}.${c.column}`, JSON.stringify({ t: c.udt || c.type, l: c.length, p: c.precision, s: c.scale, n: c.nullable, d: c.default && String(c.default).replace(/::[a-z ]+/g, ''), i: c.identity, g: c.generated, pos: undefined }));
  // PostgreSQL 18 lists NOT NULL as a catalogued constraint (contype 'n'); PostgreSQL 17 does not. Nullability is already compared per column above, so these rows would only be a server-version artefact.
  // A CHECK (col IN (...)) is printed differently by PostgreSQL 17 and 18 (cast placement), so it is compared by its MEANING: the column and the SET of allowed values.
  const canon = (c) => {
    const vals = [...c.definition.matchAll(/'([^']*)'::character varying/g)].map((x) => x[1]);
    const col = /CHECK \(\(\(?(\w+)\)?::text = ANY/.exec(c.definition);
    return c.type === 'c' && col && vals.length ? `c CHECK ${col[1]} IN {${[...new Set(vals)].sort().join(',')}}` : `${c.type} ${c.definition}`;
  };
  for (const c of s.constraints.filter((x) => x.type !== 'n')) m.set(`constraint:${c.table}.${c.name}`, canon(c));
  for (const i of s.indexes) m.set(`index:${i.table}.${i.name}`, i.definition);
  for (const q of s.sequences) m.set(`sequence:${q.name}`, JSON.stringify([q.type, q.start, q.increment, q.min, q.max, q.cycle]));
  for (const q of s.sequence_owners) m.set(`sequence_owner:${q.sequence}`, `${q.table}.${q.column}`);
  for (const t of s.triggers) m.set(`trigger:${t.table}.${t.name}`, t.definition);
  for (const f of s.functions) m.set(`function:${f.name}(${f.arguments})`, f.body_md5);
  for (const v of s.views) m.set(`view:${v.name}`, v.definition_md5);
  for (const x of s.extensions) m.set(`extension:${x}`, '1');
  for (const e of s.enums) m.set(`enum:${e.type}`, JSON.stringify(e.labels));
  for (const x of s.schemas) m.set(`schema:${x}`, '1');
  for (const x of s.migration_history_tables) m.set(`migration_table:${x}`, '1');
  return m;
}
const F = Object.fromEntries(Object.entries(ENV).map(([k, v]) => [k, flatten(v)]));
const keys = [...new Set(Object.values(F).flatMap((m) => [...m.keys()]))].sort();

const rows = { identical: 0, expected: [], drift: [], localOnly: [] };
for (const k of keys) {
  const p = F.production.get(k); const s = F.staging.get(k); const l = F.local.get(k);
  if (p === s && s === l) { rows.identical++; continue; }
  const base = k.replace(/^(column|constraint):/, '$1:');
  const isExpected = expected.has(base);
  const note = `${k}\n    production: ${p === undefined ? '(absent)' : p}\n    staging:    ${s === undefined ? '(absent)' : s}\n    local:      ${l === undefined ? '(absent)' : l}`;
  if (isExpected && p === undefined && s !== undefined) rows.expected.push(note);
  else if (p === s && l !== s) rows.localOnly.push(note);
  else rows.drift.push(note);
}
const lines = [];
lines.push('# Three-way schema comparison: production vs staging (validated target) vs local', '');
lines.push(`Server versions: production ${ENV.production.server_version}, staging ${ENV.staging.server_version}, local ${ENV.local.server_version}.`);
lines.push(`Migration history tables found: production [${ENV.production.migration_history_tables}], staging [${ENV.staging.migration_history_tables}], local [${ENV.local.migration_history_tables}] (none means the schema is not versioned by a table: schema state is established only by this comparison).`, '');
lines.push(`Objects compared: ${keys.length}. **Identical in all three: ${rows.identical}.**`);
lines.push(`Objects the reviewed migration is expected to add (in staging, absent in production): **${rows.expected.length}** of ${expected.size} declared in the migration file.`);
lines.push(`Differences only in LOCAL (production = staging): **${rows.localOnly.length}**.  **Unexpected differences / drift: ${rows.drift.length}.**`, '');
const sect = (title, arr) => { lines.push(`## ${title} (${arr.length})`, ''); if (!arr.length) lines.push('None.', ''); else { lines.push('```'); arr.forEach((a) => lines.push(a)); lines.push('```', ''); } };
sect('A. Expected production differences (unapplied migration)', rows.expected);
sect('B. Unexpected differences / schema drift (must be resolved before the production migration)', rows.drift);
sect('C. Differences only in the local database (informational)', rows.localOnly);
const missingExpected = [...expected].filter((e) => !rows.expected.some((r) => r.startsWith(e)));
lines.push('## D. Declared by the migration but not showing as production-absent / staging-present', '');
lines.push(missingExpected.length ? missingExpected.map((e) => `- ${e}`).join('\n') : 'None: every object the migration declares is absent in production and present in staging.', '');
lines.push('', `## Verdict`, '', rows.drift.length === 0 && missingExpected.length === 0
  ? '**No unexpected schema drift.** Production differs from the validated staging schema only by the objects the reviewed migration adds.'
  : '**Unexpected differences exist.** The production migration must NOT be authorised until each is understood and resolved.');
const text = lines.join('\n') + '\n';
if (out) fs.writeFileSync(out, text); else process.stdout.write(text);
console.log(`identical=${rows.identical} expected=${rows.expected.length} drift=${rows.drift.length} localOnly=${rows.localOnly.length} missingExpected=${missingExpected.length}`);
process.exit(rows.drift.length || missingExpected.length ? 1 : 0);
