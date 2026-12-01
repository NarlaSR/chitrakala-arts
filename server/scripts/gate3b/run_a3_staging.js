'use strict';
// Gate 3B A3 - complete shipment-to-sale workflow on the STAGING DATABASE with the validated application, synthetic GATE3B-TEST records only.
//
//   node scripts/gate3b/run_a3_staging.js --expect-host <staging host> --expect-db railway --deny-host <production host> --config-file .env.staging.local
//   node scripts/gate3b/run_a3_staging.js --rehearsal-db chitrakala_scratch_a3dry        (same code against a LOCAL scratch database; no staging access)
//
// What it does: verify the target -> take the pre-test baseline (counts of every table, row-level hashes of every pre-existing business
// row) -> start the application LOCALLY against that database (SKIP_DB_INIT=true so startup writes nothing; throwaway JWT secret;
// contact form dry-run; no e-mail key) -> run the browser tests -> verify that pre-existing rows are untouched, every new row is tagged
// and every relationship is consistent -> hide the synthetic artworks -> stop. Nothing is ever deleted.
// This is NOT a deployment: the hosted staging services are not touched.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..'); const REPO = path.join(SERVER, '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('\nSTOP: ' + m); cleanup(); process.exit(3); };
const log = (m) => console.log(m);
const TAG = 'GATE3B-TEST';
const rehearsal = get('rehearsal-db');
const BACK = 5200; const FRONT = 3200;
const STATE = path.join(os.homedir(), '.chitrakala-gate3b-staging'); fs.mkdirSync(STATE, { recursive: true });
const { artifactDir, findLatest } = require('../lib/artifactPaths');   // standard artifact location (see docs/inventory-operations/ARCH-INV-10-artifact-locations.md)
const OUT = artifactDir('Reports'); const OUT_LOGS = artifactDir('Logs');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const procs = []; let tempCfg = null;
function cleanup() { for (const p of procs) spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); for (const port of [BACK, FRONT]) spawnSync('powershell', ['-NoProfile', '-Command', `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`], { stdio: 'ignore' }); if (tempCfg) fs.rmSync(tempCfg, { force: true }); }

// ── target ──────────────────────────────────────────────────────────────────────────────────────────────────────────
let expectHost = get('expect-host'); let expectDb = get('expect-db'); const denyHost = get('deny-host', 'none.invalid'); let cfgPath;
if (rehearsal) {
  if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(rehearsal)) stop('rehearsal database must be chitrakala_scratch_*');
  const lu = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(lu.hostname)) stop('server/.env is not local');
  lu.pathname = '/' + rehearsal; tempCfg = path.join(SERVER, '.env.staging.rehearsal'); fs.writeFileSync(tempCfg, `DATABASE_URL=${lu.toString()}`);
  cfgPath = tempCfg; expectHost = lu.hostname; expectDb = rehearsal;
} else {
  cfgPath = path.resolve(SERVER, get('config-file', '.env.staging.local'));
  if (!expectHost || !expectDb) stop('--expect-host and --expect-db are required.');
}
if (!cfgPath.startsWith(SERVER + path.sep) || spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) stop('the config file must be inside server/ and Git-ignored.');
let dbUrl; try { dbUrl = new URL(dotenv.parse(fs.readFileSync(cfgPath)).DATABASE_URL); } catch { stop('cannot read the configuration file.'); }
if (dbUrl.hostname !== expectHost) stop(`config host "${dbUrl.hostname}" is not "${expectHost}".`);
if (dbUrl.hostname === denyHost) stop('config host is the denied production host.');
if (dbUrl.pathname.slice(1) !== expectDb) stop(`config database "${dbUrl.pathname.slice(1)}" is not "${expectDb}".`);
const isLocal = ['localhost', '127.0.0.1'].includes(dbUrl.hostname);
const newClient = () => new Client({ connectionString: dbUrl.toString(), ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }) });

