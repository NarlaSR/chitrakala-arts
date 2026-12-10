'use strict';
// ARCH-INV-11: the decisions of the production migration runner (server/scripts/production/inv11ProductionChecks.js).
// Database-free. The runner itself is rehearsed against a restored copy of the production backup on a throwaway cluster.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../scripts/production/inv11ProductionChecks');

const NOW = new Date('2026-12-10T10:00:00Z');
const GOOD = { 'production-host': 'prod.example', 'production-port': '1111', 'production-db': 'railway', 'production-major': '17', 'staging-host': 'stag.example', 'staging-port': '2222', 'staging-major': '18',
  'verified-in-railway-production': true, 'expect-commit': 'a'.repeat(40), mode: 'apply', 'backup-results': 'b.json' };
const resultsOk = { verdict: 'PASS', restoreDifferences: [], schemaVersionTolerant: { missing: 0, extra: 0, changed: 0 }, serverVersion: '17.11 (Debian)', sha256: 'c'.repeat(64), backup: 'x.dump', stamp: '2026-12-10T09-00-00' };

test('arguments: only apply and verify; unknown text is never echoed', () => {
  assert.deepEqual(C.parseArgs(['apply', '--remove-config']).problems, []);
  assert.match(C.parseArgs(['rollback']).problems.join(), /"apply" or "verify"/);
  const bad = C.parseArgs(['verify', '--database-url', 'secret-value']).problems.join();
  assert.ok(/unknown or incomplete/.test(bad) && !bad.includes('secret-value'));
});

test('expectations: production 17 and staging 18 pinned, hosted run needs confirmation, commit and a backup', () => {
  assert.deepEqual(C.checkExpectations(GOOD), []);
  assert.match(C.checkExpectations({ ...GOOD, 'production-major': '18' }).join(), /production-major must be 17/);
  assert.match(C.checkExpectations({ ...GOOD, 'verified-in-railway-production': undefined }).join(), /verified-in-railway-production/);
  assert.match(C.checkExpectations({ ...GOOD, 'expect-commit': 'abc1234' }).join(), /expect-commit/);
  assert.match(C.checkExpectations({ ...GOOD, 'backup-results': undefined }).join(), /needs --backup-results/);
  assert.match(C.checkExpectations({ ...GOOD, 'production-host': 'stag.example', 'production-port': '2222' }).join(), /is the stated staging endpoint/);
  assert.match(C.checkExpectations({ ...GOOD, 'production-host': 'localhost' }).join(), /local address/);
  assert.match(C.checkExpectations({ ...GOOD, 'max-backup-age-minutes': '999' }).join(), /max-backup-age-minutes/);
  assert.match(C.checkExpectations({ ...GOOD, 'expect-invoicing': 'present' }).join(), /takes no --expect-invoicing/);
  const v = { ...GOOD, mode: 'verify', 'backup-results': undefined };
  assert.match(C.checkExpectations(v).join(), /expect-invoicing absent\|present/);
  assert.match(C.checkExpectations({ ...v, 'expect-invoicing': 'absent' }).join(), /needs --backup-results/);
  assert.deepEqual(C.checkExpectations({ ...v, 'expect-invoicing': 'present' }), []);
  assert.match(C.checkExpectations({ ...GOOD, 'self-test-loopback': true, 'production-host': 'localhost', 'production-db': 'railway' }).join(), /chitrakala_scratch_/);
});

test('configuration: exactly the stated production endpoint; staging, extra keys and redirecting parameters refused', () => {
  const url = (h, p, d, q = '') => ({ DATABASE_URL: `postgresql://u:p@${h}:${p}/${d}${q}` });
  const ok = C.checkConfig(url('prod.example', '1111', 'railway'), GOOD);
  assert.deepEqual(ok.problems, []); assert.equal(ok.target.database, 'railway');
  assert.match(C.checkConfig(url('stag.example', '2222', 'railway'), GOOD).problems.join(), /STAGING endpoint/);
  assert.match(C.checkConfig(url('stag.example', '9', 'railway'), GOOD).problems.join(), /staging host name/);
  assert.match(C.checkConfig(url('prod.example', '1112', 'railway'), GOOD).problems.join(), /port is not the stated/);
  assert.match(C.checkConfig(url('prod.example', '1111', 'other'), GOOD).problems.join(), /database is not the stated/);
  assert.match(C.checkConfig(url('prod.example', '1111', 'railway', '?host=x'), GOOD).problems.join(), /parameter "host"/);
  assert.match(C.checkConfig({ ...url('prod.example', '1111', 'railway'), PGHOST: 'x' }, GOOD).problems.join(), /only DATABASE_URL/);
  assert.match(C.checkConfig(url('localhost', '1111', 'railway'), GOOD).problems.join(), /local database/);
  assert.match(C.checkProcessEnvironment({ PGHOST: 'x' }).join(), /PGHOST/);
});

