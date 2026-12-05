'use strict';
// ARCH-CICD-01 Phase 3: GET /api/version and GET /api/health/ready over HTTP, on a disposable database.
// Run (scratch database only):
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> node --test --test-concurrency=1 server/tests/cicd03_deployment_endpoints.test.js
//
// Proves on the real server and a real database:
//   * /api/version reports exactly the commit it is given, and nothing for a malformed value;
//   * /api/health/ready is 200 with a working database and 503 (no detail) without one;
//   * a burst of readiness requests changes no record (row counts of every table are identical before and after);
//   * neither response contains configuration: connection string, host, user, password, JWT secret.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const safety = require('./helpers/dbTargetSafety');
safety.assertScratchDatabase(); // fail closed unless DATABASE_URL is a loopback chitrakala_scratch_* database
const { Pool } = require('pg');

const SHA = 'abcdefabcdefabcdefabcdefabcdefabcdef0123';
const JWT = 'cicd03-test-jwt-secret-not-used-anywhere-else';
const ADMIN_PW = 'cicd03-throwaway-admin-pw';

const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function startServer(extraEnv, databaseUrl = process.env.DATABASE_URL) {
  const port = await freePort();
  let log = '';
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: databaseUrl, PORT: String(port), JWT_SECRET: JWT, DEFAULT_ADMIN_PASSWORD: ADMIN_PW, NODE_ENV: 'test', ...extraEnv };
  if (process.env.NODE_OPTIONS) env.NODE_OPTIONS = process.env.NODE_OPTIONS; // the CI guard, when present, also guards the backend
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('backend did not start: ' + log.slice(-400))), 40000);
    const on = (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } };
    child.stdout.on('data', on); child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error('backend exited ' + c + ': ' + log.slice(-400))); });
  });
  child.removeAllListeners('exit');
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill(), log: () => log };
}
const get = async (base, p) => { const r = await fetch(base + p); return { status: r.status, headers: r.headers, text: await r.text() }; };

function assertNoConfiguration(text) {
  const u = new URL(process.env.DATABASE_URL);
  for (const s of [process.env.DATABASE_URL, u.password, u.username, u.host, JWT, ADMIN_PW, 'postgres', 'DATABASE_URL']) {
    if (s) assert.ok(!text.includes(s), 'response contains configuration');
  }
}

describe('Deployment verification endpoints — HTTP', () => {
  let pool; let srv;
  before(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    assert.match((await pool.query('SELECT current_database() d')).rows[0].d, /^chitrakala_scratch_/);
    srv = await startServer({ GIT_COMMIT_SHA: SHA });
  });
  after(async () => { if (srv) srv.stop(); if (pool) await pool.end(); });

  it('/api/version reports the deployed commit, not cached, with no configuration in it', async () => {
    const r = await get(srv.base, '/api/version');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const j = JSON.parse(r.text);
    assert.equal(j.commit, SHA);
    assert.equal(j.commitShort, SHA.slice(0, 7));
    assert.equal(j.service, 'chitrakala-arts-api');
    assert.ok(!Number.isNaN(Date.parse(j.startedAt)));
    assertNoConfiguration(r.text);
  });

  it('/api/health/ready is 200 with a working database', async () => {
    const r = await get(srv.base, '/api/health/ready');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(JSON.parse(r.text), { status: 'ready', database: 'ok' });
  });

  it('a burst of readiness requests changes no record', async () => {
    const tables = (await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`)).rows.map((r) => r.tablename);
    assert.ok(tables.length >= 10, 'schema present');
    const counts = async () => {
      const out = {};
      for (const t of tables) out[t] = (await pool.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n;
      return out;
    };
    const beforeCounts = await counts();
    const results = await Promise.all(Array.from({ length: 40 }, () => get(srv.base, '/api/health/ready')));
    assert.ok(results.every((r) => r.status === 200));
    assert.deepEqual(await counts(), beforeCounts);
  });

  it('/api/health still answers as before', async () => {
    const r = await get(srv.base, '/api/health');
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.text), { status: 'ok' });
  });
});

describe('Deployment verification endpoints — database unavailable, malformed commit', () => {
  let srv;
  before(async () => {
    // A scratch database name that does not exist on this server: the backend starts (initialisation skipped), but the
    // database cannot answer. The commit value is malformed on purpose.
    const u = new URL(process.env.DATABASE_URL); u.pathname = '/chitrakala_scratch_cicd03_missing_db';
    srv = await startServer({ SKIP_DB_INIT: 'true', RAILWAY_GIT_COMMIT_SHA: 'not-a-commit', GIT_COMMIT_SHA: '' }, u.toString());
  });
  after(() => { if (srv) srv.stop(); });

  it('/api/health/ready is 503 with no error detail', async () => {
    const r = await get(srv.base, '/api/health/ready');
    assert.equal(r.status, 503);
    assert.deepEqual(JSON.parse(r.text), { status: 'not_ready', database: 'unavailable' });
    assert.ok(!/does not exist|ECONN|password|authentication|missing_db/i.test(r.text));
    assertNoConfiguration(r.text);
  });

  it('/api/version reports no commit for a malformed value and does not echo it', async () => {
    const r = await get(srv.base, '/api/version');
    assert.equal(r.status, 200);
    const j = JSON.parse(r.text);
    assert.equal(j.commit, null);
    assert.ok(!r.text.includes('not-a-commit'));
  });

  it('/api/health stays 200 even when the database is unavailable (liveness is not readiness)', async () => {
    assert.equal((await get(srv.base, '/api/health')).status, 200);
  });
});