const TABLES = { artworks: 'id', artwork_sizes: 'id', shipments: 'id', shipment_items: 'id', physical_inventory: 'id', inventory_movements: 'id', order_requests: 'id', order_request_items: 'id', about: 'id', art_forms: 'id', contact: 'id', pricing_settings: 'key' };
async function snapshot(c) {
  const counts = {};
  for (const t of (await c.query("select tablename from pg_tables where schemaname='public' order by 1")).rows.map((r) => r.tablename)) counts[t] = Number((await c.query(`select count(*) n from "${t}"`)).rows[0].n);
  const rows = {};
  for (const [t, k] of Object.entries(TABLES)) {
    const r = await c.query(`select "${k}"::text id, md5((to_jsonb(x) - 'image_data' - 'story_image_data' - 'logo_data')::text || coalesce(md5(to_jsonb(x)->>'image_data'),'') || coalesce(md5(to_jsonb(x)->>'story_image_data'),'')) h from "${t}" x`);
    rows[t] = Object.fromEntries(r.rows.map((x) => [x.id, x.h]));
  }
  return { counts, rows };
}

const waitPort = async (port, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await new Promise((res) => { const s = net.connect({ port, host: '127.0.0.1' }); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); })) return true; await new Promise((r) => setTimeout(r, 1500)); } return false; };