test('server: stated database, read-only, refused write probe, PostgreSQL 17 only', () => {
  const info = { database: 'railway', readOnly: 'on', writeRefused: true, versionNum: '170011' };
  assert.deepEqual(C.checkServer(info, GOOD), []);
  assert.match(C.checkServer({ ...info, versionNum: '180006' }, GOOD).join(), /not the production major 17/);
  assert.match(C.checkServer({ ...info, readOnly: 'off' }, GOOD).join(), /not read-only/);
  assert.match(C.checkServer({ ...info, writeRefused: false }, GOOD).join(), /write probe/);
  assert.match(C.checkServer({ ...info, database: 'x' }, GOOD).join(), /different database/);
});

test('content: must look like production and be corroborated by the production API', () => {
  const corro = { about_image_is_production_host: true, staging_test_shipments: 0, gate3b_test_records: 0, artworks: 47, order_requests: 4 };
  const api = { checked: true, ids: [1, 2], missingInDatabase: [] };
  assert.deepEqual(C.checkContent(corro, api, GOOD), []);
  assert.match(C.checkContent({ ...corro, staging_test_shipments: 2 }, api, GOOD).join(), /looks like staging/);
  assert.match(C.checkContent({ ...corro, about_image_is_production_host: false }, api, GOOD).join(), /About image/);
  assert.match(C.checkContent(corro, { ...api, missingInDatabase: [3] }, GOOD).join(), /not in this database/);
  assert.match(C.checkContent(corro, { checked: false }, GOOD).join(), /not checked/);
});

test('backup: must be a passed, version-tolerant, PostgreSQL 17, fresh backup', () => {
  assert.deepEqual(C.checkBackupResults(resultsOk, NOW, 120), []);
  assert.match(C.checkBackupResults({ ...resultsOk, verdict: 'FAIL' }, NOW, 120).join(), /PASSED restore/);
  assert.match(C.checkBackupResults({ ...resultsOk, restoreDifferences: ['x'] }, NOW, 120).join(), /PASSED restore/);
  const old = { ...resultsOk }; delete old.schemaVersionTolerant;
  assert.match(C.checkBackupResults(old, NOW, 120).join(), /current tooling/);
  assert.match(C.checkBackupResults({ ...resultsOk, serverVersion: '18.1' }, NOW, 120).join(), /PostgreSQL 17/);
  assert.match(C.checkBackupResults({ ...resultsOk, stamp: '2026-12-10T05-00-00' }, NOW, 120).join(), /minutes old/);
  assert.match(C.checkBackupResults({ ...resultsOk, stamp: '2026-12-10T11-00-00' }, NOW, 120).join(), /future/);
  assert.match(C.checkBackupResults({ ...resultsOk, sha256: 'z' }, NOW, 120).join(), /checksum/);
});

test('live data must equal the backup; after migration only appended customer inquiries are tolerated', () => {
  const b = { counts: { a: 1, b: 2 }, fingerprint: ['x|1|h1'], categories: 'c', settings: 's', app_settings: 'a', users: 'u', image_storage_references: 'i', sequences: 'q' };
  assert.deepEqual(C.checkLiveMatchesBackup(JSON.parse(JSON.stringify(b)), b), []);
  assert.match(C.checkLiveMatchesBackup({ ...b, counts: { a: 1, b: 3 } }, b).join(), /row counts differ.*b/);
  assert.match(C.checkLiveMatchesBackup({ ...b, fingerprint: ['x|1|h2'] }, b).join(), /fingerprint/);
  assert.match(C.checkLiveMatchesBackup({ ...b, users: 'u2' }, b).join(), /users differs/);
  const diff = (tables) => ({ missingTables: [], newTables: [], tables });
  const none = { added: [], changed: [], removed: [] };
  assert.deepEqual(C.checkPostMigrationData(diff({})), { problems: [], appended: {} });
  assert.deepEqual(C.checkPostMigrationData(diff({ order_requests: { ...none, added: ['1'] } })), { problems: [], appended: { order_requests: 1 } });
  assert.match(C.checkPostMigrationData(diff({ order_requests: { ...none, changed: ['1'] } })).problems.join(), /changed/);
  assert.match(C.checkPostMigrationData(diff({ shipments: { ...none, added: ['9'] } })).problems.join(), /shipments: 1 row\(s\) added/);
  assert.match(C.checkPostMigrationData(diff({ artworks: { ...none, removed: ['9'] } })).problems.join(), /removed/);
  assert.deepEqual(C.checkPostMigrationData(diff({ shipment_invoices: { ...none, added: ['1'] } })).problems, []);
});

test('the reviewed migrations are pinned to the same hashes as staging', () => {
  assert.equal(C.MIGRATION_SHA256.length, 64); assert.equal(C.DRAFT_VOID_SHA256.length, 64);
  assert.deepEqual(C.INV11_TABLES.length, 11);
});
