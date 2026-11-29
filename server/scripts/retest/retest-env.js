'use strict';
// Gate 3A targeted manual-retest environment: an ISOLATED scratch database + a local backend and frontend.
//
//   cd C:\Development\Projects\chitrakala-arts\server
//   node scripts/retest/retest-env.js <command>
//
// Commands:  setup | start | seed | up | status | stop | reset | cleanup | credentials
//   up        = setup (if needed) + start backend + seed (if empty) + start frontend   (the usual one-shot command)
//   reset     = stop, drop the scratch database, then `up` again (fresh synthetic fixtures)
//   cleanup   = stop everything, drop the scratch database, delete credentials/logs/state (the end-of-review command)
//
// SAFETY (enforced in code):
//   * the backend is only ever started against a loopback database named chitrakala_scratch_* (never chitrakala_dev,
//     staging or production); the dev database is only READ (schema dump) when the scratch database is created
//   * throwaway admin password / JWT secret are generated and stored in the state folder, never printed or logged
//   * contact form runs in dry-run mode (no real e-mail); no RESEND key is set for the backend
//   * all data is synthetic (titles say so; e-mail addresses use @example.invalid)

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const SERVER_DIR = path.join(__dirname, '..', '..');
const REPO_DIR = path.join(SERVER_DIR, '..');
require('dotenv').config({ path: path.join(SERVER_DIR, '.env'), quiet: true });
const { Pool } = require(path.join(SERVER_DIR, 'node_modules', 'pg'));

const DB_NAME = 'chitrakala_scratch_retest';
const BACKEND_PORT = 5000;
const FRONTEND_PORT = 3000;
// A plain folder in the user profile (NOT under AppData: the Claude desktop app's processes see a virtualized copy of AppData,
// so a file written there would be invisible to your own PowerShell window).
const STATE_DIR = path.join(os.homedir(), '.chitrakala-gate3a-retest');
const F = {
  creds: path.join(STATE_DIR, 'admin-credentials.txt'),
  state: path.join(STATE_DIR, 'state.json'),
  backendLog: path.join(STATE_DIR, 'backend.log'),
  frontendLog: path.join(STATE_DIR, 'frontend.log'),
};
const PG_BIN = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';

// ── connection details come from server/.env (host, port, user, password); the dev DB is only read ──────────────
function baseUrl() {
  if (!process.env.DATABASE_URL) throw new Error('server/.env has no DATABASE_URL (needed only to reach the local PostgreSQL server).');
  const u = new URL(process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) throw new Error('Refusing to continue: the PostgreSQL host is not loopback.');
  return u;
}
function dbUrl(name) { const u = baseUrl(); u.pathname = '/' + name; return u.toString(); }
function assertScratch(name) {
  if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(name) || name === 'chitrakala_dev') throw new Error(`Refusing: "${name}" is not a scratch database.`);
}
const pgEnv = () => ({ ...process.env, PGPASSWORD: decodeURIComponent(baseUrl().password) });
const pgArgs = () => { const u = baseUrl(); return ['-h', u.hostname, '-p', u.port || '5432', '-U', decodeURIComponent(u.username)]; };

const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function ensureState() { fs.mkdirSync(STATE_DIR, { recursive: true }); }
const readState = () => (fs.existsSync(F.state) ? JSON.parse(fs.readFileSync(F.state, 'utf8')) : {});
const writeState = (s) => { ensureState(); fs.writeFileSync(F.state, JSON.stringify(s)); };
function secrets() {
  ensureState();
  const s = readState();
  if (!s.jwt) s.jwt = crypto.randomBytes(24).toString('hex');
  if (!s.adminPassword) {
    s.adminPassword = crypto.randomBytes(9).toString('hex');
    fs.writeFileSync(F.creds,
      `Gate 3A retest admin (THROWAWAY, scratch database only)\r\nURL:      http://localhost:${FRONTEND_PORT}/ckk-secure-admin\r\nUsername: admin\r\nPassword: ${s.adminPassword}\r\n`);
  }
  writeState(s);
  return s;
}
const portOpen = (port) => new Promise((res) => {
  const s = net.connect({ port, host: '127.0.0.1' }); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false));
});
async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(1000); }
  throw new Error(`Timed out waiting for ${label}`);
}
function killTree(pid) { if (pid) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); }
function killPort(port) {
  const r = spawnSync('powershell', ['-NoProfile', '-Command',
    `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }`], { stdio: 'ignore' });
  return r.status;
}

