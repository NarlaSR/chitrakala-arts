'use strict';
// ARCH-CICD-01 Phase 3, step S2: the staging backup runner's target checks (server/scripts/staging/stagingTarget.js).
// Database-free: pure functions only. Every refusal the runner relies on is exercised here.
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('../scripts/staging/stagingTarget');

const E = { stagingHost: 'stage.proxy.example.net', stagingPort: '41000', stagingDb: 'railway', stagingMajor: '18',
  productionHost: 'prod.proxy.example.net', productionPort: '54000', productionMajor: '17' };
const url = (over = {}) => {
  const o = { user: 'postgres', pw: 's3cret-Value', host: E.stagingHost, port: E.stagingPort, db: E.stagingDb, q: '', ...over };
  return `postgresql://${o.user}:${o.pw}@${o.host}${o.port ? ':' + o.port : ''}/${o.db}${o.q}`;
};
const cfg = (over, extra = {}) => T.checkConfig({ DATABASE_URL: url(over), ...extra }, E);

test('expectations: complete, consistent ones pass; missing or contradictory ones are refused', () => {
  assert.deepEqual(T.checkExpectations(E), []);
  for (const k of Object.keys(E)) assert.ok(T.checkExpectations({ ...E, [k]: '' }).length > 0, `missing ${k} is refused`);
  assert.match(T.checkExpectations({ ...E, productionHost: E.stagingHost, productionPort: E.stagingPort }).join(), /staging endpoint is the stated production endpoint/);
  assert.match(T.checkExpectations({ ...E, productionMajor: '18' }).join(), /same PostgreSQL major/);
  assert.match(T.checkExpectations({ ...E, stagingHost: 'localhost' }).join(), /local address/);
  assert.match(T.checkExpectations({ ...E, stagingPort: '99999' }).join(), /port/);
});

test('expectations: the loopback self-test needs a loopback host and a chitrakala_scratch_* database', () => {
  const S = { ...E, stagingHost: '127.0.0.1', stagingDb: 'chitrakala_scratch_fakestaging', selfTestLoopback: true };
  assert.deepEqual(T.checkExpectations(S), []);
  assert.match(T.checkExpectations({ ...S, stagingHost: E.stagingHost }).join(), /needs a loopback staging host/);
  assert.match(T.checkExpectations({ ...S, stagingDb: 'chitrakala_dev' }).join(), /chitrakala_scratch_/);
});

test('environment: any variable that could redirect a PostgreSQL client is refused', () => {
  assert.deepEqual(T.checkProcessEnvironment({ PATH: 'x' }), []);
  for (const k of T.REDIRECTING_ENV) assert.ok(T.checkProcessEnvironment({ [k]: 'x' }).length === 1, `${k} is refused`);
  assert.deepEqual(T.checkProcessEnvironment({ PGHOST: '  ' }), [], 'an empty value redirects nothing');
});

test('configuration: the stated staging endpoint passes and yields the connection parts', () => {
  const r = cfg();
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.target, { host: E.stagingHost, port: E.stagingPort, database: 'railway', user: 'postgres', password: 's3cret-Value' });
  assert.deepEqual(cfg({ q: '?sslmode=require' }).problems, []);
});

test('configuration: the production endpoint is refused, also by host name alone', () => {
  assert.match(cfg({ host: E.productionHost, port: E.productionPort }).problems.join(), /PRODUCTION endpoint/);
  assert.match(cfg({ host: E.productionHost }).problems.join(), /production host name/);
  assert.equal(cfg({ host: E.productionHost, port: E.productionPort }).target, null);
});

test('configuration: unknown, local or mismatched targets are refused', () => {
  assert.match(cfg({ host: 'other.example.net' }).problems.join(), /not the stated staging host/);
  assert.match(cfg({ port: '41001' }).problems.join(), /not the stated staging port/);
  assert.match(cfg({ port: '' }).problems.join(), /no explicit port/);
  assert.match(cfg({ db: 'postgres' }).problems.join(), /not the stated staging database/);
  assert.match(cfg({ host: 'localhost' }).problems.join(), /local database/);
  assert.match(cfg({ host: '127.0.0.1' }).problems.join(), /local database/);
  assert.match(cfg({ pw: '' }).problems.join(), /no user or no password/);
  assert.match(T.checkConfig({ DATABASE_URL: url().replace(/^postgresql:/, 'mysql:') }, E).problems.join(), /not a PostgreSQL URL/);
  assert.match(T.checkConfig({ DATABASE_URL: 'not a url' }, E).problems.join(), /not a valid URL/);
  assert.match(T.checkConfig({}, E).problems.join(), /no DATABASE_URL/);
});

