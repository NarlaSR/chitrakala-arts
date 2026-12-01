'use strict';
// Production BACKUP and LOCAL RESTORE PROOF (read-only on production). Dedicated guarded runner.
//
//   node scripts/gate3b/run_production_backup.js --production-host <host> --production-port <port> --production-db <db> --staging-host <host> --verified-in-railway --config-file .env.production.local
//
// Production is only READ: the session is read-only (server-enforced), the baseline queries and the dump run inside ONE consistent snapshot
// (REPEATABLE READ; pg_export_snapshot + pg_dump --snapshot), so the baseline taken before the backup and the backup describe exactly the same instant.
// Then the archive is validated (pg_restore --list), checksummed, restored into a NEW DISPOSABLE LOCAL scratch database, and the restored database is compared with
// the baseline (schema, row counts, sequences, preservation fingerprints, image bytes, content). Only that scratch database is dropped. The backup is kept.
// No credential is printed or written; nothing in the existing gate3b folder is modified or deleted.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const log = (m) => console.log(m);

const host = get('production-host'); const port = get('production-port'); const dbName = get('production-db'); const stagingHost = get('staging-host');
if (!host || !port || !dbName || !stagingHost) stop('--production-host, --production-port, --production-db and --staging-host are required.');
if (!args.includes('--verified-in-railway')) stop('--verified-in-railway is required (owner attestation that the endpoint belongs to the Railway PRODUCTION environment).');
const cfgPath = path.resolve(SERVER, get('config-file', '.env.production.local'));
if (!cfgPath.startsWith(SERVER + path.sep)) stop('the config file must be inside the server folder.');
if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) stop('the config file is not Git-ignored.');
let url; try { url = new URL(dotenv.parse(fs.readFileSync(cfgPath)).DATABASE_URL); } catch { stop('cannot read the config file.'); }
if (url.hostname !== host || (url.port || '5432') !== port || url.pathname.slice(1) !== dbName) stop('the config does not match the stated production host, port and database.');
if (url.hostname === stagingHost) stop('the config points at the STAGING host.');
if (['localhost', '127.0.0.1', '::1'].includes(url.hostname)) stop('a local database is not production.');
const localUrl = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(localUrl.hostname)) stop('server/.env is not a local database (it must stay on local development).');

const PG = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const { artifactDir } = require('../lib/artifactPaths');   // standard artifact location
const OUT = artifactDir('Backups'); const OUT_WORK = artifactDir('Working');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const prodClient = () => new Client({ connectionString: url.toString(), options: '-c default_transaction_read_only=on -c statement_timeout=0', ssl: { rejectUnauthorized: false } });
const SCRATCH = 'chitrakala_scratch_prodrestore';
const localEnv = (db) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PGHOST: localUrl.hostname, PGPORT: localUrl.port || '5432',
  PGUSER: decodeURIComponent(localUrl.username), PGPASSWORD: decodeURIComponent(localUrl.password), PGDATABASE: db, PGSSLMODE: 'disable' });
const run = (exe, a, env, extra = {}) => spawnSync(path.join(PG, exe), a, { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...extra });
const first = (r) => String(r.stderr || r.stdout || '').split('\n').find((l) => l.trim()) || '(no output)';
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

