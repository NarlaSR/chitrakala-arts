'use strict';
// ARCH-INV-11 staging: the decisions of run_inv11_staging.js as pure functions (no database client, no network, no file
// access), unit-tested by server/tests/arch_inv11_staging_runner.test.js. Target identity checks come from
// stagingTarget.js. Every check returns a list of problems; an empty list means "safe to continue".
const crypto = require('node:crypto');
const path = require('node:path');
const { compare, index } = require(path.join(__dirname, '..', '..', '..', '.github', 'ci', 'db', 'schema-snapshot.cjs'));

const STAGING_MAJOR = '18';
const PRODUCTION_MAJOR = '17';
const MIGRATION_FILE = 'server/dbMigration/migrate_arch_inv11_invoicing.sql';
const MIGRATION_SHA256 = 'ad5bbc3526eecb3108ef0afd05e9c8476326feafccd1865cb06fd1ce03c822ea';
// The D3 correction (PR #43): two CHECK constraints replaced by looser ones. Applied to a staging database that already holds
// the invoicing tables, in a separate mode, with its own pinned content and its own expected schema before and after.
const DRAFT_VOID_FILE = 'server/dbMigration/migrate_arch_inv11_draft_void.sql';
const DRAFT_VOID_SHA256 = '76886fcb4a87ea02290c7f8b0a1c75826203fdfc14da6f3ff716264eb374f44a';
const DRAFT_VOID_CONSTRAINTS = ['constraint shipment_invoices.ck_si_customs_needs_supplier', 'constraint shipment_invoices.ck_si_supplier_authorization'];
const EXPECT_INVOICING = ['absent', 'present-before-draft-void', 'present'];

const INV11_TABLES = ['expense_allocation_lines', 'expense_allocation_runs', 'invoicing_settings', 'shipment_costing', 'shipment_documents',
  'shipment_expenses', 'shipment_invoice_lines', 'shipment_invoice_numbers', 'shipment_invoices', 'shipment_invoicing_audit', 'shipment_line_details'];
const INV11_FUNCTIONS = ['inv11_append_only', 'inv11_guard_invoice', 'inv11_guard_invoice_line'];

// Synthetic fixtures: shipments by reference number, artworks by title, and only while they are not on the website.
const TAG = 'STAG-INV11';
const ARTWORKS = `(SELECT id FROM artworks WHERE title LIKE '${TAG}%' AND show_on_website IS NOT TRUE)`;
const SHIPMENTS = `(SELECT id FROM shipments WHERE reference_number LIKE '${TAG}-%')`;
const EXPENSES = `(SELECT id FROM shipment_expenses WHERE shipment_id IN ${SHIPMENTS})`;
const INVOICES = `(SELECT id FROM shipment_invoices WHERE shipment_id IN ${SHIPMENTS})`;
// Which ADDED rows are authorized synthetic changes (SQL over the row "x"). A table not listed here may gain no row.
const SYNTHETIC_ROWS = {
  artworks: `x.id IN ${ARTWORKS}`,
  artwork_sizes: `x.artwork_id IN ${ARTWORKS}`,
  shipments: `x.id IN ${SHIPMENTS}`,
  shipment_items: `x.shipment_id IN ${SHIPMENTS} AND x.artwork_id IN ${ARTWORKS}`,
  physical_inventory: `x.shipment_id IN ${SHIPMENTS} AND x.artwork_id IN ${ARTWORKS}`,
  inventory_movements: `x.artwork_id IN ${ARTWORKS} AND (x.physical_inventory_id IS NULL OR x.physical_inventory_id IN (SELECT id FROM physical_inventory WHERE shipment_id IN ${SHIPMENTS} AND artwork_id IN ${ARTWORKS}))`,
  invoicing_settings: 'true', // the single global row of business details; only invented values may be entered
  shipment_costing: `x.shipment_id IN ${SHIPMENTS}`,
  shipment_line_details: `x.shipment_id IN ${SHIPMENTS}`,
  shipment_expenses: `x.shipment_id IN ${SHIPMENTS}`,
  shipment_invoices: `x.shipment_id IN ${SHIPMENTS}`,
  shipment_documents: `x.shipment_id IN ${SHIPMENTS}`,
  // Saving the global business details is recorded with shipment id 0 (it belongs to no shipment); nothing else may be.
  shipment_invoicing_audit: `x.shipment_id IN ${SHIPMENTS} OR (x.shipment_id = 0 AND x.action = 'INVOICE_SETTINGS_SAVED' AND x.invoice_id IS NULL AND x.expense_id IS NULL)`,
  expense_allocation_runs: `x.expense_id IN ${EXPENSES}`,
  expense_allocation_lines: `x.run_id IN (SELECT id FROM expense_allocation_runs WHERE expense_id IN ${EXPENSES})`,
  shipment_invoice_lines: `x.invoice_id IN ${INVOICES}`,
  shipment_invoice_numbers: `x.series_id IN ${INVOICES}`,
};
// Rows already carrying the tag. There must be none when the baseline is taken, so history is never called synthetic.
const TAG_COLLISION_SQL = `SELECT (SELECT count(*) FROM artworks WHERE title ILIKE '${TAG}%')::int AS artworks, (SELECT count(*) FROM shipments WHERE reference_number ILIKE '${TAG}%')::int AS shipments`;

