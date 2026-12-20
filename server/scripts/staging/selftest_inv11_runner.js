'use strict';
// ARCH-INV-11: LOCAL rehearsal of the staging migration procedure. Not part of CI; contacts nothing outside this machine.
//
//   node server/scripts/staging/selftest_inv11_runner.js
//
// It creates a NEW throwaway PostgreSQL 18 cluster on loopback (random port and password), builds the repository schema
// WITHOUT the invoicing migration, runs the real backend, the real run_staging_backup.js and the real
// run_inv11_staging.js against a chitrakala_scratch_* database, and removes cluster, database and credentials afterwards.
// The local PostgreSQL service (and chitrakala_dev) is never contacted. All data is invented.
// Evidence: <artifact root>\ARCH-INV-11\{Logs,Reports}.

process.env.CHITRAKALA_ARTIFACT_FEATURE = process.env.CHITRAKALA_ARTIFACT_FEATURE || 'ARCH-INV-11';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const ROOT = path.join(SERVER, '..');
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const T = require('./stagingTarget');
const { artifactDir } = require('../lib/artifactPaths');

const PG = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const DB = 'chitrakala_scratch_inv11runner';
const CONFIG = '.env.staging-inv11selftest.local'; // matches the Git-ignored server/.env.staging* pattern
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const LOGFILE = path.join(artifactDir('Logs'), `inv11_runner_rehearsal_${stamp}.log`);
const results = [];
const outputs = [];
const cleanup = [];
const out = (line) => { console.log(line); fs.appendFileSync(LOGFILE, line + '\n'); };
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  out(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
  if (!ok) throw new Error(`check failed: ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const baseEnv = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP });
const pg = (exe, args, extra = {}) => spawnSync(path.join(PG, exe), args, { env: baseEnv(), encoding: 'utf8', windowsHide: true, ...extra });
const shred = (f) => { if (!fs.existsSync(f)) return; const n = Math.max(64, fs.statSync(f).size); fs.writeFileSync(f, crypto.randomBytes(n)); fs.rmSync(f, { force: true }); };

(async () => {
  fs.writeFileSync(LOGFILE, '');
  out(`ARCH-INV-11 staging runner rehearsal, ${new Date().toISOString()}`);
  if (T.checkProcessEnvironment(process.env).length) throw new Error('unset PG*/DATABASE_URL variables first');
  if (!T.SCRATCH_RE.test(DB)) throw new Error('internal: scratch name');
  if (fs.existsSync(path.join(SERVER, CONFIG))) throw new Error(`${CONFIG} already exists; remove it first`);

  // ── throwaway cluster ──────────────────────────────────────────────────────────────────────────────────────────────
  const work = fs.mkdtempSync(path.join(artifactDir('Working'), `inv11_rehearsal_${stamp}_`));
  const artifacts = path.join(work, 'artifacts');
  const password = crypto.randomBytes(24).toString('base64url');
  const adminPassword = crypto.randomBytes(18).toString('base64url');
  const pwFile = path.join(work, 'pw.txt');
  const data = path.join(work, 'cluster');
  fs.writeFileSync(pwFile, password, { mode: 0o600 });
  let started = false;
  cleanup.push(() => {
    if (started) pg('pg_ctl.exe', ['-D', data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' });
    shred(pwFile); shred(path.join(SERVER, CONFIG));
    fs.rmSync(work, { recursive: true, force: true });
    out(`cleanup: cluster stopped, work folder ${fs.existsSync(work) ? 'NOT removed: ' + work : 'removed'}, configuration file ${fs.existsSync(path.join(SERVER, CONFIG)) ? 'NOT removed' : 'removed'}`);
  });
  if (pg('initdb.exe', ['-D', data, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${pwFile}`, '-E', 'UTF8', '--locale=C', '--no-instructions']).status !== 0) throw new Error('initdb failed');
  const port = await freePort();
  if (pg('pg_ctl.exe', ['-D', data, '-l', path.join(work, 'postgres.log'), '-w', '-t', '60', '-o', `-p ${port} -c listen_addresses=127.0.0.1`, 'start'], { stdio: 'ignore' }).status !== 0) throw new Error('the cluster did not start');
  started = true;
  const url = `postgresql://postgres:${password}@127.0.0.1:${port}/${DB}`;

  // Schema from the repository, without the invoicing migration.
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'ci', 'db', 'schema-build.json'), 'utf8'));
  manifest.profiles.pre_inv11 = { exclude: ['server/dbMigration/migrate_arch_inv11_invoicing.sql', 'server/dbMigration/migrate_arch_inv11_draft_void.sql', 'server/dbMigration/migrate_arch_pos01_sales.sql'] };
  const manifestFile = path.join(work, 'schema-build.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const built = spawnSync(process.execPath, [path.join(ROOT, '.github', 'ci', 'db', 'build-test-database.cjs'), '--profile', 'pre_inv11', '--manifest', manifestFile], { env: { ...baseEnv(), DATABASE_URL: url }, encoding: 'utf8' });
  check('scratch database built without the invoicing migration', built.status === 0, built.stderr);
  const db = new Client({ host: '127.0.0.1', port, user: 'postgres', password, database: DB });
  await db.connect();
  cleanup.push(() => db.end().catch(() => {}));
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  const version = (await q('show server_version'))[0].server_version;
  check(`server is PostgreSQL 18 (${version})`, version.startsWith('18'));

  // ── the real backend ───────────────────────────────────────────────────────────────────────────────────────────────
  let backend = null;
  const startBackend = async () => {
    const p = await freePort();
    const child = spawn(process.execPath, ['server.js'], { cwd: SERVER, env: { ...baseEnv(), DATABASE_URL: url, PORT: String(p), JWT_SECRET: crypto.randomBytes(24).toString('hex'), DEFAULT_ADMIN_PASSWORD: adminPassword, NODE_ENV: 'test', RESEND_API_KEY: 'disabled-in-rehearsal' } });
    let log = '';
    child.stderr.on('data', (d) => { log = (log + d).slice(-2000); });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error(`backend did not start: ${log}`)), 40000);
      child.stdout.on('data', (d) => { if (String(d).includes('Server running')) { clearTimeout(t); res(); } });
      child.on('exit', (code) => { clearTimeout(t); rej(new Error(`backend exited ${code}: ${log}`)); });
    });
    child.removeAllListeners('exit');
    backend = { child, base: `http://127.0.0.1:${p}`, token: null };
    const r = await call('POST', '/api/auth/login', { username: 'admin', password: adminPassword });
    backend.token = r.body.token;
  };
  const stopBackend = () => { if (backend) backend.child.kill(); backend = null; };
  cleanup.push(stopBackend);
  async function call(method, route, body, anonymous) {
    const form = body instanceof FormData;
    const headers = {};
    if (backend.token && !anonymous) headers.Authorization = `Bearer ${backend.token}`;
    if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
    const r = await fetch(backend.base + route, { method, headers, body: body === undefined ? undefined : form ? body : JSON.stringify(body) });
    return { status: r.status, body: (r.headers.get('content-type') || '').includes('json') ? await r.json() : null };
  }
  const ok = async (method, route, body) => {
    const r = await call(method, route, body);
    if (r.status < 200 || r.status > 299) throw new Error(`${method} ${route} -> ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  await q('DELETE FROM users');
  await startBackend();

  const artwork = async (title) => { await sleep(5); return ok('POST', '/api/artworks', { title, category: 'rehearsal', description: 'Invented rehearsal artwork', status: 'IN_STOCK', price: '9999', sizes: [] }); };
  const shipment = async (ref) => (await ok('POST', '/api/admin/shipments', { reference_number: ref, source_location: 'Invented Origin', destination_location: 'Invented Destination' })).id;
  const addItem = async (s, a, quantity) => (await ok('POST', `/api/admin/shipments/${s}/items`, { artwork_id: a.id, quantity })).shipmentItem.id;
  const close = async (s) => { for (const status of ['READY_TO_SHIP', 'SHIPPED', 'IN_TRANSIT', 'CUSTOMS', 'DELIVERED', 'CLOSED']) await ok('PATCH', `/api/admin/shipments/${s}`, { status, ...(status === 'SHIPPED' ? { carrier: 'Invented Carrier' } : {}) }); };

  // "Historical, unclassified" records that must never change. STAG-PRE is the staging marker the runners require.
  const oldArt = await artwork('Historic invented artwork');
  const oldShipment = await shipment('STAG-PRE-001');
  const oldItem = await addItem(oldShipment, oldArt, 2);
  await close(oldShipment);
  await q("INSERT INTO order_requests (customer_name, customer_email) VALUES ('Invented Person', 'person@example.invalid')");

  // ── tool invocations ───────────────────────────────────────────────────────────────────────────────────────────────
  const writeConfig = () => fs.writeFileSync(path.join(SERVER, CONFIG), `DATABASE_URL=${url}\n`, { mode: 0o600 });
  const target = { 'staging-host': '127.0.0.1', 'staging-port': String(port), 'staging-db': DB, 'staging-major': '18', 'production-host': 'production.invalid', 'production-port': '5432', 'production-major': '17', 'config-file': CONFIG };
  const flags = (o) => Object.entries(o).filter(([, v]) => v !== undefined).flatMap(([k, v]) => (v === true ? [`--${k}`] : [`--${k}`, String(v)]));
  const tool = (script, first, options, env = {}) => {
    writeConfig();
    const r = spawnSync(process.execPath, [path.join(__dirname, script), ...first, ...flags(options)], { cwd: SERVER, env: { ...baseEnv(), CHITRAKALA_ARTIFACT_ROOT: artifacts, ...env }, encoding: 'utf8', windowsHide: true });
    const text = `${r.stdout}${r.stderr}`;
    outputs.push(text);
    return { status: r.status, text };
  };
  const runner = (mode, extra = {}, env) => tool('run_inv11_staging.js', [mode], { ...target, 'self-test-loopback': true, ...extra }, env);
  const passes = (name, r) => check(name, r.status === 0, r.text);
  const refuses = (name, r, pattern) => check(name, r.status === 3 && pattern.test(r.text), `exit ${r.status}\n${r.text}`);
  const latest = (feature, re) => { const dir = path.join(artifacts, feature, 'Reports'); const f = fs.readdirSync(dir).filter((n) => re.test(n)).sort().pop(); return f && path.join(dir, f); };

  const backup = tool('run_staging_backup.js', [], { ...target, 'self-test-loopback': true });
  passes('the existing backup runner passes (backup and restore proof)', backup);
  const backupResults = latest('ARCH-CICD-01', /_results\.json$/);
  const capture = { 'expect-invoicing': 'absent', 'backup-results': backupResults };

  // ── refusals before the baseline ───────────────────────────────────────────────────────────────────────────────────
  refuses('refused: wrong database name', runner('verify', { ...capture, 'staging-db': 'chitrakala_scratch_other' }), /not the stated staging database/);
  refuses('refused: wrong port', runner('verify', { ...capture, 'staging-port': String(port === 5432 ? 5433 : 5432) }), /not the stated staging port/);
  refuses('refused: wrong PostgreSQL major versions', runner('verify', { ...capture, 'staging-major': '17', 'production-major': '18' }), /must be 18/);
  refuses('refused: the production endpoint stated as staging', runner('verify', { ...capture, 'production-host': '127.0.0.1', 'production-port': String(port) }), /production endpoint/);
  refuses('refused: a non-loopback host in the self-test', runner('verify', { ...capture, 'staging-host': 'db.example.invalid' }), /loopback/);
  refuses('refused: a redirecting PGHOST variable', runner('verify', capture, { PGHOST: 'db.example.invalid' }), /PGHOST/);
  refuses('refused: hosted mode without the Railway confirmation', tool('run_inv11_staging.js', ['verify'], { ...target, ...capture, 'expect-commit': 'a'.repeat(40) }), /verified-in-railway-staging/);
  refuses('refused: a configuration file that is not Git-ignored', runner('verify', { ...capture, 'config-file': 'package.json' }), /not Git-ignored/);
  refuses('refused: apply without a baseline', runner('apply'), /needs --baseline/);
  const tampered = backupResults.replace('_results.json', '_tampered_results.json');
  const original = JSON.parse(fs.readFileSync(backupResults, 'utf8'));
  fs.writeFileSync(tampered, JSON.stringify({ ...original, backup: { ...original.backup, sha256: '0'.repeat(64) } }));
  refuses('refused: backup archive whose checksum differs', runner('verify', { ...capture, 'backup-results': tampered }), /missing or its SHA-256 differs/);
  await q("UPDATE shipments SET notes = 'changed after the backup' WHERE id = $1", [oldShipment]);
  refuses('refused: data changed since the backup', runner('verify', capture), /changed since the backup in: shipments/);
  await q('UPDATE shipments SET notes = NULL WHERE id = $1', [oldShipment]);
  await q("INSERT INTO shipments (reference_number, source_location, destination_location) VALUES ('stag-inv11-old', 'x', 'y')");
  refuses('refused: an existing record already carries the synthetic tag', runner('verify', capture), /already carry the STAG-INV11 tag/);
  await q("DELETE FROM shipments WHERE reference_number = 'stag-inv11-old'");

  passes('baseline captured (data equals the backup)', runner('verify', capture));
  const baseline = latest('ARCH-INV-11', /_baseline_.*\.json$/);

  // ── synthetic fixtures through the application, before the migration ───────────────────────────────────────────────
  const anonymous = await call('GET', '/api/admin/invoice-settings', undefined, true);
  const before = await call('GET', '/api/admin/invoice-settings');
  check('before the migration: anonymous 401, admin 503 INVOICING_NOT_AVAILABLE', anonymous.status === 401 && before.status === 503 && before.body.code === 'INVOICING_NOT_AVAILABLE', `${anonymous.status} ${before.status}`);
  const single = await artwork('STAG-INV11 Single piece');
  const set = await artwork('STAG-INV11 Four piece set');
  const synthetic = await shipment('STAG-INV11-A');
  const items = [await addItem(synthetic, single, 1), await addItem(synthetic, set, 2)];
  await close(synthetic);
  await addItem(await shipment('STAG-INV11-B'), single, 1);
  passes('fixtures created through the application are all classified as synthetic', runner('verify', { 'expect-invoicing': 'absent', baseline }));

  // ── things that must block the migration ───────────────────────────────────────────────────────────────────────────
  const blocked = async (name, change, undo, pattern) => {
    await change();
    refuses(`refused (verify): ${name}`, runner('verify', { 'expect-invoicing': 'absent', baseline }), pattern);
    refuses(`refused (apply): ${name}`, runner('apply', { baseline }), pattern);
    await undo();
  };
  const title = (await q('SELECT title FROM artworks WHERE id = $1', [oldArt.id]))[0].title;
  await blocked('a historical record changed', () => q("UPDATE artworks SET title = 'edited' WHERE id = $1", [oldArt.id]), () => q('UPDATE artworks SET title = $2 WHERE id = $1', [oldArt.id, title]), /artworks: 1 pre-existing row\(s\) changed/);
  await blocked('an untagged new record', () => q("INSERT INTO order_requests (customer_name, customer_email) VALUES ('Another', 'a@example.invalid')"), () => q("DELETE FROM order_requests WHERE customer_name = 'Another'"), /order_requests: 1 new row\(s\) are NOT tagged/);
  await blocked('a synthetic shipment line using a historical artwork', () => q("INSERT INTO shipment_items (shipment_id, artwork_id, quantity) VALUES ($1, $2, 1)", [synthetic, oldArt.id]), () => q('DELETE FROM shipment_items WHERE shipment_id = $1 AND artwork_id = $2', [synthetic, oldArt.id]), /shipment_items: 1 new row\(s\) are NOT tagged/);
  await blocked('a synthetic artwork shown on the website', () => q('UPDATE artworks SET show_on_website = true WHERE id = $1', [single.id]), () => q('UPDATE artworks SET show_on_website = false WHERE id = $1', [single.id]), /artworks: 1 new row\(s\) are NOT tagged/);

  // ── intentional migration failures: nothing may remain ─────────────────────────────────────────────────────────────
  const holder = new Client({ host: '127.0.0.1', port, user: 'postgres', password, database: DB });
  await holder.connect();
  await holder.query('BEGIN'); await holder.query('LOCK TABLE shipments IN ROW EXCLUSIVE MODE');
  const locked = runner('apply', { baseline });
  await holder.query('ROLLBACK'); await holder.end();
  check('forced failure (lock timeout): stopped, schema and data unchanged', locked.status === 3 && /55P03/.test(locked.text) && /schema unchanged, data unchanged/.test(locked.text), locked.text);
  await q('CREATE SCHEMA rehearsal');
  await q("CREATE FUNCTION rehearsal.fail() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE object_identity LIKE 'trg_inv11_audit_permanent%') THEN RAISE EXCEPTION 'rehearsal: forced failure'; END IF; END $$");
  await q("CREATE EVENT TRIGGER rehearsal_fail ON ddl_command_end WHEN TAG IN ('CREATE TRIGGER') EXECUTE FUNCTION rehearsal.fail()");
  const forced = runner('apply', { baseline });
  await q('DROP EVENT TRIGGER rehearsal_fail'); await q('DROP SCHEMA rehearsal CASCADE');
  check('forced failure (last statement): whole transaction rolled back', forced.status === 3 && /forced failure/.test(forced.text) && /schema unchanged, data unchanged/.test(forced.text), forced.text);
  check('no invoicing table remains after the failures', (await q("SELECT to_regclass('public.shipment_invoicing_audit') t, to_regclass('public.invoicing_settings') s"))[0].t === null);

  // ── apply ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  const applied = runner('apply', { baseline });
  passes('apply passes: applied, applied again as a no-op, schema and data proven', applied);
  check('apply reports 258 additive objects and a no-op second run', /258 new objects, none removed or changed/.test(applied.text) && /second application is a no-op/.test(applied.text), applied.text);
  const postMigration = latest('ARCH-INV-11', /_post_migration_.*\.json$/);
  refuses('refused: apply on a database that already has the migration', runner('apply', { baseline }), /invoicing tables exist/);
  await sleep(21000);
  check('the running backend offers invoicing without a restart', (await call('GET', '/api/admin/invoice-settings')).status === 200);

  // ── invoicing on synthetic records ─────────────────────────────────────────────────────────────────────────────────
  const costing = () => ok('GET', `/api/admin/shipments/${synthetic}/costing`);
  for (const [i, itemId] of items.entries()) {
    const line = (await costing()).lines.find((l) => l.shipment_item_id === itemId);
    await ok('PUT', `/api/admin/shipments/${synthetic}/costing/lines/${itemId}`, { ...line, components_per_set: i ? 4 : 1, purchase_unit_cost: '500', version: line.version });
  }
  const expense = await ok('POST', `/api/admin/shipments/${synthetic}/expenses`, { category: 'FREIGHT', amount: '900', currency: 'INR', treatment: 'SEPARATE' });
  const preview = await ok('POST', `/api/admin/expenses/${expense.id}/allocation/preview`, { method: 'PIECES' });
  await ok('POST', `/api/admin/expenses/${expense.id}/allocation`, { method: 'PIECES', expense_version: expense.version, expected_run_no: null, expected: Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount])) });
  const form = (fields, name) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.append(k, v); f.append('file', new Blob(['%PDF-1.4 invented']), name); return f; };
  await ok('POST', `/api/admin/expenses/${expense.id}/documents`, form({}, 'receipt.pdf'));
  let draft = await ok('POST', `/api/admin/shipments/${synthetic}/invoices`, {});
  draft = await ok('PUT', `/api/admin/invoices/${draft.invoice.id}`, { lock_version: draft.invoice.lock_version, invoice_number: 'STAG-INV11-0001', issue_date: '2030-01-20', currency: draft.invoice.currency,
    header: { ...draft.invoice.header, payment_terms: 'Invented terms', ship_to: { name: 'Invented Recipient', address_lines: ['1 Example Street'], country: 'Exampleland' } }, lines: draft.lines });
  await ok('POST', `/api/admin/invoices/${draft.invoice.id}/issue`, { lock_version: draft.invoice.lock_version, expected_total: draft.totals.total, expected_currency: draft.invoice.currency, acknowledge_warnings: draft.warnings.map((w) => w.code), expected_condition: draft.set_condition.key });
  const invoicingRows = (await q('SELECT (SELECT count(*) FROM shipment_documents)::int d, (SELECT count(*) FROM shipment_invoice_numbers)::int n, (SELECT count(*) FROM expense_allocation_lines)::int a'))[0];
  check('an invoice was issued with allocation, receipt and number rows', invoicingRows.d >= 2 && invoicingRows.n === 1 && invoicingRows.a === 2, JSON.stringify(invoicingRows));
  await ok('PUT', '/api/admin/invoice-settings', { version: null, data: { seller: { name: 'Invented Supplier' } } });
  const after = runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline, 'unchanged-since': postMigration });
  passes('after invoicing and business details: history unchanged and business tables identical to the post-migration snapshot', after);
  await q("INSERT INTO shipment_invoicing_audit (shipment_id, action, actor) VALUES (0, 'VOIDED', 'rehearsal')");
  refuses('refused: any other audit entry outside the synthetic shipments', runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline, 'unchanged-since': postMigration }), /shipment_invoicing_audit: 1 new row\(s\) are NOT tagged/);
  // (the audit table is append-only, so this entry stays until the rollback below removes the table)

  // ── rollback and re-apply (the rollback is run by hand here; the runner never runs it) ─────────────────────────────
  await db.query(fs.readFileSync(path.join(SERVER, 'dbMigration', 'rollback_arch_inv11_invoicing.sql'), 'utf8'));
  passes('after rollback: schema is exactly the one before, history unchanged', runner('verify', { 'expect-invoicing': 'absent', baseline }));
  const stale = await call('GET', '/api/admin/invoice-settings');
  check('after rollback a running backend must be restarted (it answers 500, not 503)', stale.status === 500, String(stale.status));
  stopBackend(); await startBackend();
  check('after the restart it answers 503 again', (await call('GET', '/api/admin/invoice-settings')).status === 503);
  passes('re-apply after rollback passes', runner('apply', { baseline }));

  // ── the draft-void correction (D3) on a database that already has the invoicing tables ─────────────────────────────
  refuses('refused: apply-draft-void without a backup', runner('apply-draft-void'), /needs --backup-results/);
  refuses('refused: apply-draft-void with a baseline instead of a backup', runner('apply-draft-void', { baseline }), /needs --backup-results/);
  refuses('refused: the final schema is not what staging has before the correction', runner('verify', { 'expect-invoicing': 'present', baseline }), /not the reviewed schema with the migration/);
  passes('the schema before the correction is exactly the earlier release schema', runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline }));
  const backup2 = tool('run_staging_backup.js', [], { ...target, 'self-test-loopback': true });
  passes('a fresh backup with restore proof is taken before the correction', backup2);
  const backupResults2 = latest('ARCH-CICD-01', /_results\.json$/);
  await q("UPDATE shipments SET notes = 'changed after the backup' WHERE id = $1", [oldShipment]);
  refuses('refused: apply-draft-void when data changed since the backup', runner('apply-draft-void', { 'backup-results': backupResults2 }), /changed since the backup in: shipments/);
  await q('UPDATE shipments SET notes = NULL WHERE id = $1', [oldShipment]);
  const holder2 = new Client({ host: '127.0.0.1', port, user: 'postgres', password, database: DB });
  await holder2.connect();
  await holder2.query('BEGIN'); await holder2.query('LOCK TABLE shipment_invoices IN ROW EXCLUSIVE MODE');
  const lockedDv = runner('apply-draft-void', { 'backup-results': backupResults2 });
  await holder2.query('ROLLBACK'); await holder2.end();
  check('forced failure (lock timeout): stopped, schema and data unchanged', lockedDv.status === 3 && /55P03/.test(lockedDv.text) && /schema unchanged, data unchanged/.test(lockedDv.text), lockedDv.text);
  const constraintDef = async () => (await q("SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), '|' ORDER BY conname) d FROM pg_constraint WHERE conname IN ('ck_si_customs_needs_supplier','ck_si_supplier_authorization')"))[0].d;
  const oldDefs = await constraintDef();
  check('before the correction the two constraints do not allow a voided never-issued draft', oldDefs.split('|').length === 2 && !/VOID/.test(oldDefs), oldDefs);
  const appliedDv = runner('apply-draft-void', { 'backup-results': backupResults2 });
  passes('apply-draft-void passes: applied, applied again as a no-op, only two constraints changed, every row unchanged', appliedDv);
  check('apply-draft-void reports its proofs', /only the two provenance constraints changed/.test(appliedDv.text) && /every row of every table is unchanged/.test(appliedDv.text) && /second application is a no-op/.test(appliedDv.text), appliedDv.text);
  check('after the correction the constraints accept a voided never-issued draft', /VOID/.test(await constraintDef()));
  passes('after the correction the schema is exactly the repository schema', runner('verify', { 'expect-invoicing': 'present', baseline }));
  refuses('refused: the earlier schema is no longer what the database has', runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline }), /not the reviewed schema with the migration/);
  // the same rehearsal can be repeated: a second correction run on the corrected database is a no-op only after a new backup
  await db.query(fs.readFileSync(path.join(SERVER, 'dbMigration', 'rollback_arch_inv11_draft_void.sql'), 'utf8'));
  check('the draft-void rollback (run by hand) restores the earlier constraints', (await constraintDef()) === oldDefs);

  // ── invoicing records on a historical shipment must be detected ────────────────────────────────────────────────────
  await sleep(21000);
  const line = (await ok('GET', `/api/admin/shipments/${oldShipment}/costing`)).lines.find((l) => l.shipment_item_id === oldItem);
  await ok('PUT', `/api/admin/shipments/${oldShipment}/costing/lines/${oldItem}`, { ...line, components_per_set: 1, version: line.version });
  refuses('detected: an invoicing record on a historical shipment', runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline }), /shipment_line_details: 1 new row\(s\) are NOT tagged/);
  const removed = runner('verify', { 'expect-invoicing': 'present-before-draft-void', baseline, 'remove-config': true });
  check('--remove-config deletes the configuration file even when the run stops', removed.status === 3 && !fs.existsSync(path.join(SERVER, CONFIG)), removed.text);

  // ── no secret anywhere ─────────────────────────────────────────────────────────────────────────────────────────────
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(log|json|sha256)$/.test(e.name)) files.push(p); } };
  walk(artifacts);
  const everything = outputs.join('\n') + files.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  check(`no password, connection string or port in ${outputs.length} outputs and ${files.length} evidence files`, !everything.includes(password) && !everything.includes(adminPassword) && !/postgres(ql)?:\/\//.test(everything) && !new RegExp(`127\\.0\\.0\\.1:${port}`).test(everything));

  // Keep the runner's own logs and results from the last full sequence as evidence.
  fs.writeFileSync(path.join(artifactDir('Logs'), `inv11_runner_rehearsal_${stamp}_runner_outputs.log`), outputs.join('\n----\n'));
})()
  .catch((e) => { out(`ERROR: ${e.message}`); process.exitCode = 1; })
  .finally(async () => {
    while (cleanup.length) { try { await cleanup.pop()(); } catch (e) { out(`cleanup problem: ${e.message}`); } }
    const failed = results.filter((r) => !r.ok).length;
    const verdict = !failed && process.exitCode !== 1 ? 'PASS' : 'FAIL';
    fs.writeFileSync(path.join(artifactDir('Reports'), `inv11_runner_rehearsal_${stamp}.json`), JSON.stringify({ stamp, verdict, checks: results }, null, 1));
    out(`REHEARSAL ${verdict}: ${results.length - failed}/${results.length} checks. Log: ${LOGFILE}`);
    process.exit(verdict === 'PASS' ? 0 : 1);
  });