// the whole baseline, as read-only SELECTs
const body = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').split('\n').filter((l) => !/^\s*--/.test(l) && !/^\s*\\echo/.test(l) && !/^\s*(BEGIN READ ONLY|ROLLBACK);\s*$/i.test(l)).join('\n').trim().replace(/;\s*$/, '');
const EXTRA = {
  categories: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from categories x",
  settings: "select count(*)::int n, md5(coalesce(string_agg((to_jsonb(x) - 'logo_data')::text || coalesce(md5(to_jsonb(x)->>'logo_data'), ''), E'\\n' order by (to_jsonb(x) - 'logo_data')::text), '')) h from settings x",
  app_settings: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from app_settings x",
  users: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from users x",
  image_storage_references: "select count(*) filter (where image_data is not null) stored_in_database, count(*) filter (where image like '/api/images/%') api_path, count(*) filter (where image like 'http%') absolute_url, count(*) filter (where image like '%/uploads/%') filesystem_uploads_path, count(*) filter (where image is null or image = '') empty from artworks",
  sequences: "select sequencename, last_value from pg_sequences where schemaname = 'public' order by 1",
  identity_corroboration: "select (select story_image from about where id = 1) like '%chitrakalaarts-production%' as about_image_is_production_host, (select count(*) from shipments where reference_number like 'STAG-%')::int as staging_test_shipments, (select count(*) from order_requests)::int as order_requests, (select count(*) from artworks)::int as artworks",
};
async function baseline(c) {
  const out = {};
  out.server_version = (await c.query('show server_version')).rows[0].server_version;
  out.counts = {};
  for (const t of (await c.query("select tablename from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.tablename)) out.counts[t] = Number((await c.query(`select count(*) n from "${t}"`)).rows[0].n);
  out.fingerprint = (await c.query(body('preservation_fingerprint.sql'))).rows.map((r) => `${r.area}|${r.n}|${r.fingerprint || ''}`);
  for (const [k, sql] of Object.entries(EXTRA)) out[k] = JSON.stringify((await c.query(sql)).rows);
  out.schema = JSON.parse((await c.query(body('schema_snapshot_readonly.sql'))).rows[0].schema_snapshot);
  return out;
}

(async () => {
  // ── identity and read-only proof ────────────────────────────────────────────────────────────────────────────────────
  const c = prodClient(); await c.connect();
  const id = (await c.query("select current_database() d, current_setting('transaction_read_only') ro, current_setting('server_version') v")).rows[0];
  if (id.d !== dbName) stop(`connected to "${id.d}", expected "${dbName}".`);
  if (id.ro !== 'on') stop('the session is not read-only.');
  let refused = false; try { await c.query('create temp table _probe(x int)'); } catch (e) { refused = /read-only transaction/i.test(e.message); }
  if (!refused) stop('the write probe was NOT refused.');
  if (!/^17\./.test(id.v)) stop(`production reports PostgreSQL ${id.v}, expected 17.x: stop and re-check the target.`);
  const clientVer = (run('pg_dump.exe', ['--version'], process.env).stdout || '').trim();
  const cmaj = Number(/(\d+)\./.exec(clientVer)[1]);
  if (cmaj < 17) stop(`pg_dump client ${clientVer} is older than the server.`);
  log(`[OK] target: host=${host} port=${port} database=${id.d}; server PostgreSQL ${id.v}; client ${clientVer}; session read-only, write probe refused by the server.`);

  // ── ONE consistent snapshot: baseline queries + the dump ───────────────────────────────────────────────────────────
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const snap = (await c.query('select pg_export_snapshot() s')).rows[0].s;
  const corro = JSON.parse((await c.query(EXTRA.identity_corroboration)).rows.length ? JSON.stringify((await c.query(EXTRA.identity_corroboration)).rows[0]) : '{}');
  if (!corro.about_image_is_production_host || corro.staging_test_shipments !== 0) stop(`content corroboration failed: ${JSON.stringify(corro)} (this database does not look like production).`);
  log(`[OK] independent corroboration from the database content: About image points at the production backend host, no staging test shipment, ${corro.order_requests} real order requests, ${corro.artworks} artworks (owner attestation of the Railway production environment recorded).`);
  const base = await baseline(c);
  fs.writeFileSync(path.join(OUT, `production_backup_${stamp}_baseline.json`), JSON.stringify(base));
  log(`[OK] baseline captured inside snapshot ${snap}: ${Object.keys(base.counts).length} tables, ${base.fingerprint.length} fingerprint areas, artworks=${base.counts.artworks} sizes=${base.counts.artwork_sizes} shipments=${base.counts.shipments} units=${base.counts.physical_inventory} movements=${base.counts.inventory_movements} orders=${base.counts.order_requests}`);

  const dump = path.join(OUT, `production_backup_${stamp}_pg${id.v.split(' ')[0]}.dump`);
  const penv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PGHOST: url.hostname, PGPORT: port, PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: dbName, PGSSLMODE: 'require', PGOPTIONS: '-c default_transaction_read_only=on', PGCONNECT_TIMEOUT: '30' };
  const t0 = Date.now();
  const d = run('pg_dump.exe', ['-Fc', '--no-owner', '--no-privileges', `--snapshot=${snap}`, '-f', dump], penv);
  await c.query('ROLLBACK'); await c.end();
  if (d.status !== 0 || !fs.existsSync(dump)) stop('pg_dump failed: ' + first(d));
  const warnings = String(d.stderr || '').split('\n').filter((l) => l.trim());
  const size = fs.statSync(dump).size; const sum = sha256(dump);
  fs.writeFileSync(dump + '.sha256', `${sum}  ${path.basename(dump)}\n`);
  spawnSync('icacls', [dump, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(R,W,D)`], { stdio: 'ignore' });   // the dump holds real customer data: this user only
  const lst = run('pg_restore.exe', ['--list', dump], process.env);
  const entries = lst.stdout.split('\n').filter((l) => /^\d+;/.test(l)).length;
  const dataEntries = lst.stdout.split('\n').filter((l) => /TABLE DATA public /.test(l)).length;
  if (lst.status !== 0 || dataEntries < Object.keys(base.counts).length) stop(`the archive is unreadable or incomplete (data entries ${dataEntries} < tables ${Object.keys(base.counts).length}).`);
  log(`[OK] backup: ${path.basename(dump)} ${size} bytes, ${(Date.now() - t0) / 1000}s, ${entries} archive entries (${dataEntries} table-data entries for ${Object.keys(base.counts).length} tables), sha256=${sum}; pg_dump warnings: ${warnings.length}`);

  // ── restore proof in a NEW disposable LOCAL database ────────────────────────────────────────────────────────────────
  if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(SCRATCH)) stop('internal: scratch name');
  const admin = (sql) => run('psql.exe', ['-X', '-q', '-d', 'postgres', '-c', sql], localEnv('postgres'));
  admin(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  if (admin(`CREATE DATABASE ${SCRATCH}`).status !== 0) stop('cannot create the local scratch database.');
  const rest = run('pg_restore.exe', ['--no-owner', '--no-privileges', '--exit-on-error', '-d', SCRATCH, dump], localEnv(SCRATCH));
  if (rest.status !== 0) { stop('pg_restore reported an error (kept the scratch database for inspection): ' + first(rest)); }
  const rc = new Client({ host: localUrl.hostname, port: Number(localUrl.port || 5432), user: decodeURIComponent(localUrl.username), password: decodeURIComponent(localUrl.password), database: SCRATCH });
  await rc.connect(); await rc.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); const rb = await baseline(rc); await rc.query('ROLLBACK'); await rc.end();

  const diffs = [];
  if (JSON.stringify(rb.counts) !== JSON.stringify(base.counts)) diffs.push('row counts differ: ' + JSON.stringify(Object.keys(base.counts).filter((t) => rb.counts[t] !== base.counts[t]).map((t) => [t, base.counts[t], rb.counts[t]])));
  if (JSON.stringify(rb.fingerprint) !== JSON.stringify(base.fingerprint)) diffs.push('preservation fingerprints differ');
  for (const k of ['categories', 'settings', 'app_settings', 'users', 'image_storage_references', 'sequences']) if (rb[k] !== base[k]) diffs.push(`${k} differs`);
  const bs = path.join(OUT_WORK, `production_backup_${stamp}_restored_schema.json`); fs.writeFileSync(bs, JSON.stringify(rb.schema)); const ps = path.join(OUT_WORK, `production_backup_${stamp}_production_schema.json`); fs.writeFileSync(ps, JSON.stringify(base.schema));
  const sd = spawnSync(process.execPath, [path.join(__dirname, 'schema_diff.js'), '--production', ps, '--staging', bs, '--local', bs], { encoding: 'utf8' });
  const sumLine = (sd.stdout || '').split('\n').find((l) => l.startsWith('identical=')) || '';
  const kv = Object.fromEntries(sumLine.split(' ').filter(Boolean).map((x) => x.split('=')));
  if (!sumLine || Number(kv.expected) || Number(kv.drift) || Number(kv.localOnly)) diffs.push(`schema differs (${sumLine})`);
  fs.rmSync(bs, { force: true }); fs.rmSync(ps, { force: true });
  const results = { stamp, backup: path.basename(dump), sha256: sum, bytes: size, archiveEntries: entries, tableDataEntries: dataEntries, pgDumpWarnings: warnings, serverVersion: id.v, clientVersion: clientVer,
    counts: base.counts, fingerprint: base.fingerprint, imageStorage: JSON.parse(base.image_storage_references), schemaObjectsCompared: sumLine, restoreDifferences: diffs, verdict: diffs.length ? 'FAIL' : 'PASS' };
  fs.writeFileSync(path.join(OUT, `production_backup_${stamp}_results.json`), JSON.stringify(results, null, 1));
  if (diffs.length) stop('RESTORE VERIFICATION FAILED: ' + diffs.join(' | ') + ' (scratch database kept for inspection).');
  admin(`DROP DATABASE IF EXISTS ${SCRATCH}`);
  log(`[OK] restore proven in local scratch database ${SCRATCH} (now dropped): all ${Object.keys(base.counts).length} table counts equal, ${base.fingerprint.length}/${base.fingerprint.length} fingerprints identical, sequences, categories, settings, users and image storage identical, schema ${sumLine}`);
  log(`Image storage references: ${base.image_storage_references}`);
  log('\nBACKUP PASS. Production was only read.');
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
