'use strict';
// ARCH-CICD-01 Phase 3: deployment verification helpers (GET /api/version, GET /api/health/ready).
// Run: node --test --test-concurrency=1 server/tests/cicd03_deployment_info.test.js
// DATABASE-FREE: loads only server/deploymentInfo.js (pure) and reads server.js as TEXT. It never requires server.js,
// db.js or pg, opens no connection and starts no server.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { releaseInfo, createReadinessCheck, readinessResponse } = require('../deploymentInfo');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const SHA = '0123456789abcdef0123456789abcdef01234567';
const OTHER = 'fedcba9876543210fedcba9876543210fedcba98';

describe('releaseInfo (GET /api/version)', () => {
  it('reports the Railway commit first, then GIT_COMMIT_SHA', () => {
    assert.equal(releaseInfo({ RAILWAY_GIT_COMMIT_SHA: SHA, GIT_COMMIT_SHA: OTHER }).commit, SHA);
    assert.equal(releaseInfo({ GIT_COMMIT_SHA: OTHER }).commit, OTHER);
    assert.equal(releaseInfo({ RAILWAY_GIT_COMMIT_SHA: 'not-a-sha', GIT_COMMIT_SHA: OTHER }).commit, OTHER);
  });
  it('accepts upper case and surrounding whitespace, and reports lower case', () => {
    assert.equal(releaseInfo({ GIT_COMMIT_SHA: `  ${SHA.toUpperCase()}\n` }).commit, SHA);
  });
  it('reports null for a missing, short, long or non-hexadecimal value, and never echoes it', () => {
    for (const v of [undefined, '', '   ', SHA.slice(0, 7), SHA + '0', SHA.replace('a', 'g'), 'postgres://user:pw@host/db', 'main']) {
      const info = releaseInfo({ RAILWAY_GIT_COMMIT_SHA: v, GIT_COMMIT_SHA: v });
      assert.equal(info.commit, null, String(v));
      assert.equal(info.commitShort, null);
      if (v && v.trim()) assert.ok(!JSON.stringify(info).includes(v.trim()), 'value echoed');
    }
    assert.equal(releaseInfo(undefined).commit, null);
  });
  it('returns only service, commit, commitShort and startedAt: no other environment value', () => {
    const env = { RAILWAY_GIT_COMMIT_SHA: SHA, DATABASE_URL: 'postgres://u:secret@db.example/x', JWT_SECRET: 'jwt-secret-value',
      RAILWAY_GIT_BRANCH: 'main', RESEND_API_KEY: 're_secret', NODE_ENV: 'production' };
    const info = releaseInfo(env, new Date('2026-12-05T00:00:00Z'));
    assert.deepEqual(Object.keys(info).sort(), ['commit', 'commitShort', 'service', 'startedAt']);
    assert.deepEqual(info, { service: 'chitrakala-arts-api', commit: SHA, commitShort: SHA.slice(0, 7), startedAt: '2026-12-05T00:00:00.000Z' });
    const text = JSON.stringify(info);
    for (const secret of ['secret', 'jwt', 're_', 'postgres', 'db.example', 'production', 'main']) assert.ok(!text.includes(secret), secret);
  });
});