const parseArgs = (argv) => {
  const flags = new Set(['verified-in-railway-staging', 'remove-config', 'self-test-loopback']);
  const values = new Set(['staging-host', 'staging-port', 'staging-db', 'staging-major', 'production-host', 'production-port', 'production-major',
    'config-file', 'expect-commit', 'expect-invoicing', 'baseline', 'backup-results', 'unchanged-since']);
  const o = { mode: argv[0] };
  const problems = [];
  if (!['apply', 'apply-draft-void', 'verify'].includes(o.mode)) problems.push('the first argument must be "apply", "apply-draft-void" or "verify"');
  for (let i = 1; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name && flags.has(name)) o[name] = true;
    else if (name && values.has(name) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { o[name] = argv[i + 1]; i += 1; }
    else problems.push(`unknown or incomplete argument number ${i + 1}`); // the text is not echoed: it could be a secret
  }
  return { options: o, problems };
};

// Rules of this release on top of stagingTarget.checkExpectations: pinned majors and an explicit order of the steps.
function checkRunExpectations(o) {
  const p = [];
  if (o['staging-major'] !== STAGING_MAJOR) p.push(`--staging-major must be ${STAGING_MAJOR} (staging)`);
  if (o['production-major'] !== PRODUCTION_MAJOR) p.push(`--production-major must be ${PRODUCTION_MAJOR} (production)`);
  if (!o['self-test-loopback']) {
    if (!o['verified-in-railway-staging']) p.push('--verified-in-railway-staging is required: the owner confirms in Railway that the endpoint is the STAGING database');
    if (!/^[0-9a-f]{40}$/.test(o['expect-commit'] || '')) p.push('--expect-commit (the full commit staging must be running) is required');
  }
  if (o.mode === 'apply') {
    if (!o.baseline) p.push('apply needs --baseline (the file written by "verify" before any synthetic data)');
    if (o['backup-results'] || o['unchanged-since'] || o['expect-invoicing']) p.push('apply takes only --baseline of the comparison options');
  }
  if (o.mode === 'apply-draft-void') {
    // The data must equal a freshly verified backup, so there is nothing to compare with except that backup.
    if (!o['backup-results']) p.push('apply-draft-void needs --backup-results (a backup taken just before, whose restore passed)');
    if (o.baseline || o['unchanged-since'] || o['expect-invoicing']) p.push('apply-draft-void takes only --backup-results of the comparison options');
  }
  if (o.mode === 'verify') {
    if (!EXPECT_INVOICING.includes(o['expect-invoicing'])) p.push(`verify needs --expect-invoicing ${EXPECT_INVOICING.join('|')}`);
    if (Boolean(o.baseline) === Boolean(o['backup-results'])) p.push('verify needs exactly one of --backup-results (capture the baseline) or --baseline (compare with it)');
    if (o['backup-results'] && o['expect-invoicing'] !== 'absent') p.push('the baseline is captured before the migration: --expect-invoicing absent');
    if (o['unchanged-since'] && !o.baseline) p.push('--unchanged-since needs --baseline');
  }
  return p;
}

const lfSha256 = (text) => crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');

