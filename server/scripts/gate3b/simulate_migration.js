'use strict';
// Proves, on a LOCAL scratch database, that the planned migration(s) turn the REAL production schema into the validated target schema:
//   production schema-only dump (DDL, no data; from run_production_audit.js --schema-dump)  ->  scratch DB  ->  apply migration(s) in order  ->  snapshot  ->  compare with the staging snapshot.
//   node scripts/gate3b/simulate_migration.js --schema-dump prod_schema_only.sql --staging-snapshot schema_staging.json [--migrations migrate_arch_inv10_customer_pricing.sql[,more.sql]]
// Local only: nothing touches production or staging (it creates and drops chitrakala_scratch_migsim on the local server named in server/.env).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SERVER = path.join(__dirname, '..', '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('STOP: ' + m); process.exit(3); };
const dump = get('schema-dump'); const stagingSnap = get('staging-snapshot');
if (!dump || !stagingSnap) stop('--schema-dump and --staging-snapshot are required.');
const migrations = (get('migrations') || 'migrate_arch_inv10_customer_pricing.sql').split(',');
const lu = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env'))).DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(lu.hostname)) stop('server/.env is not local.');
const DB = 'chitrakala_scratch_migsim';
const PG = 'C:/Program Files/PostgreSQL/18/bin/';
const env = (db) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, PGHOST: lu.hostname, PGPORT: lu.port, PGUSER: decodeURIComponent(lu.username), PGPASSWORD: decodeURIComponent(lu.password), PGDATABASE: db, PGSSLMODE: 'disable' });
const psql = (db, a, extra = {}) => spawnSync(PG + 'psql.exe', ['-X', '-q', ...a], { env: env(db), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...extra });
psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${DB}`]);
if (psql('postgres', ['-c', `CREATE DATABASE ${DB}`]).status !== 0) stop('cannot create the scratch database.');
const load = psql(DB, ['-v', 'ON_ERROR_STOP=0', '-f', dump]);
const errs = String(load.stderr).split('\n').filter((l) => /ERROR/.test(l));
console.log(`Loaded the production schema-only dump into ${DB}${errs.length ? ` (${errs.length} load messages, e.g. ${errs[0].slice(0, 100)})` : ''}`);
for (const m of migrations) {
  const r = psql(DB, ['-v', 'ON_ERROR_STOP=1', '-f', path.join(SERVER, 'dbMigration', m)]);
  if (r.status !== 0) { psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${DB}`]); stop(`migration ${m} FAILED on the production schema: ${String(r.stderr).split('\n')[0]}`); }
  console.log(`Applied ${m}`);
}
const snap = psql(DB, ['-A', '-t', '-f', path.join(__dirname, 'schema_snapshot_readonly.sql')]);
const { artifactDir } = require('../lib/artifactPaths');   // standard artifact location
const out = artifactDir('Working');
const simFile = path.join(out, `schema_simulated_after_migration_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
fs.writeFileSync(simFile, snap.stdout.trim());
psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${DB}`]);
// compare simulated (as "production") with the validated staging snapshot (both as the other two columns): they must be IDENTICAL everywhere
const diff = spawnSync(process.execPath, [path.join(__dirname, 'schema_diff.js'), '--production', simFile, '--staging', stagingSnap, '--local', stagingSnap], { encoding: 'utf8' });
const sumLine = diff.stdout.split('\n').find((l) => l.startsWith('identical=')) || ''; const kv = Object.fromEntries(sumLine.split(' ').filter(Boolean).map((x) => x.split('=')));
console.log(`Simulated production-after-migration vs validated staging: identical=${kv.identical} differences=${Number(kv.expected || 0) + Number(kv.drift || 0) + Number(kv.localOnly || 0)}`);
if (!sumLine || Number(kv.expected) || Number(kv.drift) || Number(kv.localOnly)) { fs.writeFileSync(simFile.replace('.json', '_diff.md'), diff.stdout); stop('the migrated production schema does NOT equal the validated staging schema; see ' + simFile.replace('.json', '_diff.md')); }
console.log('PASS: the planned migration(s) produce exactly the validated target schema from the production schema. Scratch database dropped.');
