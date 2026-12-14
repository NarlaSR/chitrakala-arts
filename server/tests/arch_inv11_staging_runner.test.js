'use strict';
// ARCH-INV-11: the decisions of the staging migration runner (server/scripts/staging/inv11StagingChecks.js).
// Database-free. The runner itself is rehearsed against a throwaway PostgreSQL 18 cluster by
// server/scripts/staging/selftest_inv11_runner.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const C = require('../scripts/staging/inv11StagingChecks');
const BEFORE_DRAFT_VOID = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'staging', 'expected-schema', 'before-draft-void.json'), 'utf8'));

const ROOT = path.resolve(__dirname, '..', '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const expected = JSON.parse(read('server/scripts/staging/expected-schema/after-draft-void.json')); // the schema of that release
const clone = (x) => JSON.parse(JSON.stringify(x));
const without = (schema) => {
  const s = clone(schema);
  const inv = (t) => C.INV11_TABLES.includes(t);
  s.tables = s.tables.filter((c) => !inv(c.table));
  s.constraints = s.constraints.filter((c) => !inv(c.table));
  s.indexes = s.indexes.filter((c) => !inv(c.table));
  s.triggers = s.triggers.filter((c) => !inv(c.table));
  s.sequences = s.sequences.filter((c) => !C.INV11_TABLES.some((t) => c.name === `${t}_id_seq`));
  s.sequence_owners = s.sequence_owners.filter((c) => !inv(c.table));
  s.functions = s.functions.filter((c) => !C.INV11_FUNCTIONS.includes(c.name));
  return s;
};

const HOSTED = { mode: 'apply', 'staging-major': '18', 'production-major': '17', 'verified-in-railway-staging': true, 'expect-commit': 'a'.repeat(40), baseline: 'b.json' };

test('arguments: only apply and verify, no unknown option, and unknown text is never echoed', () => {
  assert.deepEqual(C.parseArgs(['apply', '--baseline', 'b.json', '--remove-config']).problems, []);
  assert.match(C.parseArgs(['rollback']).problems.join(), /apply", "apply-draft-void" or "verify/);
  const bad = C.parseArgs(['verify', '--database-url', 'invented-value-not-to-echo']).problems.join();
  assert.match(bad, /unknown or incomplete/);
  assert.ok(!bad.includes('invented-value-not-to-echo'));
  assert.match(C.parseArgs(['apply', '--baseline', '--remove-config']).problems.join(), /incomplete/);
});

test('expectations: PostgreSQL 18 and 17 are pinned, and a hosted run needs the confirmation and the commit', () => {
  assert.deepEqual(C.checkRunExpectations(HOSTED), []);
  assert.match(C.checkRunExpectations({ ...HOSTED, 'staging-major': '17', 'production-major': '18' }).join(), /must be 18.*must be 17/);
  assert.match(C.checkRunExpectations({ ...HOSTED, 'verified-in-railway-staging': false }).join(), /verified-in-railway-staging/);
  assert.match(C.checkRunExpectations({ ...HOSTED, 'expect-commit': '3237ed4' }).join(), /full commit/);
});

test('expectations: apply needs the baseline; verify needs an expected state and exactly one of backup or baseline', () => {
  assert.match(C.checkRunExpectations({ ...HOSTED, baseline: undefined }).join(), /apply needs --baseline/);
  const v = { ...HOSTED, mode: 'verify', 'expect-invoicing': 'absent' };
  assert.deepEqual(C.checkRunExpectations(v), []);
  assert.deepEqual(C.checkRunExpectations({ ...v, baseline: undefined, 'backup-results': 'r.json' }), []);
  assert.match(C.checkRunExpectations({ ...v, 'expect-invoicing': undefined }).join(), /absent\|present-before-draft-void\|present/);
  assert.match(C.checkRunExpectations({ ...v, 'backup-results': 'r.json' }).join(), /exactly one/);
  assert.match(C.checkRunExpectations({ ...v, baseline: undefined }).join(), /exactly one/);
  assert.match(C.checkRunExpectations({ ...v, baseline: undefined, 'backup-results': 'r.json', 'expect-invoicing': 'present' }).join(), /before the migration/);
});

test('expectations: apply-draft-void needs a just-verified backup and nothing else to compare with', () => {
  const d = { ...HOSTED, mode: 'apply-draft-void', baseline: undefined, 'backup-results': 'r.json' };
  assert.deepEqual(C.checkRunExpectations(d), []);
  assert.match(C.checkRunExpectations({ ...d, 'backup-results': undefined }).join(), /needs --backup-results/);
  assert.match(C.checkRunExpectations({ ...d, baseline: 'b.json' }).join(), /takes only --backup-results/);
  assert.match(C.checkRunExpectations({ ...d, 'expect-invoicing': 'present' }).join(), /takes only --backup-results/);
  assert.match(C.checkRunExpectations({ ...d, 'staging-major': '17' }).join(), /must be 18/);
});

test('draft-void migration file: only the reviewed content, matching the review register', () => {
  const sql = read(C.DRAFT_VOID_FILE);
  const review = JSON.parse(read('.github/ci/db/migration-review.json')).files.find((f) => f.file === C.DRAFT_VOID_FILE);
  assert.deepEqual(C.checkMigrationFile(sql, review.sha256, C.DRAFT_VOID_SHA256), []);
  assert.match(C.checkMigrationFile(`${sql}\nDROP TABLE shipments;`, review.sha256, C.DRAFT_VOID_SHA256).join(), /not the reviewed content/);
  assert.match(C.checkMigrationFile(read(C.MIGRATION_FILE), review.sha256, C.DRAFT_VOID_SHA256).join(), /not the reviewed content/, 'the invoicing migration is not accepted in its place');
  assert.match(C.checkMigrationFile(sql, 'x', C.DRAFT_VOID_SHA256).join(), /migration-review/);
});

test('schema: before and after the draft-void migration differ in exactly its two constraints', () => {
  assert.deepEqual(C.checkSchemaState(BEFORE_DRAFT_VOID, 'present', BEFORE_DRAFT_VOID), []);
  assert.ok(C.checkSchemaState(BEFORE_DRAFT_VOID, 'present', expected).length, 'staging today is not the final schema');
  assert.ok(C.checkSchemaState(expected, 'present', BEFORE_DRAFT_VOID).length, 'nor the final schema the earlier one');
  assert.equal(C.inv11Keys(BEFORE_DRAFT_VOID).length, 258);
  assert.deepEqual(C.checkDraftVoidChange(BEFORE_DRAFT_VOID, expected), []);
  assert.match(C.checkDraftVoidChange(BEFORE_DRAFT_VOID, BEFORE_DRAFT_VOID).join(), /did not change/);
  const extra = clone(expected);
  extra.indexes.push({ table: 'shipments', name: 'idx_other', definition: 'CREATE INDEX idx_other ON public.shipments (id)' });
  assert.match(C.checkDraftVoidChange(BEFORE_DRAFT_VOID, extra).join(), /1 new schema object/);
  const dropped = clone(expected);
  dropped.tables = dropped.tables.filter((c) => !(c.table === 'shipments' && c.column === 'notes'));
  assert.match(C.checkDraftVoidChange(BEFORE_DRAFT_VOID, dropped).join(), /disappeared/);
  const other = clone(expected);
  const c0 = other.constraints.find((c) => c.name === 'shipment_invoices_currency_check');
  c0.definition = c0.definition.replace('USD', 'EUR');
  assert.match(C.checkDraftVoidChange(BEFORE_DRAFT_VOID, other).join(), /other than the two constraints/);
});

test('rows: the draft-void migration may change no row of any table', () => {
  assert.deepEqual(C.checkDataUnchanged(C.diffRows(before, before)), []);
  assert.match(C.checkDataUnchanged(C.diffRows(before, snap({ shipments: { '[1]': 'a', '[2]': 'X' }, order_requests: { '[1]': 'c' } }))).join(), /shipments: 0 added, 1 changed/);
  assert.match(C.checkDataUnchanged(C.diffRows(before, snap({ shipments: { '[1]': 'a', '[2]': 'b', '[3]': 'n' }, order_requests: { '[1]': 'c' } }))).join(), /1 added/);
  assert.match(C.checkDataUnchanged(C.diffRows(before, snap({ shipments: { '[1]': 'a' }, order_requests: { '[1]': 'c' } }))).join(), /1 removed/);
});

test('migration file: only the reviewed content, matching the review register', () => {
  const sql = read(C.MIGRATION_FILE);
  const review = JSON.parse(read('.github/ci/db/migration-review.json')).files.find((f) => f.file === C.MIGRATION_FILE);
  assert.deepEqual(C.checkMigrationFile(sql, review.sha256), []);
  assert.deepEqual(C.checkMigrationFile(sql.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n'), review.sha256), [], 'line endings do not matter');
  assert.match(C.checkMigrationFile(`${sql}\nDELETE FROM shipments;`, review.sha256).join(), /not the reviewed content/);
  assert.match(C.checkMigrationFile(sql, 'x').join(), /migration-review/);
});

test('schema: the migration accounts for exactly 258 objects, and each state must match exactly', () => {
  assert.equal(C.inv11Keys(expected).length, 258);
  assert.deepEqual(C.checkSchemaState(expected, 'present', expected), []);
  assert.deepEqual(C.checkSchemaState(without(expected), 'absent', expected), []);
  assert.ok(C.checkSchemaState(without(expected), 'present', expected).length);
  assert.ok(C.checkSchemaState(expected, 'absent', expected).length);
  const partial = clone(expected);
  partial.triggers = partial.triggers.filter((t) => t.name !== 'trg_inv11_audit_permanent');
  assert.ok(C.checkSchemaState(partial, 'present', expected).length, 'a partly applied migration is not "present"');
  assert.ok(C.checkSchemaState(partial, 'absent', expected).length, 'nor "absent"');
  const drift = without(expected);
  drift.tables = drift.tables.filter((c) => !(c.table === 'shipments' && c.column === 'notes'));
  assert.ok(C.checkSchemaState(drift, 'absent', expected).length, 'drift elsewhere is refused');
});

test('schema: additive means new ARCH-INV-11 objects only', () => {
  assert.deepEqual(C.checkAdditive(without(expected), expected), { problems: [], added: 258 });
  const dropped = clone(expected);
  dropped.tables = dropped.tables.filter((c) => !(c.table === 'shipments' && c.column === 'notes'));
  assert.match(C.checkAdditive(without(expected), dropped).problems.join(), /disappeared/);
  const extra = clone(expected);
  extra.indexes.push({ table: 'shipments', name: 'idx_other', definition: 'CREATE INDEX idx_other ON public.shipments (id)' });
  assert.match(C.checkAdditive(without(expected), extra).problems.join(), /not ARCH-INV-11/);
});

const snap = (tables) => ({ tables: Object.fromEntries(Object.entries(tables).map(([t, rows]) => [t, { pk: ['id'], rows }])) });
const before = snap({ shipments: { '[1]': 'a', '[2]': 'b' }, order_requests: { '[1]': 'c' } });

test('rows: unchanged data and tagged synthetic additions pass', () => {
  const after = snap({ shipments: { '[1]': 'a', '[2]': 'b', '[3]': 'n' }, order_requests: { '[1]': 'c' }, shipment_expenses: { '[1]': 'e' } });
  const diff = C.diffRows(before, after);
  assert.deepEqual(C.checkPreserved(diff, { shipments: ['[3]'], shipment_expenses: ['[1]'] }), []);
  assert.deepEqual(diff.newTables, ['shipment_expenses']);
});

test('rows: a changed, removed or unclassified record fails, also when synthetic ones sit beside it', () => {
  const check = (tables, synthetic = {}) => C.checkPreserved(C.diffRows(before, snap(tables)), synthetic).join();
  const same = { shipments: { '[1]': 'a', '[2]': 'b' }, order_requests: { '[1]': 'c' } };
  assert.match(check({ ...same, shipments: { '[1]': 'a', '[2]': 'CHANGED' } }), /pre-existing row\(s\) changed/);
  assert.match(check({ ...same, shipments: { '[1]': 'a' } }), /removed/);
  assert.match(check({ ...same, shipments: { ...same.shipments, '[3]': 'n', '[4]': 'm' } }, { shipments: ['[3]'] }), /1 new row\(s\) are NOT tagged/);
  assert.match(check({ ...same, order_requests: { '[1]': 'c', '[2]': 'd' } }), /order_requests/);
  assert.match(check({ shipments: same.shipments }), /disappeared/);
  assert.match(check({ ...same, surprise: { '[1]': 'z' } }), /unexpected new table/);
  assert.equal(C.SYNTHETIC_ROWS.users, undefined);
  assert.equal(C.SYNTHETIC_ROWS.order_requests, undefined);
  assert.equal(C.SYNTHETIC_ROWS.pricing_settings, undefined);
});

test('rows: the strict comparison allows differences only in the ARCH-INV-11 tables', () => {
  const invoicing = snap({ shipments: { '[1]': 'a', '[2]': 'b' }, order_requests: { '[1]': 'c' }, shipment_invoices: { '[1]': 'i' } });
  assert.deepEqual(C.checkBusinessIdentical(C.diffRows(before, invoicing)), []);
  const added = snap({ shipments: { '[1]': 'a', '[2]': 'b', '[3]': 'n' }, order_requests: { '[1]': 'c' } });
  assert.match(C.checkBusinessIdentical(C.diffRows(before, added)).join(), /shipments: 1 added/);
});

test('backup: the data must equal a backup whose restore passed and during which staging did not change', () => {
  const results = { restore: { verdict: 'PASS' }, stagingUnchangedAfterwards: true,
    fingerprints: { shipments: C.tableFingerprint(before.tables.shipments.rows), order_requests: C.tableFingerprint(before.tables.order_requests.rows) } };
  assert.deepEqual(C.checkAgainstBackup(before, results), []);
  assert.match(C.checkAgainstBackup(snap({ shipments: { '[1]': 'a' }, order_requests: { '[1]': 'c' } }), results).join(), /changed since the backup in: shipments/);
  assert.match(C.checkAgainstBackup(before, { ...results, restore: { verdict: 'FAIL' } }).join(), /PASSED/);
  assert.match(C.checkAgainstBackup(before, { ...results, stagingUnchangedAfterwards: false }).join(), /changed while/);
  assert.match(C.checkAgainstBackup(snap({ shipments: before.tables.shipments.rows }), results).join(), /different set of tables/);
});

test('saved snapshots: only the right kind from the same database', () => {
  const target = { host: 'stage.example.net', port: '41000', database: 'railway' };
  const file = { kind: 'baseline', targetId: C.targetId(target), tables: {} };
  assert.deepEqual(C.checkSnapshotFile(file, 'baseline', target), []);
  assert.match(C.checkSnapshotFile(file, 'post-migration', target).join(), /not a post-migration snapshot/);
  assert.match(C.checkSnapshotFile(file, 'baseline', { ...target, port: '41001' }).join(), /different database/);
});