function checkMigrationFile(text, reviewEntrySha, pinned = MIGRATION_SHA256) {
  const p = [];
  if (lfSha256(text) !== pinned) p.push('the migration file is not the reviewed content (SHA-256 differs from the pinned value)');
  if (reviewEntrySha !== pinned) p.push('.github/ci/db/migration-review.json does not record the pinned SHA-256 for the migration');
  return p;
}

// The draft-void migration may replace exactly its two constraints: nothing else is added, removed or changed.
function checkDraftVoidChange(before, after) {
  const d = compare(before, after);
  const p = [];
  if (d.onlyInA.length) p.push(`${d.onlyInA.length} existing schema object(s) disappeared`);
  if (d.onlyInB.length) p.push(`${d.onlyInB.length} new schema object(s) appeared`);
  const other = d.changed.filter((k) => !DRAFT_VOID_CONSTRAINTS.includes(k));
  if (other.length) p.push(`${other.length} schema object(s) other than the two constraints changed`);
  const missing = DRAFT_VOID_CONSTRAINTS.filter((k) => !d.changed.includes(k));
  if (missing.length) p.push(`${missing.length} of the two constraints did not change`);
  return p;
}

// Before and after the migration the data must be exactly the same, row for row, in every table (it changes no row).
const checkDataUnchanged = (diff) => {
  const p = [];
  if (diff.missingTables.length) p.push(`table(s) disappeared: ${diff.missingTables.join(', ')}`);
  if (diff.newTables.length) p.push(`new table(s): ${diff.newTables.join(', ')}`);
  for (const [t, d] of Object.entries(diff.tables)) p.push(`${t}: ${d.added.length} added, ${d.changed.length} changed, ${d.removed.length} removed`);
  return p;
};

// Every schema key (column, constraint, index, sequence, trigger, function) that belongs to ARCH-INV-11.
function inv11Keys(snapshot) {
  return [...index(snapshot).keys()].filter((key) => {
    const [kind, rest] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)];
    if (kind === 'function') return INV11_FUNCTIONS.includes(rest.slice(0, rest.indexOf('(')));
    if (kind === 'sequence' || kind === 'sequence-owner') return INV11_TABLES.some((t) => rest === `${t}_id_seq`);
    return INV11_TABLES.includes(rest.split('.')[0]);
  }).sort();
}

const describeDiff = (d) => `${d.onlyInA.length} missing, ${d.onlyInB.length} extra, ${d.changed.length} changed`
  + [...d.onlyInA, ...d.onlyInB, ...d.changed].slice(0, 5).map((k) => ` [${k}]`).join('');

// "present": the schema is exactly the repository schema. "absent": it is exactly that minus every ARCH-INV-11 object.
function checkSchemaState(actual, state, expected) {
  const d = compare(expected, actual);
  if (state === 'present') return d.same ? [] : [`the schema is not the reviewed schema with the migration (${describeDiff(d)})`];
  const wanted = inv11Keys(expected);
  const exact = !d.onlyInB.length && !d.changed.length && JSON.stringify(d.onlyInA) === JSON.stringify(wanted);
  return exact ? [] : [`the schema is not the reviewed schema without the migration (${describeDiff(d)}; expected exactly ${wanted.length} missing)`];
}

// What the migration did to the schema: only ARCH-INV-11 objects may appear, nothing may disappear or change.
function checkAdditive(before, after) {
  const d = compare(before, after);
  const allowed = new Set(inv11Keys(after));
  const p = [];
  if (d.onlyInA.length) p.push(`${d.onlyInA.length} existing schema object(s) disappeared`);
  if (d.changed.length) p.push(`${d.changed.length} existing schema object(s) changed`);
  const foreign = d.onlyInB.filter((k) => !allowed.has(k));
  if (foreign.length) p.push(`${foreign.length} new object(s) are not ARCH-INV-11 objects`);
  return { problems: p, added: d.onlyInB.length };
}

// The same table fingerprint as run_staging_backup.js: md5 of the row hashes in ASCII order.
const tableFingerprint = (rows) => crypto.createHash('md5').update(Object.values(rows).sort().join('')).digest('hex');