// ── database lifecycle ───────────────────────────────────────────────────────────────────────────────────────────
async function dbExists() {
  const p = new Pool({ connectionString: dbUrl('postgres') });
  try { return (await p.query('SELECT 1 FROM pg_database WHERE datname=$1', [DB_NAME])).rows.length > 0; } finally { await p.end(); }
}
async function setup() {
  assertScratch(DB_NAME);
  secrets();
  if (await dbExists()) { log(`Scratch database ${DB_NAME} already exists (use "reset" for a fresh one).`); return; }
  const admin = new Pool({ connectionString: dbUrl('postgres') });
  await admin.query(`CREATE DATABASE ${DB_NAME}`); await admin.end();
  log(`Created ${DB_NAME}. Copying the SCHEMA ONLY (no data) from chitrakala_dev (read-only)...`);
  const dump = spawnSync(`${PG_BIN}/pg_dump.exe`, [...pgArgs(), '-s', '--no-owner', '--no-privileges', '-d', 'chitrakala_dev'], { env: pgEnv(), maxBuffer: 1e9 });
  if (dump.status !== 0) throw new Error('pg_dump failed: ' + String(dump.stderr).slice(0, 300));
  const tmp = path.join(STATE_DIR, 'schema.sql'); fs.writeFileSync(tmp, dump.stdout);
  const run = (file) => spawnSync(`${PG_BIN}/psql.exe`, [...pgArgs(), '-d', DB_NAME, '-q', '-v', 'ON_ERROR_STOP=0', '-f', file], { env: pgEnv() });
  run(tmp); fs.unlinkSync(tmp);
  for (const m of ['migrate_arch_inv08_reservation_constraint.sql', 'migrate_arch_inv10_customer_pricing.sql']) {
    const r = run(path.join(SERVER_DIR, 'dbMigration', m));
    if (r.status !== 0) throw new Error(`Migration ${m} failed: ${String(r.stderr).slice(0, 300)}`);
    log(`Applied ${m} to the scratch database.`);
  }
}
async function dropDb() {
  assertScratch(DB_NAME);
  const p = new Pool({ connectionString: dbUrl('postgres') });
  try {
    await p.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND pid<>pg_backend_pid()', [DB_NAME]);
    await p.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  } finally { await p.end(); }
}

