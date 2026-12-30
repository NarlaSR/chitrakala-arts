'use strict';
// ARCH-POS-14: losing the database connection, on the real server.
//   DATABASE_URL=postgres://.../chitrakala_scratch_<name> CHITRAKALA_SCHEMA_PROFILE=current \
//     node --test --test-concurrency=1 server/tests/arch_pos14_db_disconnect.test.js
//
// The server reaches the database through a small relay in this process, so that the connection can be cut, refused or
// left unanswered without touching the database server, which other work may be using.
//
// SAFETY: DATABASE_URL must be a loopback chitrakala_scratch_* database (fail closed). Every record here is invented.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawn } = require('node:child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('./helpers/dbTargetSafety').assertScratchDatabase();
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');

const SERVER = path.resolve(__dirname, '..');
const DIRECT = process.env.DATABASE_URL;
const TAG = 'POS14DISC';
const ART = `${TAG}-ART`;
const JWT_SECRET = crypto.randomBytes(24).toString('hex');
const ADMIN = jwt.sign({ id: 'admin-1', username: 'admin', role: 'admin' }, JWT_SECRET);
const UNCONFIRMED_REQUEST = /const UNCONFIRMED_REQUEST = '([^']+)'/.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'edge', 'relay.js'), 'utf8'))[1];
const EMAIL = (n) => `${TAG.toLowerCase()}-${n}@example.invalid`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

// ── the relay between the server and the database ────────────────────────────────────────────────
const relay = { mode: 'open', loseCommitAnswer: false, stayAway: false, dropCommit: false, sockets: new Set() };
async function startRelay() {
  const target = new URL(DIRECT);
  relay.server = net.createServer((client) => {
    client.on('error', () => {});
    if (relay.mode === 'refuse') { client.destroy(); return; }
    relay.sockets.add(client);
    client.on('close', () => relay.sockets.delete(client));
    if (relay.mode === 'silent') return; // accepted, never answered
    const upstream = net.connect(Number(target.port || 5432), target.hostname.replace(/[[\]]/g, ''));
    relay.sockets.add(upstream);
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => { relay.sockets.delete(upstream); client.destroy(); });
    client.on('close', () => upstream.destroy());
    let loseAnswer = false;
    client.on('data', (chunk) => {
      // The COMMIT itself is lost on the way: the database never receives it.
      if (relay.dropCommit && chunk.includes('COMMIT\0')) { relay.dropCommit = false; client.destroy(); upstream.destroy(); return; }
      if (relay.loseCommitAnswer && chunk.includes('COMMIT\0')) { relay.loseCommitAnswer = false; loseAnswer = true; }
      upstream.write(chunk);
    });
    // The database answering shows that it has committed; the answer never reaches the server.
    upstream.on('data', (chunk) => {
      if (!loseAnswer) { client.write(chunk); return; }
      if (relay.stayAway) { relay.stayAway = false; goDown(); } else client.destroy();
    });
    client.on('end', () => upstream.end());
    upstream.on('end', () => client.end());
  });
  await new Promise((r) => relay.server.listen(0, '127.0.0.1', r));
  const through = new URL(DIRECT);
  through.hostname = '127.0.0.1';
  through.port = String(relay.server.address().port);
  relay.url = through.toString();
}
const cut = () => { for (const s of [...relay.sockets]) s.destroy(); };
const goDown = () => { relay.mode = 'refuse'; cut(); };
const comeBack = () => { relay.mode = 'open'; };

// ── the server under test ────────────────────────────────────────────────────────────────────────
let admin; let child; let base; let log = '';
const q = async (sql, params = []) => (await admin.query(sql, params)).rows;
const count = async (email) => (await q('SELECT count(*)::int AS n FROM order_requests WHERE customer_email = $1', [email]))[0].n;
const alive = () => child.exitCode === null && child.signalCode === null;

async function start() {
  await stop();
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  log = '';
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: relay.url, PORT: String(port), JWT_SECRET,
    DEFAULT_ADMIN_PASSWORD: crypto.randomBytes(12).toString('hex'), NODE_ENV: 'test', POS_RECORDING: 'on',
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) };
  child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env });
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`backend did not start: ${log.slice(-400)}`)), 40000);
    child.stdout.on('data', (d) => { log += d.toString(); if (log.includes('Server running')) { clearTimeout(t); res(); } });
    child.stderr.on('data', (d) => { log += d.toString(); });
    child.on('exit', (c) => { clearTimeout(t); rej(new Error(`backend exited ${c}: ${log.slice(-400)}`)); });
  });
  child.removeAllListeners('exit');
}
async function stop() {
  if (!child || !alive()) return;
  const gone = new Promise((r) => child.once('exit', r)); child.kill(); await gone;
}
async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  return { status: r.status, text: await r.text() };
}
const inquiry = (email) => call('POST', '/api/order-requests', { name: 'Synthetic Visitor', email, items: [{ artwork_id: ART, quantity: 1 }] });
const readyAfterCache = async () => { await sleep(5300); return (await call('GET', '/api/health/ready')).status; };

