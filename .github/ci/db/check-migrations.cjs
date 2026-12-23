'use strict';
// ARCH-CICD-01 Phase 2: static migration safety check (no database).
//
//   node .github/ci/db/check-migrations.cjs            (CI_SCAN_ROOT overrides the repository root, for the self-test)
//
// Fails when:
//   - a .sql file in server/dbMigration is not classified exactly once in .github/ci/db/schema-build.json, or a
//     classified file does not exist;
//   - a schema migration, rollback or one-off data correction contains a destructive or risky statement (DROP, TRUNCATE,
//     DELETE, UPDATE, column type change, RENAME, SET/DROP NOT NULL, DROP DEFAULT, ON DELETE CASCADE, privilege change)
//     that is not recorded in .github/ci/db/migration-review.json for exactly this file content (SHA-256 of the text with
//     LF line endings). Editing a reviewed file therefore needs a new review entry in the same pull request;
//   - a read-only check file contains any write, schema or privilege statement;
//   - a schema migration that is not part of the reviewed baseline has no rollback script listed in schema-build.json.
// Comments and quoted string literals are ignored when scanning; dollar-quoted blocks (DO $$ ... $$) are scanned.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = process.env.CI_SCAN_ROOT ? path.resolve(process.env.CI_SCAN_ROOT) : path.resolve(__dirname, '..', '..', '..');
const CFG = path.join(ROOT, '.github', 'ci', 'db');
const build = JSON.parse(fs.readFileSync(path.join(CFG, 'schema-build.json'), 'utf8'));
const review = JSON.parse(fs.readFileSync(path.join(CFG, 'migration-review.json'), 'utf8'));
const problems = [];
const report = [];

const text = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const sha256 = (f) => crypto.createHash('sha256').update(text(f)).digest('hex');

// Remove comments and single-quoted literals; keep dollar-quoted bodies (they hold DO-block code).
function scannable(sql) {
  let out = ''; let i = 0;
  while (i < sql.length) {
    if (sql.startsWith('--', i)) { const e = sql.indexOf('\n', i); i = e < 0 ? sql.length : e; continue; }
    if (sql.startsWith('/*', i)) { const e = sql.indexOf('*/', i + 2); i = e < 0 ? sql.length : e + 2; out += ' '; continue; }
    if (sql[i] === "'") { i++; while (i < sql.length) { if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; } if (sql[i] === "'") { i++; break; } i++; } out += "''"; continue; }
    out += sql[i]; i++;
  }
  return out.replace(/\s+/g, ' ').toUpperCase();
}

const RULES = [
  ['DROP', /\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX|SCHEMA|TYPE|VIEW|MATERIALIZED VIEW|FUNCTION|TRIGGER|SEQUENCE|DATABASE|EXTENSION|POLICY|RULE)\b/g, (m) => `DROP ${m[1]}`],
  ['DROP NOT NULL', /\bDROP\s+NOT\s+NULL\b/g],
  ['DROP DEFAULT', /\bDROP\s+DEFAULT\b/g],
  ['TRUNCATE', /\bTRUNCATE\b/g],
  ['DELETE', /\bDELETE\s+FROM\b/g],
  // With or without ONLY, a schema name and an alias ("UPDATE t SET", "UPDATE ONLY s.t AS x SET", "UPDATE t x SET").
  ['UPDATE', /\bUPDATE\s+(?:ONLY\s+)?[A-Z0-9_."]+(?:\s+(?:AS\s+)?(?!SET\b)[A-Z0-9_"]+)?\s+SET\b/g],
  ['ALTER COLUMN TYPE', /\bALTER\s+(COLUMN\s+)?[A-Z_"]+\s+(SET\s+DATA\s+)?TYPE\b/g],
  ['RENAME', /\bRENAME\b/g],
  ['SET NOT NULL', /\bSET\s+NOT\s+NULL\b/g],
  ['ON DELETE CASCADE', /\bON\s+DELETE\s+CASCADE\b/g],
  ['PRIVILEGES', /\b(GRANT|REVOKE|ALTER\s+ROLE|CREATE\s+ROLE|DROP\s+ROLE|ALTER\s+DEFAULT\s+PRIVILEGES)\b/g, () => 'PRIVILEGES'],
];
function findings(sql) {
  const s = scannable(sql); const counts = new Map();
  for (const [name, re, label] of RULES) {
    for (const m of s.matchAll(re)) { const k = label ? label(m) : name; counts.set(k, (counts.get(k) || 0) + 1); }
  }
  return [...counts].map(([k, n]) => `${k} x${n}`).sort();
}
const WRITE = /\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|COMMENT\s+ON|REINDEX|VACUUM|CLUSTER|REFRESH|LOCK|CALL|DO)\b/;