describe('createReadinessCheck (GET /api/health/ready)', () => {
  const fakeQuery = (impl) => { const calls = []; const q = (sql) => { calls.push(sql); return impl(sql); }; q.calls = calls; return q; };
  const clock = () => { let t = 1000; const now = () => t; now.advance = (ms) => { t += ms; }; return now; };

  it('runs only a read-only SELECT 1', async () => {
    const q = fakeQuery(async () => ({ rows: [{ ok: 1 }] }));
    assert.deepEqual(await createReadinessCheck({ query: q })(), { ready: true, cached: false });
    assert.deepEqual(q.calls, ['SELECT 1 AS ok']);
  });
  it('queries the database at most once per cache period, whatever the request rate', async () => {
    const now = clock();
    const q = fakeQuery(async () => ({ rows: [{ ok: 1 }] }));
    const check = createReadinessCheck({ query: q, cacheMs: 5000, now });
    await check();
    for (let i = 0; i < 100; i++) assert.deepEqual(await check(), { ready: true, cached: true });
    assert.equal(q.calls.length, 1);
    now.advance(4999); await check(); assert.equal(q.calls.length, 1);
    now.advance(1); await check(); assert.equal(q.calls.length, 2);
  });
  it('shares one query between concurrent requests', async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const q = fakeQuery(async () => { await gate; return { rows: [{ ok: 1 }] }; });
    const check = createReadinessCheck({ query: q });
    const pending = Array.from({ length: 50 }, () => check());
    release();
    const results = await Promise.all(pending);
    assert.equal(q.calls.length, 1);
    assert.ok(results.every((r) => r.ready === true));
  });
  it('is not ready when the query fails, times out or returns something unexpected', async () => {
    assert.equal((await createReadinessCheck({ query: async () => { throw new Error('connect ECONNREFUSED 10.0.0.1:5432 password=x'); } })()).ready, false);
    assert.equal((await createReadinessCheck({ query: () => new Promise(() => {}), timeoutMs: 20 })()).ready, false);
    assert.equal((await createReadinessCheck({ query: async () => ({ rows: [] }) })()).ready, false);
    assert.equal((await createReadinessCheck({ query: async () => null })()).ready, false);
  });
  it('is not ready, without any query, when no database is configured', async () => {
    const q = fakeQuery(async () => ({ rows: [{ ok: 1 }] }));
    assert.equal((await createReadinessCheck({ query: q, configured: false })()).ready, false);
    assert.equal(q.calls.length, 0);
  });
  it('re-checks after a failure once the cache period has passed', async () => {
    const now = clock(); let up = false;
    const check = createReadinessCheck({ query: async () => { if (!up) throw new Error('down'); return { rows: [{ ok: 1 }] }; }, cacheMs: 1000, now });
    assert.equal((await check()).ready, false);
    up = true;
    assert.equal((await check()).ready, false, 'cached failure');
    now.advance(1000);
    assert.equal((await check()).ready, true);
  });
  it('refuses to be created without a query function', () => {
    assert.throws(() => createReadinessCheck({}), TypeError);
  });
});

describe('readinessResponse', () => {
  it('200 ready / 503 not ready, with no error detail', () => {
    assert.deepEqual(readinessResponse({ ready: true }), { status: 200, body: { status: 'ready', database: 'ok' } });
    assert.deepEqual(readinessResponse({ ready: false }), { status: 503, body: { status: 'not_ready', database: 'unavailable' } });
    assert.deepEqual(readinessResponse(undefined), { status: 503, body: { status: 'not_ready', database: 'unavailable' } });
  });
});

describe('server.js wiring (source text)', () => {
  it('registers both routes next to /api/health, before any authenticated or rate-limited route', () => {
    const health = src.indexOf("app.get('/api/health',");
    const version = src.indexOf("app.get('/api/version',");
    const ready = src.indexOf("app.get('/api/health/ready',");
    assert.ok(health > 0 && version > health && ready > version, 'routes present in order');
    assert.ok(ready < src.indexOf('authenticateToken'), 'before the first authenticated route');
    assert.ok(ready < src.indexOf('rateLimit('), 'before the rate limiters');
  });
  it('passes only process.env to releaseInfo and only a SELECT through the pool', () => {
    assert.match(src, /releaseInfo\(process\.env, SERVER_STARTED_AT\)/);
    assert.match(src, /createReadinessCheck\(\{ query: \(sql\) => pool\.query\(sql\), configured: isDatabaseConfigured\(\) \}\)/);
    assert.match(src, /res\.set\('Cache-Control', 'no-store'\);\s*res\.status\(status\)\.json\(body\)/);
  });
});
