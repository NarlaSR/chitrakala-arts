'use strict';
// Gate 3B A0 - runs the READ-ONLY preflight and preservation fingerprint against the database named in server/.env (the established
// staging workflow: the owner points DATABASE_URL at staging, then restores it).
//
//   node scripts/gate3b/run_preflight.js --expect-host <host> [--expect-db <name>] [--deny-host <production host>] [--label staging] [--out-dir <folder>]
//
// Safeguards (all enforced before any query that reads business data):
//   * the host must equal --expect-host and must NOT equal --deny-host (so a production URL can never be used by mistake);
//   * the session is forced read-only by the SERVER (default_transaction_read_only=on), the first statement proves it, and a write probe must FAIL;
//   * only the two SELECT-only SQL files in this folder are executed; no credential is printed or written (the password goes through PGPASSWORD).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
// --config-file lets the connection live in an isolated, Git-ignored file (server/.env.staging.local) so server/.env is never changed.
// Only DATABASE_URL is read from it; it must be inside the server folder and must be Git-ignored.
const envFile = get('config-file') ? path.resolve(SERVER, get('config-file')) : path.join(SERVER, '.env');
if (get('config-file')) {
  if (!envFile.startsWith(SERVER + path.sep)) { console.error('STOP: --config-file must be inside the server folder.'); process.exit(3); }
  const ign = spawnSync('git', ['check-ignore', '-q', envFile], { cwd: SERVER });
  if (ign.status !== 0) { console.error('STOP: that file is not Git-ignored; refusing to use it.'); process.exit(3); }
}
require(path.join(SERVER, 'node_modules', 'dotenv')).config({ path: envFile, quiet: true, override: true });
const expectHost = get('expect-host'); const expectDb = get('expect-db'); const denyHost = get('deny-host'); const label = get('label', 'target');
const { artifactDir } = require('../lib/artifactPaths');   // standard artifact location
const outDir = get('out-dir') || artifactDir('Reports');
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };

if (!expectHost) stop('--expect-host is required (the host you intend to inspect).');
if (!process.env.DATABASE_URL) stop(`${path.basename(envFile)} has no DATABASE_URL.`);
const u = new URL(process.env.DATABASE_URL);
if (u.hostname !== expectHost) stop(`DATABASE_URL points at host "${u.hostname}", not the expected "${expectHost}".`);
if (denyHost && u.hostname === denyHost) stop(`DATABASE_URL points at the denied host "${denyHost}".`);
if (expectDb && u.pathname.slice(1) !== expectDb) stop(`DATABASE_URL names database "${u.pathname.slice(1)}", not "${expectDb}".`);

const PSQL = process.env.PG_BIN ? path.join(process.env.PG_BIN, 'psql.exe') : 'C:/Program Files/PostgreSQL/18/bin/psql.exe';
const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP,
  PGHOST: u.hostname, PGPORT: u.port || '5432', PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGDATABASE: u.pathname.slice(1),
  PGSSLMODE: local ? 'disable' : 'require', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=30000', PGCONNECT_TIMEOUT: '20',
};
const psql = (extra) => spawnSync(PSQL, ['-X', '-q', ...extra], { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// 1. identity and read-only proof (no business table is touched)
const id = psql(['-A', '-t', '-F', '|', '-c', "select current_database(), coalesce(inet_server_addr()::text,'local'), current_setting('transaction_read_only'), version();"]);
if (id.status !== 0) stop('could not connect: ' + (id.stderr || '').split('\n')[0]);
const [db, addr, ro, version] = id.stdout.trim().split('|');
if (ro !== 'on') stop('the session is not read-only.');
if (expectDb && db !== expectDb) stop(`connected to database "${db}", expected "${expectDb}".`);
const probe = psql(['-c', 'create temp table _probe(x int);']);
if (probe.status === 0 || !/read-only transaction/i.test(probe.stderr || '')) stop('the write probe was NOT refused: the session is not safe.');
console.log(`Target verified: host=${u.hostname} port=${u.port || '5432'} database=${db} server_address=${addr} read_only=${ro}`);
console.log(`Write probe refused by the server: yes. ${version.split(' on ')[0]}`);

// 2. the two read-only packs
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
for (const [name, file] of [['preflight', 'preflight_readonly.sql'], ['fingerprint', 'preservation_fingerprint.sql']]) {
  const r = psql(['-f', path.join(__dirname, file)]);
  if (r.status !== 0) stop(`${file} failed: ${(r.stderr || '').split('\n')[0]}`);
  const out = path.join(outDir, `${label}_${name}_before_${stamp}.txt`);
  fs.writeFileSync(out, r.stdout);
  console.log(`Wrote ${out} (${r.stdout.split('\n').length} lines)`);
}
console.log('Done. Nothing was changed.');