// The database being read must still be the one the verified backup holds.
function checkAgainstBackup(snapshot, results) {
  if (!results || !results.restore || results.restore.verdict !== 'PASS') return ['the backup results do not record a PASSED restore verification'];
  if (results.stagingUnchangedAfterwards !== true) return ['staging changed while that backup was taken'];
  const p = [];
  const names = Object.keys(snapshot.tables).sort();
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(results.fingerprints || {}).sort())) p.push('the backup holds a different set of tables');
  const differing = names.filter((t) => results.fingerprints && results.fingerprints[t] !== undefined && tableFingerprint(snapshot.tables[t].rows) !== results.fingerprints[t]);
  if (differing.length) p.push(`data changed since the backup in: ${differing.join(', ')}`);
  return p;
}

// Row-level differences. Keys are primary key values as JSON text; no business value is held or reported.
function diffRows(before, after) {
  const out = { missingTables: [], newTables: [], tables: {} };
  for (const t of Object.keys(before.tables)) if (!after.tables[t]) out.missingTables.push(t);
  for (const t of Object.keys(after.tables)) {
    const a = before.tables[t] ? before.tables[t].rows : null;
    if (!a) out.newTables.push(t);
    const b = after.tables[t].rows;
    const d = { added: Object.keys(b).filter((k) => !a || a[k] === undefined), removed: a ? Object.keys(a).filter((k) => b[k] === undefined) : [],
      changed: a ? Object.keys(a).filter((k) => b[k] !== undefined && b[k] !== a[k]) : [] };
    if (d.added.length || d.removed.length || d.changed.length) out.tables[t] = d;
  }
  return out;
}

const list = (keys) => keys.slice(0, 5).join(' ') + (keys.length > 5 ? ' …' : '');

// Baseline comparison: no pre-existing row changed or removed; every added row is a classified synthetic one.
function checkPreserved(diff, syntheticKeys) {
  const p = [];
  if (diff.missingTables.length) p.push(`table(s) disappeared: ${diff.missingTables.join(', ')}`);
  const foreignTables = diff.newTables.filter((t) => !INV11_TABLES.includes(t));
  if (foreignTables.length) p.push(`unexpected new table(s): ${foreignTables.join(', ')}`);
  for (const [t, d] of Object.entries(diff.tables)) {
    if (d.changed.length) p.push(`${t}: ${d.changed.length} pre-existing row(s) changed ${list(d.changed)}`);
    if (d.removed.length) p.push(`${t}: ${d.removed.length} pre-existing row(s) removed ${list(d.removed)}`);
    const allowed = new Set(syntheticKeys[t] || []);
    const other = d.added.filter((k) => !allowed.has(k));
    if (other.length) p.push(`${t}: ${other.length} new row(s) are NOT tagged synthetic records ${list(other)}`);
  }
  return p;
}

// Strict comparison: outside the ARCH-INV-11 tables nothing at all differs (invoicing changes no business record).
function checkBusinessIdentical(diff) {
  const p = [];
  if (diff.missingTables.length) p.push(`table(s) disappeared: ${diff.missingTables.join(', ')}`);
  for (const [t, d] of Object.entries(diff.tables)) {
    if (INV11_TABLES.includes(t)) continue;
    p.push(`${t}: ${d.added.length} added, ${d.changed.length} changed, ${d.removed.length} removed ${list([...d.added, ...d.changed, ...d.removed])}`);
  }
  return p;
}

const targetId = (t) => crypto.createHash('sha256').update(`${t.host}:${t.port}/${t.database}`).digest('hex').slice(0, 16);

// A saved snapshot is usable only for the database it was taken from.
function checkSnapshotFile(file, kind, target) {
  if (!file || file.kind !== kind || !file.tables) return [`the file is not a ${kind} snapshot written by this runner`];
  if (file.targetId !== targetId(target)) return [`the ${kind} snapshot was taken from a different database`];
  return [];
}

module.exports = {
  STAGING_MAJOR, PRODUCTION_MAJOR, MIGRATION_FILE, MIGRATION_SHA256, DRAFT_VOID_FILE, DRAFT_VOID_SHA256, DRAFT_VOID_CONSTRAINTS, EXPECT_INVOICING, checkDraftVoidChange, checkDataUnchanged, INV11_TABLES, INV11_FUNCTIONS, TAG, SYNTHETIC_ROWS, TAG_COLLISION_SQL,
  parseArgs, checkRunExpectations, lfSha256, checkMigrationFile, inv11Keys, checkSchemaState, checkAdditive, tableFingerprint,
  checkAgainstBackup, diffRows, checkPreserved, checkBusinessIdentical, targetId, checkSnapshotFile,
};
