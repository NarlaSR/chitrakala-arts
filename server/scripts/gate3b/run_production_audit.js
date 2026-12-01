'use strict';
// Gate A5 - guarded READ-ONLY PRODUCTION audit runner. It is a separate tool (not the staging runner with a protection removed).
//
//   node scripts/gate3b/run_production_audit.js --production-host <host> --production-db <database> --staging-host <staging host> `
//        --verified-in-railway --config-file .env.production.local [--out-dir <folder>]
//
// It runs ONLY the fixed SELECT-only files listed below, and refuses to continue unless ALL of these hold:
//   * --verified-in-railway is given (you attest the host/database were read from the Railway PRODUCTION environment) and the Git-ignored
//     config file names exactly --production-host and --production-db;
//   * the host is not the staging host, and is not local (a local database is only allowed in --rehearsal-local mode, which cannot reach production);
//   * the SERVER reports the session read-only, and a write probe is refused by the server;
//   * every SQL file starts with BEGIN READ ONLY, ends with ROLLBACK and contains no write/DDL keyword (static scan).
// It never starts the application, never reads or writes server/.env, and prints no credential, URL or customer data.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const has = (n) => args.includes(`--${n}`);
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };

const rehearsal = get('rehearsal-local');            // a LOCAL database, read-only, to test the runner without any remote access
const { artifactDir } = require('../lib/artifactPaths');   // standard artifact location
const outOverride = get('out-dir');                         // --out-dir puts everything in one folder (old behaviour)
const dirFor = (kind) => artifactDir(kind, outOverride);
let host; let dbName; let cfgPath = null; let url;
if (rehearsal) {
  const lu = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(lu.hostname)) stop('rehearsal needs a local server/.env.');
  lu.pathname = '/' + rehearsal; url = lu; host = lu.hostname; dbName = rehearsal;
} else {
  host = get('production-host'); dbName = get('production-db'); const stagingHost = get('staging-host');
  if (!host || !dbName || !stagingHost) stop('--production-host, --production-db and --staging-host are required.');
  if (!has('verified-in-railway')) stop('--verified-in-railway is required: confirm the host and database in the Railway PRODUCTION environment first.');
  cfgPath = path.resolve(SERVER, get('config-file', '.env.production.local'));
  if (!cfgPath.startsWith(SERVER + path.sep)) stop('the config file must be inside the server folder.');
  if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) stop('the config file is not Git-ignored.');
  let raw; try { raw = dotenv.parse(fs.readFileSync(cfgPath)).DATABASE_URL; } catch { stop('cannot read the config file.'); }
  if (!raw) stop('the config file has no DATABASE_URL.');
  url = new URL(raw);
  if (url.hostname !== host) stop(`config host "${url.hostname}" is not the stated production host "${host}".`);
  if (url.pathname.slice(1) !== dbName) stop(`config database "${url.pathname.slice(1)}" is not the stated "${dbName}".`);
  if (url.hostname === stagingHost) stop('the config points at the STAGING host.');
  if (['localhost', '127.0.0.1', '::1'].includes(url.hostname)) stop('a local database is not production.');
}

// ── fixed, statically checked SQL ─────────────────────────────────────────────────────────────────────────────────────
const FILES = [
  { file: 'production_audit_readonly.sql', name: 'audit', csv: false },
  { file: 'availability_impact_report.sql', name: 'availability_impact', csv: true },
  { file: 'reconciliation_template.sql', name: 'reconciliation_template', csv: true },
  { file: 'preflight_readonly.sql', name: 'preflight', csv: false },
  { file: 'preservation_fingerprint.sql', name: 'fingerprint', csv: false },
  { file: 'public_unavailability_check.sql', name: 'public_unavailability', csv: false },
  { file: 'content_placeholder_check.sql', name: 'content_flags', csv: false },
  { file: 'schema_snapshot_readonly.sql', name: 'schema', csv: false, raw: true },      // one JSON document, catalog metadata only
];
const FORBIDDEN = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|REFRESH|CALL|LOCK|COMMENT|SECURITY|DO)\b/i;
for (const f of FILES) {
  const text = fs.readFileSync(path.join(__dirname, f.file), 'utf8');
  const code = text.split('\n').filter((l) => !/^\s*--/.test(l) && !/^\s*\\echo/.test(l)).join('\n').replace(/--.*$/gm, '').replace(/'(?:[^']|'')*'/g, "''");
  if (!/^\s*BEGIN READ ONLY;/i.test(code) || !/ROLLBACK;\s*$/i.test(code)) stop(`${f.file} is not wrapped in BEGIN READ ONLY ... ROLLBACK.`);
  const bad = FORBIDDEN.exec(code); if (bad) stop(`${f.file} contains a forbidden keyword (${bad[1]}).`);
}

const PSQL = process.env.PG_BIN ? path.join(process.env.PG_BIN, 'psql.exe') : 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
  PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: dbName,
  PGSSLMODE: local ? 'disable' : 'require', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=60000', PGCONNECT_TIMEOUT: '20' };
const psql = (extra) => spawnSync(PSQL, ['-X', '-q', ...extra], { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const id = psql(['-A', '-t', '-F', '|', '-c', "select current_database(), current_setting('transaction_read_only'), (select count(*) from artworks), version();"]);
if (id.status !== 0) stop('cannot connect: ' + String(id.stderr).split('\n')[0]);
const [db, ro, nArt, ver] = id.stdout.trim().split('|');
if (db !== dbName) stop(`connected to "${db}", expected "${dbName}".`);
if (ro !== 'on') stop('the session is not read-only.');
const probe = psql(['-c', 'create temp table _probe(x int);']);
if (probe.status === 0 || !/read-only transaction/i.test(probe.stderr || '')) stop('the write probe was NOT refused.');
console.log(`Target verified: host=${url.hostname} port=${url.port || '5432'} database=${db} artworks=${nArt} read_only=on, write probe refused by the server. ${ver.split(' on ')[0]}${rehearsal ? '  (REHEARSAL on a local database)' : ''}`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const prefix = rehearsal ? 'rehearsal' : 'production';
for (const f of FILES) {
  const r = psql([...(f.csv ? ['--csv'] : f.raw ? ['-A', '-t'] : []), '-f', path.join(__dirname, f.file)]);
  if (r.status !== 0) stop(`${f.file} failed: ${String(r.stderr).split('\n')[0]}`);
  const out = path.join(dirFor(f.csv ? 'Worksheets' : f.raw ? 'Working' : 'Reports'), `${prefix}_${f.name}_${stamp}.${f.csv ? 'csv' : f.raw ? 'json' : 'txt'}`);
  fs.writeFileSync(out, f.raw ? r.stdout.trim() : r.stdout);
  console.log(`Wrote ${out} (${r.stdout.split('\n').length - 1} lines)`);
}
// schema-only dump (DDL, no data): pg_dump reads inside a read-only snapshot; used to simulate the migration on a scratch copy of the REAL production schema
if (has('schema-dump')) {
  const dump = path.join(dirFor('Working'), `${prefix}_schema_only_${stamp}.sql`);
  const d = spawnSync(PSQL.replace('psql.exe', 'pg_dump.exe'), ['-s', '--no-owner', '--no-privileges', '-f', dump], { env, encoding: 'utf8' });
  if (d.status !== 0) stop('pg_dump --schema-only failed: ' + String(d.stderr).split('\n')[0]);
  console.log(`Wrote ${dump} (schema only, no data).`);
}
console.log('Done. Nothing was changed.');