test('configuration: ambiguous files and redirecting parameters are refused', () => {
  assert.match(cfg({}, { DATABASE_PUBLIC_URL: url() }).problems.join(), /only DATABASE_URL/);
  assert.match(cfg({}, { PGHOST: E.productionHost }).problems.join(), /only DATABASE_URL/);
  for (const q of ['?host=prod.proxy.example.net', '?hostaddr=10.0.0.1', '?options=-c%20x%3Dy', '?service=prod', '?port=54000', '?sslmode=disable']) {
    assert.match(cfg({ q }).problems.join(), /can redirect or alter/, q);
  }
  assert.match(T.checkConfig({ DATABASE_URL: url({ port: `${E.stagingPort},${E.productionHost}:${E.productionPort}` }) }, E).problems.join(), /more than one host|not a valid URL/);
});

test('configuration: problem messages never contain the password', () => {
  const all = [cfg({ host: E.productionHost, port: E.productionPort }), cfg({ q: '?host=x' }), cfg({ db: 'postgres' }), cfg({}, { X: '1' })].flatMap((r) => r.problems).join('\n');
  assert.ok(!all.includes('s3cret-Value'));
});

test('server: the stated database, a read-only session, a refused write and the staging major are all required', () => {
  const ok = { database: 'railway', readOnly: 'on', writeRefused: true, versionNum: '180004' };
  assert.deepEqual(T.checkServer(ok, E), []);
  assert.match(T.checkServer({ ...ok, database: 'other' }, E).join(), /different database/);
  assert.match(T.checkServer({ ...ok, readOnly: 'off' }, E).join(), /not read-only/);
  assert.match(T.checkServer({ ...ok, writeRefused: false }, E).join(), /write probe was not refused/);
  assert.match(T.checkServer({ ...ok, versionNum: '170011' }, E).join(), /PRODUCTION major/);
  assert.match(T.checkServer({ ...ok, versionNum: '160004' }, E).join(), /not the stated staging major/);
  assert.match(T.checkServer({ ...ok, versionNum: 'x' }, E).join(), /could not be read/);
});

test('content: staging-only synthetic records and the staging API must both corroborate the database', () => {
  const api = { checked: true, ids: ['a', 'b'], missingInDatabase: [] };
  assert.deepEqual(T.checkContent({ stagingTestShipments: 1, gate3bTestRecords: 0 }, api, E), []);
  assert.deepEqual(T.checkContent({ stagingTestShipments: 0, gate3bTestRecords: 3 }, api, E), []);
  assert.match(T.checkContent({ stagingTestShipments: 0, gate3bTestRecords: 0 }, api, E).join(), /cannot be confirmed as staging/);
  assert.match(T.checkContent({ stagingTestShipments: 1 }, { ...api, missingInDatabase: ['b'] }, E).join(), /not the staging database/);
  assert.match(T.checkContent({ stagingTestShipments: 1 }, { checked: false }, E).join(), /was not checked/);
  assert.match(T.checkContent({ stagingTestShipments: 1 }, { checked: true, ids: [] }, E).join(), /served no artworks/);
  assert.deepEqual(T.checkContent({ stagingTestShipments: 1 }, null, { ...E, selfTestLoopback: true }), [], 'the self-test has no staging API');
});

test('redact: password, user, host, port and URLs are removed from any text', () => {
  const t = cfg().target;
  const s = T.redact(`connection to server at "${E.stagingHost}" port ${E.stagingPort} failed for user "postgres" with s3cret-Value via ${url()}`, t);
  for (const x of ['s3cret-Value', E.stagingHost, E.stagingPort, 'postgres', 'postgresql://']) assert.ok(!s.includes(x), `${x} removed: ${s}`);
  assert.equal(T.redact('nothing secret', null), 'nothing secret');
});