// 1. classification
const sqlFiles = fs.readdirSync(path.join(ROOT, 'server', 'dbMigration')).filter((f) => f.toLowerCase().endsWith('.sql')).map((f) => `server/dbMigration/${f}`);
const classes = new Map();
const add = (f, kind) => { if (classes.has(f)) problems.push(`${f} is classified more than once in schema-build.json`); classes.set(f, kind); if (!fs.existsSync(path.join(ROOT, f))) problems.push(`schema-build.json lists ${f}, which does not exist`); };
for (const s of build.schemaMigrations) add(s.file, 'schema migration');
for (const r of build.rollbacks) add(r.file, 'rollback');
for (const f of build.oneOffDataCorrections.files) add(f, 'one-off data correction');
for (const f of build.readOnlyChecks.files) add(f, 'read-only check');
for (const f of sqlFiles) if (!classes.has(f)) problems.push(`${f} is not classified in .github/ci/db/schema-build.json (schema migration, rollback, one-off data correction or read-only check)`);
for (const r of build.rollbacks) if (!build.schemaMigrations.some((s) => s.file === r.reverts)) problems.push(`rollback ${r.file} reverts ${r.reverts}, which is not a schema migration`);

// 2. destructive statements need a review pinned to the exact content
const reviewed = new Map((review.files || []).map((r) => [r.file, r]));
for (const [f, kind] of classes) {
  if (!fs.existsSync(path.join(ROOT, f))) continue;
  if (kind === 'read-only check') {
    const s = scannable(text(f)).replace(/\bBEGIN\s+READ\s+ONLY\b/g, '').replace(/\bSET\s+TRANSACTION\s+READ\s+ONLY\b/g, '');
    const m = s.match(WRITE);
    if (m) problems.push(`${f} is classified as a read-only check but contains "${m[1]}"`);
    continue;
  }
  const found = findings(text(f));
  const r = reviewed.get(f);
  if (!found.length) { if (r) problems.push(`${f} has a review entry but no destructive statement any more: remove the entry`); report.push(`additive   ${f}`); continue; }
  if (!r) { problems.push(`${f} (${kind}) contains ${found.join(', ')} and has no review entry in migration-review.json: an owner review is required`); continue; }
  if (r.sha256 !== sha256(f)) { problems.push(`${f} changed since its review (${found.join(', ')}): the review in migration-review.json must be renewed for the new content`); continue; }
  const want = [...(r.operations || [])].sort();
  if (JSON.stringify(want) !== JSON.stringify(found)) { problems.push(`${f}: found ${found.join(', ')} but the review lists ${want.join(', ') || 'nothing'}`); continue; }
  report.push(`reviewed   ${f}: ${found.join(', ')}`);
}
for (const f of reviewed.keys()) if (!classes.has(f)) problems.push(`migration-review.json has an entry for ${f}, which is not classified`);

// 3. new schema migrations need a rollback
const baseline = new Set(review.baselineSchemaMigrations || []);
for (const s of build.schemaMigrations) {
  if (baseline.has(s.file)) continue;
  if (!build.rollbacks.some((r) => r.reverts === s.file)) problems.push(`${s.file} is a new schema migration without a rollback script listed in schema-build.json`);
}

report.push(`classified ${classes.size} SQL files: ${build.schemaMigrations.length} schema migrations, ${build.rollbacks.length} rollback, ` +
  `${build.oneOffDataCorrections.files.length} one-off data corrections, ${build.readOnlyChecks.files.length} read-only checks`);
for (const l of report) console.log(l);
if (problems.length) {
  console.error(`\nMIGRATION CHECK FAILED (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('\nMIGRATION CHECK PASS: every SQL file is classified, every destructive statement is reviewed for this exact content, read-only checks write nothing.');