describe('ARCH-POS-14: the server keeps running when the database connection is lost', () => {
  before(async () => {
    admin = new Pool({ connectionString: DIRECT, max: 3 });
    await startRelay();
    await start();
    await q('DELETE FROM order_requests WHERE customer_email LIKE $1', [`${TAG.toLowerCase()}%`]);
    await q('DELETE FROM artworks WHERE id = $1', [ART]);
    const category = (await q('SELECT id FROM categories ORDER BY id LIMIT 1'))[0].id;
    await q(`INSERT INTO artworks (id, title, category, price, price_inr, price_usd, status, show_on_website, created_at, updated_at)
             VALUES ($1::text, $1::text, $2, 100, 100, 10, 'MADE_TO_ORDER', true, now(), now())`, [ART, category]);
  });

  after(async () => {
    comeBack();
    await stop();
    cut();
    await new Promise((r) => relay.server.close(r));
    if (admin) {
      await q('DELETE FROM order_requests WHERE customer_email LIKE $1', [`${TAG.toLowerCase()}%`]);
      await q('DELETE FROM artworks WHERE id = $1 OR title LIKE $2', [ART, `${TAG} import%`]);
      await admin.end();
    }
  });

  it('idle connections cut, as by a database restart: the server stays up and the next request is answered', async () => {
    assert.equal((await inquiry(EMAIL('before'))).status, 201);
    cut();
    await sleep(500);
    assert.ok(alive(), `the server stopped: ${log.slice(-300)}`);
    assert.equal((await inquiry(EMAIL('after-cut'))).status, 201);
    assert.equal(await count(EMAIL('after-cut')), 1);
  });

  it('database unreachable: requests fail cleanly, readiness reports it, and everything returns with the database', async () => {
    goDown();
    await sleep(300);
    const failed = await inquiry(EMAIL('down'));
    assert.ok(failed.status >= 500, `${failed.status} ${failed.text}`);
    assert.ok(!/ECONN|postgres|127\.0\.0\.1|password/i.test(failed.text), failed.text);
    assert.equal(await readyAfterCache(), 503);
    assert.equal((await call('GET', '/api/health')).status, 200, 'the process is still serving');
    assert.ok(alive(), log.slice(-300));
    comeBack();
    assert.equal(await readyAfterCache(), 200);
    assert.equal(await count(EMAIL('down')), 0, 'nothing of the refused request was kept');
    assert.equal((await inquiry(EMAIL('down'))).status, 201);
    assert.equal(await count(EMAIL('down')), 1);
  });

  it('connection lost in the middle of saving an inquiry: nothing partial is kept, and a repeat saves it once', async () => {
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE order_request_items IN EXCLUSIVE MODE');
      const pending = inquiry(EMAIL('midway'));
      let waiting = 0;
      for (let i = 0; i < 100 && !waiting; i += 1) {
        await sleep(100);
        waiting = (await q("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0].n;
      }
      assert.ok(waiting, 'the save never reached the locked table');
      cut();
      const lost = await pending;
      assert.ok(lost.status >= 500, `${lost.status} ${lost.text}`);
      assert.ok(alive(), `the server stopped: ${log.slice(-300)}`);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    await sleep(500);
    assert.equal(await count(EMAIL('midway')), 0);
    assert.equal((await q('SELECT count(*)::int AS n FROM order_request_items i LEFT JOIN order_requests o ON o.id = i.order_request_id WHERE o.id IS NULL'))[0].n, 0);
    assert.equal((await inquiry(EMAIL('midway'))).status, 201);
    assert.equal(await count(EMAIL('midway')), 1);
  });

  it('database accepting connections but not answering: the server gives up on them and recovers by itself', async () => {
    relay.mode = 'silent';
    cut();
    // More requests than the pool has places. Nothing here closes the unanswered connections: the server has to.
    const hanging = Array.from({ length: 12 }, (_, i) => inquiry(EMAIL(`silent${i}`)).catch((error) => ({ status: 0, text: error.message })));
    assert.equal(await readyAfterCache(), 503);
    await sleep(7000);
    assert.ok(alive(), log.slice(-300));
    comeBack();
    // A request caught in the gap either fails or, having waited, is saved; what was answered is what was kept.
    for (const [i, answer] of (await Promise.all(hanging)).entries()) {
      assert.ok(answer.status === 201 || answer.status >= 500, `request ${i}: ${answer.status} ${answer.text}`);
      assert.equal(await count(EMAIL(`silent${i}`)), answer.status === 201 ? 1 : 0, answer.text);
    }
    assert.equal(await readyAfterCache(), 200);
    assert.equal((await inquiry(EMAIL('silent-after'))).status, 201);
  });

  it('the inquiry is saved but the answer to the COMMIT is lost: it is found, confirmed once and the business is told', async () => {
    relay.loseCommitAnswer = true;
    const answer = await inquiry(EMAIL('unsure'));
    assert.equal(relay.loseCommitAnswer, false, 'the COMMIT was not seen');
    assert.equal(answer.status, 201, answer.text);
    assert.equal(await count(EMAIL('unsure')), 1, 'saved once');
    await sleep(200);
    const id = (await q('SELECT id FROM order_requests WHERE customer_email = $1', [EMAIL('unsure')]))[0].id;
    assert.match(log, new RegExp(`Order request #${id}: saved\\. The database's confirmation was lost`));
    // No e-mail service here: the line shows that the notice was attempted for this request.
    assert.match(log, new RegExp(`Order request #${id}: admin notification not sent`));
    assert.ok(alive(), log.slice(-300));
  });

  it('the answer to the COMMIT is lost and the database stays away: the visitor is not told that it failed', async () => {
    relay.loseCommitAnswer = true;
    relay.stayAway = true;
    const answer = await inquiry(EMAIL('away'));
    assert.equal(relay.loseCommitAnswer, false, 'the COMMIT was not seen');
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual(JSON.parse(answer.text), { error: UNCONFIRMED_REQUEST, code: 'UNCONFIRMED' });
    comeBack();
    assert.equal(await count(EMAIL('away')), 1, 'it was in fact saved');
    assert.ok(alive(), log.slice(-300));
    // The remaining case, stated so that it is not mistaken for protected: a visitor who sends it again saves it again.
    assert.equal(await readyAfterCache(), 200);
    assert.equal((await inquiry(EMAIL('away'))).status, 201);
    assert.equal(await count(EMAIL('away')), 2);
  });

  it('the COMMIT never reaches the database: nothing is saved and nothing is claimed either way', async () => {
    relay.dropCommit = true;
    const answer = await inquiry(EMAIL('neverarrived'));
    assert.equal(relay.dropCommit, false, 'the COMMIT was not seen');
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual(JSON.parse(answer.text), { error: UNCONFIRMED_REQUEST, code: 'UNCONFIRMED' });
    assert.equal(await count(EMAIL('neverarrived')), 0, 'not found, so not confirmed');
    assert.ok(alive(), log.slice(-300));
  });

  it('the database refuses the COMMIT: reported as a failure, not as unconfirmed, and nothing is kept', async () => {
    const email = EMAIL('refused');
    await q(`CREATE FUNCTION zz_refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused for the test'; END $$`);
    try {
      await q(`CREATE CONSTRAINT TRIGGER zz_refuse_commit AFTER INSERT ON order_requests DEFERRABLE INITIALLY DEFERRED
               FOR EACH ROW WHEN (NEW.customer_email = '${email}') EXECUTE FUNCTION zz_refuse_commit()`);
      const answer = await inquiry(email);
      assert.equal(answer.status, 500, answer.text);
      assert.deepEqual(JSON.parse(answer.text), { error: 'Failed to submit order request' });
      assert.equal(await count(email), 0);
      assert.ok(alive(), log.slice(-300));
    } finally {
      await q('DROP TRIGGER IF EXISTS zz_refuse_commit ON order_requests');
      await q('DROP FUNCTION IF EXISTS zz_refuse_commit()');
    }
  });

  it('an import that cannot get a database connection says that nothing changed, and the server stays up', async () => {
    goDown();
    await sleep(300);
    const answer = await importOne(`${TAG} import noconnection`);
    comeBack();
    assert.equal(answer.status, 500, answer.text);
    assert.ok(alive(), log.slice(-300));
    assert.equal(await titles(), 0, 'nothing was imported');
  });

  it('a damaged upload is refused and does not stop the server', async () => {
    const damaged = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(200)]);
    for (const step of ['preview', 'apply']) {
      const form = new FormData();
      form.append('file', new Blob([damaged]), 'damaged.xlsx');
      let status = 0;
      try {
        status = (await fetch(`${base}/api/admin/inventory-sync/${step}`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}` }, body: form, signal: AbortSignal.timeout(15000) })).status;
      } catch (error) { status = error.message; }
      await sleep(300);
      assert.ok(alive(), `${step}: the server stopped: ${log.slice(-300)}`);
      assert.ok(status === 400 || (step === 'preview' && status === 500), `${step}: ${status}`);
    }
  });

  // Every address the server answers, taken from its own source, so that a new one is covered without being listed here.
  function routes() {
    const server = fs.readFileSync(path.join(SERVER, 'server.js'), 'utf8');
    const found = [...server.matchAll(/^app\.(get|post|put|patch|delete)\(\s*'([^']+)'/gm)].map((m) => [m[1], m[2]]);
    const accounts = fs.readFileSync(path.join(SERVER, 'invoicing', 'routes.js'), 'utf8');
    for (const m of accounts.matchAll(/^\s*route\('(get|post|put|patch|delete)',\s*[`']([^`']+)[`']/gm)) found.push([m[1], `/api/admin${m[2]}`]);
    return found.map(([method, url]) => [method.toUpperCase(), url.replace(/\$\{[^}]+\}/g, '1').replace(/:[A-Za-z_]+/g, '1')]);
  }
  async function every(address) {
    const [method, url] = address;
    const r = await fetch(base + url, { method, headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify({ username: 'x', password: 'x', name: 'x', status: 'IN_STOCK', data: {} }), signal: AbortSignal.timeout(30000) });
    await r.arrayBuffer();
    return r.status;
  }

  it('every address, with the database refusing connections: each one answers and the server stays up', async () => {
    const all = routes();
    assert.ok(all.length >= 80, `only ${all.length} addresses were found in the source`);
    goDown();
    await sleep(300);
    const problems = [];
    for (const address of all) {
      try { await every(address); } catch (error) { problems.push(`${address.join(' ')}: ${error.message}`); }
      if (!alive()) { problems.push(`the server stopped at ${address.join(' ')}: ${log.slice(-400)}`); break; }
    }
    comeBack();
    assert.deepEqual(problems, []);
    assert.equal(await readyAfterCache(), 200);
  });

  it('every address at once, with the database accepting connections and not answering: the server stays up', async () => {
    const all = routes();
    relay.mode = 'silent';
    cut();
    const pending = all.map((address) => every(address).then(() => null, (error) => `${address.join(' ')}: ${error.message}`));
    await sleep(14000);
    assert.ok(alive(), log.slice(-600));
    comeBack();
    const problems = (await Promise.all(pending)).filter(Boolean);
    assert.ok(alive(), log.slice(-600));
    assert.deepEqual(problems, []);
    assert.equal(await readyAfterCache(), 200);
  });

  const titles = () => q('SELECT count(*)::int AS n FROM artworks WHERE title LIKE $1', [`${TAG} import%`]).then((r) => r[0].n);
  async function importOne(title) {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Action', 'Item Description', 'Category', 'Quantity', 'Inventory Status', 'Price INR'],
      ['CREATE', title, 'dot-mandala', 1, 'MADE_TO_ORDER', 100]]), 'Sheet1');
    const form = new FormData();
    form.append('file', new Blob([XLSX.write(book, { type: 'buffer', bookType: 'xlsx' })]), 'synthetic.xlsx');
    const r = await fetch(`${base}/api/admin/inventory-sync/apply`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}` }, body: form, signal: AbortSignal.timeout(30000) });
    return { status: r.status, text: await r.text() };
  }

  it('connection lost in the middle of an inventory import: the server stays up and nothing of it is kept', async () => {
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE artworks IN EXCLUSIVE MODE');
      const pending = importOne(`${TAG} import midway`);
      let waiting = 0;
      for (let i = 0; i < 100 && !waiting; i += 1) {
        await sleep(100);
        waiting = (await q("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))[0].n;
      }
      assert.ok(waiting, 'the import never reached the locked table');
      cut();
      const lost = await pending;
      assert.equal(lost.status, 500, lost.text);
      assert.match(lost.text, /No data was changed/);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    await sleep(500);
    assert.ok(alive(), `the server stopped: ${log.slice(-300)}`);
    assert.equal(await titles(), 0);
  });

  it('an inventory import whose COMMIT answer is lost is reported as unconfirmed, not as unchanged', async () => {
    relay.loseCommitAnswer = true;
    const answer = await importOne(`${TAG} import unsure`);
    assert.equal(relay.loseCommitAnswer, false, 'the COMMIT was not seen');
    assert.equal(answer.status, 503, answer.text);
    assert.match(answer.text, /not known whether it was saved/);
    assert.ok(!/No data was changed/.test(answer.text));
    assert.equal(await titles(), 1, 'it was in fact saved');
    assert.ok(alive(), log.slice(-300));
  });

  it('an accounts record whose COMMIT answer is lost is reported as unconfirmed', async () => {
    const send = async (body) => {
      const r = await fetch(`${base}/api/admin/invoice-settings`, { method: body ? 'PUT' : 'GET', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(30000) });
      return { status: r.status, text: await r.text() };
    };
    const before = await send();
    // Only a database layout without invoicing is let through: any other 503 here is a failure.
    if (before.status === 503 && JSON.parse(before.text).code === 'INVOICING_NOT_AVAILABLE') return;
    assert.equal(before.status, 200, before.text);
    const { version } = JSON.parse(before.text);
    relay.loseCommitAnswer = true;
    const answer = await send({ version, data: { payment_terms: 'Synthetic terms' } });
    assert.equal(relay.loseCommitAnswer, false, 'the COMMIT was not seen');
    assert.equal(answer.status, 503, answer.text);
    assert.equal(JSON.parse(answer.text).code, 'UNCONFIRMED');
    assert.equal((await q('SELECT data FROM invoicing_settings WHERE id = 1'))[0].data.payment_terms, 'Synthetic terms', 'it was in fact saved');
    assert.ok(alive(), log.slice(-300));
    if (version === null) await q('DELETE FROM invoicing_settings WHERE id = 1');
  });

  it('a point of sale draft whose COMMIT answer is lost is reported as possibly saved, not as unchanged', async () => {
    const requestId = `${TAG.toLowerCase()}-sale-${Date.now()}`;
    // Its own artwork: a sale cannot be removed afterwards, and the other records here are.
    const saleArt = `${TAG}-SALEART-${Date.now()}`;
    await q(`INSERT INTO artworks (id, title, category, price, price_inr, price_usd, status, show_on_website, created_at, updated_at)
             SELECT $1::text, $1::text, category, 100, 100, 10, 'MADE_TO_ORDER', true, now(), now() FROM artworks WHERE id = $2`, [saleArt, ART]);
    const send = async () => {
      const r = await fetch(`${base}/api/sales`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_request_id: requestId, channel: 'STORE', lines: [{ line_type: 'MADE_TO_ORDER', artwork_id: saleArt, quantity: 1 }] }), signal: AbortSignal.timeout(30000) });
      return { status: r.status, text: await r.text() };
    };
    // Only a database layout without sales is let through: any other 503 here is a failure.
    const probe = await fetch(`${base}/api/sales`, { headers: { Authorization: `Bearer ${ADMIN}` } });
    if (probe.status === 503 && (await probe.json()).code === 'SALES_NOT_AVAILABLE') return;
    relay.loseCommitAnswer = true;
    const answer = await send();
    const unseen = relay.loseCommitAnswer; relay.loseCommitAnswer = false; // never left set for the next test
    assert.equal(unseen, false, `the COMMIT was not seen: ${answer.status} ${answer.text}`);
    assert.equal(answer.status, 503, answer.text);
    assert.equal(JSON.parse(answer.text).code, 'NO_ANSWER');
    assert.ok(!/Nothing was changed/.test(answer.text));
    const saved = await q('SELECT id FROM sales WHERE client_request_id = $1', [requestId]);
    assert.equal(saved.length, 1, 'it was in fact saved');
    const again = await send();
    assert.ok(again.status < 300, again.text);
    assert.equal((await q('SELECT count(*)::int AS n FROM sales WHERE client_request_id = $1', [requestId]))[0].n, 1, 'a repeat saves nothing more');
    assert.ok(alive(), log.slice(-300));
  });

  it('a restart while the database is away fails to start, and the next start finds the data as it was', async () => {
    await stop();
    goDown();
    await assert.rejects(start(), /backend exited/);
    comeBack();
    await start();
    assert.equal((await call('GET', '/api/health/ready')).status, 200);
    assert.equal(await count(EMAIL('midway')), 1);
  });

  it('a connection lost while it is checked out, between two queries, does not end the process', async () => {
    const held = process.env.DATABASE_URL;
    process.env.DATABASE_URL = relay.url;
    const { pool } = require('../db');
    process.env.DATABASE_URL = held;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      cut();
      await sleep(400);
      await assert.rejects(client.query('SELECT 1'));
    } finally { client.release(); }
    assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1, 'the next query gets a new connection');
    await pool.end();
  });
});
