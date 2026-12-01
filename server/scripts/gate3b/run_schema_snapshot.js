'use strict';
// READ-ONLY catalog snapshot of the LOCAL development or STAGING database (production uses run_production_audit.js, which includes the same snapshot).
//   node scripts/gate3b/run_schema_snapshot.js --target local
//   node scripts/gate3b/run_schema_snapshot.js --target staging --expect-host <staging host> --expect-db railway --deny-host <production host> --config-file .env.staging.local
// Same safeguards as the other runners: host/database allow-list, server-enforced read-only session, write probe must be refused, fixed SELECT-only file.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SERVER = path.join(__dirname, '..', '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const target = get('target');
let url;
if (target === 'local') {
  url = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
  if (!['localhost', '127.0.0.1'].includes(url.hostname)) stop('server/.env is not a local database.');
  if (get('local-db')) { if (!/^chitrakala_(dev|scratch_[a-z0-9_]+)$/.test(get('local-db'))) stop('--local-db must be chitrakala_dev or a scratch database.'); url.pathname = '/' + get('local-db'); }
} else if (target === 'staging') {
  const host = get('expect-host'); const db = get('expect-db'); const deny = get('deny-host');
  if (!host || !db || !deny) stop('--expect-host, --expect-db and --deny-host are required for staging.');
  const cfg = path.resolve(SERVER, get('config-file', '.env.staging.local'));
  if (!cfg.startsWith(SERVER + path.sep) || spawnSync('git', ['check-ignore', '-q', cfg], { cwd: SERVER }).status !== 0) stop('the config file must be inside server/ and Git-ignored.');
  url = new URL(dotenv.parse(fs.readFileSync(cfg)).DATABASE_URL || 'postgresql://none');
  if (url.hostname !== host || url.pathname.slice(1) !== db) stop('the config does not match the stated staging host/database.');
  if (url.hostname === deny) stop('the config points at the denied production host.');
} else stop('--target must be local or staging.');
const dbName = url.pathname.slice(1);
const PSQL = 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const local = ['localhost', '127.0.0.1'].includes(url.hostname);
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: dbName, PGSSLMODE: local ? 'disable' : 'require', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=60000' };
const psql = (a) => spawnSync(PSQL, ['-X', '-q', ...a], { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const id = psql(['-A', '-t', '-c', "select current_database() || '|' || current_setting('transaction_read_only')"]);
if (id.status !== 0) stop('cannot connect: ' + String(id.stderr).split('\n')[0]);
if (id.stdout.trim() !== `${dbName}|on`) stop('identity or read-only check failed.');
const probe = psql(['-c', 'create temp table _probe(x int);']);
if (probe.status === 0) stop('the write probe was NOT refused.');
const r = psql(['-A', '-t', '-f', path.join(__dirname, 'schema_snapshot_readonly.sql')]);
if (r.status !== 0) stop('snapshot failed: ' + String(r.stderr).split('\n')[0]);
const { artifactDir } = require('../lib/artifactPaths');   // standard artifact location
const OUT = artifactDir('Working', get('out-dir'));
const f = path.join(OUT, `schema_${target}_${dbName}_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
fs.writeFileSync(f, r.stdout.trim());
console.log(`Target verified (${target}: host=${url.hostname} db=${dbName}, read-only, write probe refused). Wrote ${f}. Nothing was changed.`);