(async () => {
  const c = newClient(); await c.connect();
  await c.query('BEGIN READ ONLY');
  const idr = (await c.query("select current_database() d, current_setting('transaction_read_only') ro, version() v")).rows[0];
  if (idr.d !== expectDb) stop(`connected to "${idr.d}"`);
  log(`[OK] target verified: host=${dbUrl.hostname} db=${idr.d} ${idr.v.split(' on ')[0]}${rehearsal ? ' (REHEARSAL on a local scratch database)' : ''}`);
  if (!rehearsal) {
    const prior = findLatest(/^staging_a2_results_.*\.json$/, ['Reports']) || 'missing';
    const dumpPath = findLatest(/^staging_pre_a2_.*\.dump$/, ['Backups']); const dump = dumpPath && path.basename(dumpPath);
    if (!fs.existsSync(prior) || !dump) stop('the A2 results or the staging backup are missing.');
    const sha = crypto.createHash('sha256').update(fs.readFileSync(dumpPath)).digest('hex');
    if (sha !== '129b6bbd51e02f7f954d950038c34124fb51c56870f34cc9acac0bfb08a0a6fc') stop('the staging backup no longer matches the SHA-256 recorded in A2.');
    log(`[OK] staging backup still available: ${dump} sha256=${sha.slice(0, 16)}...`);
  }
  const base = await snapshot(c); await c.query('ROLLBACK');
  const maxId = Object.fromEntries(['shipments', 'shipment_items', 'physical_inventory', 'inventory_movements', 'order_requests', 'order_request_items', 'artwork_sizes'].map((t) => [t, Math.max(0, ...Object.keys(base.rows[t]).map(Number))]));
  fs.writeFileSync(path.join(OUT, `${rehearsal ? 'rehearsal' : 'staging'}_a3_baseline_${stamp}.json`), JSON.stringify({ counts: base.counts, maxId }));
  log(`[OK] pre-test baseline: ${Object.entries(base.counts).filter(([t]) => t in TABLES).map(([t, n]) => `${t}=${n}`).join(' ')}`);

  // ── start the application locally against this database ──────────────────────────────────────────────────────────
  const jwt = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(path.join(STATE, 'state.json'), JSON.stringify({ jwt }));
  const bl = fs.openSync(path.join(STATE, `backend_${stamp}.log`), 'w');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, DATABASE_URL: isLocal ? dbUrl.toString() : dbUrl.toString() + '?sslmode=no-verify', PORT: String(BACK), JWT_SECRET: jwt,
    SKIP_DB_INIT: 'true', CONTACT_FORM_DRY_RUN: 'true', NODE_ENV: 'test', FRONTEND_URL: `http://localhost:${FRONT}` };
  const be = spawn(process.execPath, ['server.js'], { cwd: SERVER, env, stdio: ['ignore', bl, bl], windowsHide: true }); procs.push(be);
  if (!(await waitPort(BACK, 60000))) stop('the backend did not start; see the backend log in ' + STATE);
  const health = await (await fetch(`http://127.0.0.1:${BACK}/api/health`)).json();
  const log1 = fs.readFileSync(path.join(STATE, `backend_${stamp}.log`), 'utf8');
  if (!/SKIP_DB_INIT=true/.test(log1)) stop('the backend did not report SKIP_DB_INIT: refusing.');
  const c2 = newClient(); await c2.connect(); const afterStart = await snapshot(c2); await c2.end();
  const startWrites = Object.keys(afterStart.counts).filter((t) => afterStart.counts[t] !== base.counts[t]);
  const startChanged = Object.keys(TABLES).filter((t) => JSON.stringify(afterStart.rows[t]) !== JSON.stringify(base.rows[t]));
  if (startWrites.length || startChanged.length) stop(`unexpected database writes during startup: ${startWrites.concat(startChanged).join(', ')}`);
  log(`[OK] backend started on :${BACK} (health=${health.status}); startup wrote nothing (all table counts and 12 business tables identical); SKIP_DB_INIT active; no e-mail key; contact form dry-run`);

  const fe = spawn('npm.cmd', ['start'], { cwd: REPO, env: { ...process.env, BROWSER: 'none', PORT: String(FRONT), REACT_APP_API_URL: `http://localhost:${BACK}`, DATABASE_URL: '' }, shell: true, stdio: 'ignore', windowsHide: true }); procs.push(fe);
  if (!(await waitPort(FRONT, 240000))) stop('the frontend did not start.');
  log(`[OK] frontend started on :${FRONT} (validated source, API = the local backend)`);

  // ── browser tests (synthetic records only) ───────────────────────────────────────────────────────────────────────
  const tenv = { ...process.env, E2E_PROFILE: 'staging', E2E_TAG: TAG, E2E_STAGING_CONFIG: cfgPath, E2E_EXPECT_HOST: expectHost, E2E_EXPECT_DB: expectDb, E2E_DENY_HOST: denyHost,
    E2E_EVIDENCE_DIR: process.env.E2E_EVIDENCE_DIR || path.join(artifactDir('Evidence'), `Gate3B_A3_${rehearsal ? 'rehearsal' : 'staging'}_${stamp}`) };
  const results = [];
  for (const f of ['p0_shipment_to_sale', 'staging_a3_extra']) {
    const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=300000', `tests/${f}.test.js`], { cwd: path.join(REPO, 'e2e'), env: tenv, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const out = (r.stdout || '') + (r.stderr || ''); fs.writeFileSync(path.join(OUT_LOGS, `${rehearsal ? 'rehearsal' : 'staging'}_a3_${f}_${stamp}.log`), out);
    const n = (k) => Number((new RegExp(`^# ${k} (\\d+)`, 'm').exec(out) || [0, 0])[1]);
    results.push({ file: f, tests: n('tests'), pass: n('pass'), fail: n('fail') }); log(`[${n('fail') || n('pass') !== n('tests') || !n('tests') ? 'FAIL' : 'OK'}] ${f}: ${n('pass')}/${n('tests')} passed`);
  }

  // ── verification ────────────────────────────────────────────────────────────────────────────────────────────────
  const c3 = newClient(); await c3.connect();
  const fin = await snapshot(c3); const problems = [];
  for (const t of Object.keys(TABLES)) for (const [id, h] of Object.entries(base.rows[t])) if (fin.rows[t][id] !== h) problems.push(`pre-existing ${t} row ${id} changed or vanished`);
  const q = async (sql, p = []) => (await c3.query(sql, p)).rows;
  const bad = async (what, sql, p = []) => { const r = await q(sql, p); if (r.length) problems.push(`${what}: ${r.length} (${JSON.stringify(r.slice(0, 3))})`); };
  await bad('new artworks not tagged', "select id, title from artworks where id not in (select unnest($1::text[])) and title not like $2", [Object.keys(base.rows.artworks), `${TAG}%`]);
  await bad('new shipments not tagged', 'select id from shipments where id > $1 and reference_number not like $2', [maxId.shipments, `${TAG}%`]);
  await bad('new units outside tagged artworks', "select p.id from physical_inventory p join artworks a on a.id = p.artwork_id where p.id > $1 and a.title not like $2", [maxId.physical_inventory, `${TAG}%`]);
  await bad('new movements on pre-existing units', 'select id from inventory_movements where id > $1 and physical_inventory_id is not null and physical_inventory_id <= $2', [maxId.inventory_movements, maxId.physical_inventory]);
  await bad('new orders not synthetic', "select id from order_requests where id > $1 and customer_email not like '%@example.invalid'", [maxId.order_requests]);
  await bad('manifest quantity != units', 'select si.id from shipment_items si where si.shipment_id > $1 and si.quantity <> (select count(*) from physical_inventory p where p.shipment_id = si.shipment_id and p.artwork_id = si.artwork_id and p.artwork_size_id is not distinct from si.artwork_size_id)', [maxId.shipments]);
  await bad('unit without a manifest line', 'select p.id from physical_inventory p where p.shipment_id is not null and not exists (select 1 from shipment_items si where si.shipment_id = p.shipment_id and si.artwork_id = p.artwork_id and si.artwork_size_id is not distinct from p.artwork_size_id)');
  await bad('order line linked to a unit that is not RESERVED/SOLD', "select i.id from order_request_items i join physical_inventory p on p.id = i.physical_inventory_id where p.status not in ('RESERVED','SOLD')");
  await bad('RESERVED/SOLD unit without exactly one order line', "select p.id from physical_inventory p where p.status in ('RESERVED','SOLD') and (select count(*) from order_request_items i where i.physical_inventory_id = p.id) <> 1");
  await bad('FULFILLED order line without a SOLD unit (non made-to-order)', "select i.id from order_request_items i join order_requests o on o.id = i.order_request_id left join physical_inventory p on p.id = i.physical_inventory_id where o.status = 'FULFILLED' and i.snapshot_availability <> 'MADE_TO_ORDER' and (p.status is distinct from 'SOLD')");
  await bad('duplicate manifest lines', 'select shipment_id, artwork_id, artwork_size_id from shipment_items group by 1,2,3 having count(*) > 1');
  const outside = Object.keys(fin.counts).filter((t) => !(t in TABLES) && fin.counts[t] !== base.counts[t]);
  if (outside.length) problems.push(`writes outside the test scope: ${outside.join(', ')}`);
  const delta = Object.fromEntries(Object.keys(TABLES).map((t) => [t, fin.counts[t] - base.counts[t]]));
  const hid = await c3.query("update artworks set show_on_website = false where title like $1 and show_on_website = true", [`${TAG}%`]);
  await c3.end();
  const ok = !problems.length && results.every((r) => r.tests > 0 && r.pass === r.tests && r.fail === 0);
  const summary = { stamp, target: `${dbUrl.hostname}/${expectDb}`, rehearsal: !!rehearsal, results, newRowsByTable: delta, hiddenSyntheticArtworks: hid.rowCount, problems, verdict: ok ? 'PASS' : 'FAIL' };
  fs.writeFileSync(path.join(OUT, `${rehearsal ? 'rehearsal' : 'staging'}_a3_results_${stamp}.json`), JSON.stringify(summary, null, 1));
  log('\nNew rows by table: ' + JSON.stringify(delta)); log('Synthetic artworks hidden again: ' + hid.rowCount);
  log(problems.length ? 'PROBLEMS:\n - ' + problems.join('\n - ') : 'Preservation: every pre-existing row unchanged; every new row tagged; all relationships consistent; no writes outside the test scope.');
  log(`\nA3 ${summary.verdict}${rehearsal ? ' (REHEARSAL)' : ''}`);
  cleanup(); process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('ERROR:', e.message); cleanup(); process.exit(1); });