// ── servers ──────────────────────────────────────────────────────────────────────────────────────────────────────
async function startBackend() {
  assertScratch(DB_NAME);
  if (await portOpen(BACKEND_PORT)) { log(`Something already listens on ${BACKEND_PORT}; assuming the backend is running.`); return; }
  const s = secrets();
  const out = fs.openSync(F.backendLog, 'a');
  // empty users table lets startup create the throwaway admin with the generated password
  const pool = new Pool({ connectionString: dbUrl(DB_NAME) }); await pool.query('DELETE FROM users'); await pool.end();
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
    DATABASE_URL: dbUrl(DB_NAME), PORT: String(BACKEND_PORT), JWT_SECRET: s.jwt, DEFAULT_ADMIN_PASSWORD: s.adminPassword,
    NODE_ENV: 'test', CONTACT_FORM_DRY_RUN: 'true',
  };
  const child = spawn(process.execPath, ['server.js'], { cwd: SERVER_DIR, env, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  const st = readState(); st.backendPid = child.pid; writeState(st);
  await waitFor(() => portOpen(BACKEND_PORT), 60000, `the backend on port ${BACKEND_PORT}`);
  log(`Backend running on http://localhost:${BACKEND_PORT} (scratch database ${DB_NAME}, contact form in dry-run mode).`);
}
async function startFrontend() {
  if (await portOpen(FRONTEND_PORT)) { log(`Something already listens on ${FRONTEND_PORT}; assuming the frontend is running.`); return; }
  const out = fs.openSync(F.frontendLog, 'a');
  const env = { ...process.env, BROWSER: 'none', PORT: String(FRONTEND_PORT), REACT_APP_API_URL: `http://localhost:${BACKEND_PORT}` };
  delete env.DATABASE_URL;
  const child = spawn('npm.cmd', ['start'], { cwd: REPO_DIR, env, detached: true, stdio: ['ignore', out, out], windowsHide: true, shell: true });
  child.unref();
  const st = readState(); st.frontendPid = child.pid; writeState(st);
  log('Starting the frontend (first compile takes about a minute)...');
  await waitFor(() => portOpen(FRONTEND_PORT), 240000, `the frontend on port ${FRONTEND_PORT}`);
  log(`Frontend running on http://localhost:${FRONTEND_PORT}.`);
}
function stopAll() {
  const st = readState();
  killTree(st.backendPid); killTree(st.frontendPid);
  killPort(BACKEND_PORT); killPort(FRONTEND_PORT);
  delete st.backendPid; delete st.frontendPid; if (fs.existsSync(F.state)) writeState(st);
  log('Stopped the retest backend and frontend.');
}

// ── synthetic fixtures ───────────────────────────────────────────────────────────────────────────────────────────
async function seed() {
  assertScratch(DB_NAME);
  const s = secrets();
  const base = `http://127.0.0.1:${BACKEND_PORT}`;
  const pool = new Pool({ connectionString: dbUrl(DB_NAME) });
  const { calculateUsdPrice } = require(path.join(SERVER_DIR, 'priceUtils'));
  const sharp = require(path.join(SERVER_DIR, 'node_modules', 'sharp'));
  try {
    if ((await pool.query(`SELECT count(*)::int n FROM artworks WHERE id LIKE 'G3R-%'`)).rows[0].n > 0) { log('Fixtures already present (use "reset" for a fresh set).'); return; }
    let token = null;
    const api = async (method, url, body, auth = true) => {
      const headers = { 'Content-Type': 'application/json' };
      if (auth && token) headers.Authorization = `Bearer ${token}`;
      const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      let json = null; try { json = await r.json(); } catch { /* empty */ }
      if (r.status >= 400) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(json)}`);
      return json;
    };
    token = (await api('POST', '/api/auth/login', { username: 'admin', password: s.adminPassword }, false)).token;

    const FX = 92.4; const MULT = 2.25;
    await pool.query(`INSERT INTO pricing_settings (key, value, updated_at) VALUES ('fx_rate',$1,now()),('usd_multiplier',$2,now())
                      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [String(FX), String(MULT)]);
    // Clearly SYNTHETIC test images with different aspect ratios (a real photograph is never substituted): a perfect
    // circle, a frame and corner markers make any cropping or distortion obvious on sight.
    const testImage = (w, h, label, hex) => {
      const m = 40; const cx = w / 2; const cy = h / 2; const r = Math.min(w, h) * 0.3;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
        <rect width="${w}" height="${h}" fill="${hex}"/>
        <rect x="${m}" y="${m}" width="${w - 2 * m}" height="${h - 2 * m}" fill="none" stroke="#1f2a37" stroke-width="10"/>
        <line x1="${m}" y1="${m}" x2="${w - m}" y2="${h - m}" stroke="#1f2a37" stroke-width="3" opacity="0.35"/>
        <line x1="${w - m}" y1="${m}" x2="${m}" y2="${h - m}" stroke="#1f2a37" stroke-width="3" opacity="0.35"/>
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="#ffffff" stroke="#b42318" stroke-width="14"/>
        <text x="${cx}" y="${cy - 10}" font-family="Arial, Helvetica, sans-serif" font-size="${Math.round(r * 0.26)}" font-weight="700" text-anchor="middle" fill="#1f2a37">SYNTHETIC</text>
        <text x="${cx}" y="${cy + r * 0.28}" font-family="Arial, Helvetica, sans-serif" font-size="${Math.round(r * 0.26)}" font-weight="700" text-anchor="middle" fill="#1f2a37">TEST IMAGE</text>
        <text x="${cx}" y="${h - m - 40}" font-family="Arial, Helvetica, sans-serif" font-size="30" text-anchor="middle" fill="#1f2a37">${label} · not a product photograph</text>
        <text x="${m + 24}" y="${m + 50}" font-family="Arial, Helvetica, sans-serif" font-size="30" fill="#1f2a37">TOP-LEFT</text>
        <text x="${w - m - 24}" y="${h - m - 100}" font-family="Arial, Helvetica, sans-serif" font-size="30" text-anchor="end" fill="#1f2a37">BOTTOM-RIGHT</text>
      </svg>`;
      return sharp(Buffer.from(svg)).png().toBuffer();
    };
    const imgA = await testImage(900, 1200, 'G3R-01 · 3:4 portrait', '#e8eef5');   // portrait
    const imgB = await testImage(1200, 900, 'G3R-02 · 4:3 landscape', '#f1ead9');  // landscape

    // artworks: [id, title, category, status, public, inrPrice|null, sku|null, image, dimensions]
    const A = [
      ['G3R-01', 'Lotus Mandala (synthetic fixture)', 'dot-mandala', 'IN_STOCK', true, null, 'CKS-2026-DM-90001', imgA, null],
      ['G3R-02', 'Peacock Lippan (synthetic fixture)', 'lippan-art', 'IN_STOCK', true, 2500, 'CKS-2026-LA-90002', imgB, '18 x 18 in'],
      ['G3R-03', 'Sold-out Sun Mandala (synthetic fixture)', 'dot-mandala', 'IN_STOCK', true, 4000, 'CKS-2026-DM-90003', null, '12 x 12 in'],
      ['G3R-04', 'Block-print Panel (synthetic fixture)', 'textile-design', 'IN_STOCK', true, 5000, 'CKS-2026-TD-90004', null, '24 x 36 in'],
      ['G3R-05', 'Walkthrough Shipment Piece (synthetic fixture)', 'textile-design', 'IN_STOCK', false, 3000, 'CKS-2026-TD-90005', null, '10 x 10 in'],
      ['G3R-10', 'Made-to-order Mandala (synthetic fixture)', 'dot-mandala', 'MADE_TO_ORDER', true, 4000, 'CKS-2026-DM-90010', null, '20 x 20 in'],
      ['G3R-11', 'Made-to-order Lippan (synthetic fixture)', 'lippan-art', 'MADE_TO_ORDER', true, null, 'CKS-2026-LA-90011', null, null],
      ['G3R-13', 'Public Piece Without SKU (synthetic fixture)', 'textile-design', 'IN_STOCK', true, 3000, null, null, '14 x 14 in'],
      ['G3R-14', 'Legacy Single-price Piece (synthetic fixture)', 'lippan-art', 'IN_STOCK', true, 1500, 'CKS-2026-LA-90014', null, '12 x 12 in'],
      ['G3R-18', 'Sized Piece With Size-less Stock (synthetic fixture)', 'dot-mandala', 'IN_STOCK', true, null, 'CKS-2026-DM-90018', null, null],
      ['G3R-19', 'Draft Shipment Piece (synthetic fixture)', 'textile-design', 'IN_STOCK', false, 2000, 'CKS-2026-TD-90019', null, '8 x 8 in'],
      ['G3R-20', 'Inspection Walkthrough Piece (synthetic fixture)', 'lippan-art', 'IN_STOCK', false, 2000, 'CKS-2026-LA-90020', null, '8 x 8 in'],
      ['G3R-21', 'Ready-to-ship Piece (synthetic fixture)', 'dot-mandala', 'IN_STOCK', false, 2000, 'CKS-2026-DM-90021', null, '8 x 8 in'],
    ];
    for (const [id, title, cat, status, isPublic, inr, sku, img, dims] of A) {
      const usd = inr ? calculateUsdPrice(inr, FX, MULT) : null;
      await pool.query(
        `INSERT INTO artworks (id, title, category, price, price_inr, price_usd, fx_rate_used, multiplier_used, description, dimensions, materials,
                               image, featured, status, show_on_website, sku, image_data, image_mime_type, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,'Synthetic test materials',NULL,false,$10,$11,$12,$13,$14,now(),now())`,
        [id, title, cat, inr, usd, inr ? FX : null, inr ? MULT : null,
         'Synthetic artwork created only for the local Gate 3A retest. It is not a real product.', dims, status, isPublic, sku, img, img ? 'image/png' : null]);
    }
    // sizes: legacy rows (price_usd NULL) keep their published whole-dollar price; STORED rows carry the approved tiers
    const sizes = [
      ['G3R-01', 'Small', 1000, false], ['G3R-01', 'Medium', 2000, false], ['G3R-01', 'Large', 3000, false], ['G3R-01', 'XL', 4000, true],
      ['G3R-11', 'Small', 1500, false], ['G3R-11', 'Large', 2500, true],
      ['G3R-18', 'Small', 1500, false], ['G3R-18', 'Large', 3500, false],
    ];
    const sid = {};
    for (const [art, label, inr, stored] of sizes) {
      const r = await pool.query('INSERT INTO artwork_sizes (artwork_id, size_label, price, price_usd) VALUES ($1,$2,$3,$4) RETURNING id',
        [art, label, inr, stored ? calculateUsdPrice(inr, FX, MULT) : null]);
      sid[`${art}/${label}`] = r.rows[0].id;
    }
    const unit = async (art, size, status) => (await pool.query(
      `INSERT INTO physical_inventory (artwork_id, artwork_size_id, status, source, created_at, updated_at) VALUES ($1,$2,$3,'retest-fixture',now(),now()) RETURNING id`,
      [art, size ? sid[`${art}/${size}`] : null, status])).rows[0].id;
    // stock: G3R-01 Small x2 + Medium available, Large damaged only, XL none; G3R-03 sold out; G3R-18 only size-less units
    await unit('G3R-01', 'Small', 'AVAILABLE'); await unit('G3R-01', 'Small', 'AVAILABLE'); await unit('G3R-01', 'Medium', 'AVAILABLE');
    await unit('G3R-01', 'Large', 'DAMAGED');
    await unit('G3R-03', null, 'SOLD');
    await unit('G3R-04', null, 'AVAILABLE'); await unit('G3R-13', null, 'AVAILABLE');
    const legacyUnit = await unit('G3R-14', null, 'AVAILABLE');
    await unit('G3R-18', null, 'AVAILABLE'); await unit('G3R-18', null, 'AVAILABLE');
    await unit('G3R-11', 'Small', 'AVAILABLE');

    // shipments through the real API (so movements and audit rows exist)
    const shipment = async (ref, items) => {
      const sh = await api('POST', '/api/admin/shipments', { reference_number: ref, source_location: 'India - Artist Studio', destination_location: 'USA - Warehouse' });
      for (const it of items) await api('POST', `/api/admin/shipments/${sh.id}/items`, it);
      return sh.id;
    };
    const advance = async (id, steps) => { for (const b of steps) await api('PATCH', `/api/admin/shipments/${id}`, b); };
    const pis = async (id) => (await pool.query('SELECT id FROM physical_inventory WHERE shipment_id=$1 ORDER BY id', [id])).rows.map((r) => r.id);
    const piPatch = (id, b) => api('PATCH', `/api/admin/physical-inventory/${id}/status`, b);
    const toDelivered = [{ status: 'SHIPPED', carrier: 'Retest Carrier' }, { status: 'IN_TRANSIT' }, { status: 'CUSTOMS' }, { status: 'DELIVERED' }];

    const delivered = await shipment('G3R-SHIP-DELIVERED', [{ artwork_id: 'G3R-02', quantity: 3 }, { artwork_id: 'G3R-20', quantity: 2 }]);
    await advance(delivered, toDelivered);
    const dUnits = await pis(delivered);                                    // first 3 = G3R-02, last 2 = G3R-20 (RECEIVED)
    for (const id of dUnits.slice(0, 3)) { await piPatch(id, { status: 'INSPECTED' }); await piPatch(id, { status: 'AVAILABLE' }); }
    await piPatch(dUnits[2], { status: 'DAMAGED', condition_notes: 'Synthetic fixture: hairline crack on the frame' });

    const closed = await shipment('G3R-SHIP-CLOSED', [{ artwork_id: 'G3R-05', quantity: 1 }]);
    await advance(closed, [...toDelivered, { status: 'CLOSED' }]);
    await shipment('G3R-SHIP-DRAFT', [{ artwork_id: 'G3R-19', quantity: 2 }]);
    const ready = await shipment('G3R-SHIP-READY', [{ artwork_id: 'G3R-21', quantity: 2 }]);
    await advance(ready, [{ status: 'READY_TO_SHIP' }]);
    const cancelled = await shipment('G3R-SHIP-CANCELLED', []);
    await advance(cancelled, [{ status: 'CANCELLED', cancellation_reason: 'Synthetic fixture: created by mistake' }]);

    // order requests through the public API (quotes, availability requests), then admin lifecycle states
    const order = async (items, country, extra = {}) => (await api('POST', '/api/order-requests',
      { name: 'Retest Customer', email: 'retest@example.invalid', items, country_code: country, ...extra }, false)).orderRequest;
    const status = (id, st) => api('PATCH', `/api/admin/order-requests/${id}/status`, { status: st });
    const o1 = await order([{ artwork_id: 'G3R-04', quantity: 1 }], 'US');                                   // NEW, in stock
    const o2 = await order([{ artwork_id: 'G3R-01', artwork_size_id: sid['G3R-01/Small'], quantity: 1 }], 'GB'); // CONFIRMED, reservation walkthrough
    await status(o2.id, 'CONFIRMED');
    const o3 = await order([{ artwork_id: 'G3R-14', quantity: 1 }], 'IN');                                    // FULFILLED
    await status(o3.id, 'CONFIRMED');
    const o3i = (await api('GET', `/api/admin/order-requests/${o3.id}`)).items[0].id;
    await api('POST', `/api/admin/order-requests/${o3.id}/reserve`, { item_id: o3i, physical_inventory_id: legacyUnit });
    await status(o3.id, 'FULFILLED');
    await unit('G3R-14', null, 'AVAILABLE');                                                                 // keeps G3R-14 In Stock after that sale
    const o4 = await order([{ artwork_id: 'G3R-13', quantity: 1 }], 'US'); await status(o4.id, 'CANCELLED');   // CANCELLED
    const o5 = await order([{ artwork_id: 'G3R-18', artwork_size_id: sid['G3R-18/Small'], quantity: 1 }, { artwork_id: 'G3R-03', quantity: 1 }], 'US'); // availability requests
    const o6 = await order([{ artwork_id: 'G3R-04', quantity: 1 }], null);                                    // legacy-style: no country, no quote

    await api('PUT', '/api/contact', { emails: ['contact-placeholder@example.invalid'], phone: '', address: { street: '', city: '', state: '', zip: '' },
      hours: { weekdays: '', weekend: '' }, social: {}, showHours: false, showAddress: false, showSocial: false });
    const info = { orders: { new: o1.id, confirmed: o2.id, fulfilled: o3.id, cancelled: o4.id, availabilityRequests: o5.id, noQuote: o6.id },
      shipments: { delivered, closed, ready, cancelled } };
    const st = readState(); st.fixtures = info; writeState(st);
    log('Synthetic fixtures created.');
  } finally { await pool.end(); }
}

async function status() {
  const st = readState();
  const exists = await dbExists().catch(() => false);
  log(`Scratch database ${DB_NAME}: ${exists ? 'present' : 'absent'}`);
  log(`Backend  http://localhost:${BACKEND_PORT}: ${(await portOpen(BACKEND_PORT)) ? 'RUNNING' : 'stopped'}`);
  log(`Frontend http://localhost:${FRONTEND_PORT}: ${(await portOpen(FRONTEND_PORT)) ? 'RUNNING' : 'stopped'}`);
  log(`State folder: ${STATE_DIR}  (credentials file ${fs.existsSync(F.creds) ? 'present' : 'absent'})`);
  if (st.fixtures) log('Fixtures: ' + JSON.stringify(st.fixtures));
}

async function up() {
  await setup(); await startBackend(); await seed(); await startFrontend(); await status();
  log('\nCredentials: run   Get-Content "' + F.creds + '"');
}

(async () => {
  const cmd = process.argv[2];
  if (cmd === 'setup') await setup();
  else if (cmd === 'start') { await startBackend(); await startFrontend(); }
  else if (cmd === 'seed') await seed();
  else if (cmd === 'up') await up();
  else if (cmd === 'status') await status();
  else if (cmd === 'stop') stopAll();
  else if (cmd === 'reset') { stopAll(); await sleep(1500); await dropDb(); const st = readState(); delete st.fixtures; if (fs.existsSync(F.state)) writeState(st); fs.rmSync(F.backendLog, { force: true }); await up(); }
  else if (cmd === 'cleanup') { stopAll(); await sleep(1500); await dropDb(); fs.rmSync(STATE_DIR, { recursive: true, force: true }); log(`Dropped ${DB_NAME}; deleted ${STATE_DIR}. The retest environment is gone.`); }
  else if (cmd === 'credentials') log(fs.existsSync(F.creds) ? `Credentials file: ${F.creds}\nShow it with:  Get-Content "${F.creds}"` : 'No credentials yet (run "up" first).');
  else { log('Usage: node scripts/retest/retest-env.js setup|start|seed|up|status|stop|reset|cleanup|credentials'); process.exit(2); }
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
