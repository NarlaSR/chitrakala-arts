'use strict';
// Gate 3B A2 (STAGING ONLY): verify target -> recheck baseline -> backup -> prove restore -> apply the reviewed migration -> verify preservation.
//
//   node scripts/gate3b/run_a2_staging.js --expect-host <staging host> --expect-db railway --deny-host <production host> --config-file .env.staging.local
//
// It stops at the FIRST failed safety condition and never attempts a recovery. The only write to staging is the reviewed, additive
// migration (step 4), and only after the backup restore has been proven against a separate disposable LOCAL database.
// No credential is printed or written: staging details come from the Git-ignored config file, local details from server/.env.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const stop = (m) => { console.error('\nSTOP: ' + m); process.exit(3); };
const log = (m) => console.log(m);

const expectHost = get('expect-host'); const expectDb = get('expect-db'); const denyHost = get('deny-host');
const cfgPath = path.resolve(SERVER, get('config-file', '.env.staging.local'));
if (!expectHost || !expectDb || !denyHost) stop('--expect-host, --expect-db and --deny-host are all required.');
if (!cfgPath.startsWith(SERVER + path.sep)) stop('--config-file must be inside the server folder.');
if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) stop('the config file is not Git-ignored.');

const stagingUrl = new URL(dotenv.parse(fs.readFileSync(cfgPath))['DATABASE_URL'] || 'postgresql://none');
const localUrl = new URL(dotenv.parse(fs.readFileSync(path.join(SERVER, '.env')))['DATABASE_URL']);
if (stagingUrl.hostname !== expectHost) stop(`config host "${stagingUrl.hostname}" is not the expected "${expectHost}".`);
if (stagingUrl.hostname === denyHost) stop('config host is the denied production host.');
if (stagingUrl.pathname.slice(1) !== expectDb) stop(`config database "${stagingUrl.pathname.slice(1)}" is not "${expectDb}".`);
if (!['localhost', '127.0.0.1', '::1'].includes(localUrl.hostname)) stop('server/.env is not a local database: refusing (it must stay on local development).');

const PG = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const base = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PGCONNECT_TIMEOUT: '30' };
const stagingEnv = (readOnly) => ({
  ...base, PGHOST: stagingUrl.hostname, PGPORT: stagingUrl.port || '5432', PGUSER: decodeURIComponent(stagingUrl.username), PGPASSWORD: decodeURIComponent(stagingUrl.password),
  PGDATABASE: expectDb, PGSSLMODE: 'require', ...(readOnly ? { PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=30000' } : {}),
});
const localEnv = (db) => ({
  ...base, PGHOST: localUrl.hostname, PGPORT: localUrl.port || '5432', PGUSER: decodeURIComponent(localUrl.username), PGPASSWORD: decodeURIComponent(localUrl.password), PGDATABASE: db, PGSSLMODE: 'disable',
});
const run = (exe, a, env, extra = {}) => spawnSync(path.join(PG, exe), a, { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...extra });
const first = (r) => String(r.stderr || r.stdout || '').split('\n').find((l) => l.trim()) || '(no output)';

const { artifactDir, findLatest } = require('../lib/artifactPaths');   // standard artifact location (see docs/inventory-operations/ARCH-INV-10-artifact-locations.md)
const OUT = artifactDir('Reports'); const OUT_BACKUPS = artifactDir('Backups');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const results = { stamp, steps: [] };
const step = (name, detail) => { results.steps.push({ name, detail }); log(`[OK] ${name}${detail ? ' - ' + detail : ''}`); };
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const SQL = (f) => path.join(__dirname, f);
const MIGRATION = path.join(SERVER, 'dbMigration', 'migrate_arch_inv10_customer_pricing.sql');

// the fingerprint output as rows "area | n | md5" without psql padding, for exact comparison
const fpRows = (text) => text.split('\n').filter((l) => /\|/.test(l) && !/^\s*area\s*\|/.test(l)).map((l) => l.split('|').map((x) => x.trim()).join('|'));
const fingerprint = (env) => { const r = run('psql.exe', ['-X', '-q', '-f', SQL('preservation_fingerprint.sql')], env); if (r.status !== 0) stop('fingerprint failed: ' + first(r)); return r.stdout; };
const preflight = (env) => { const r = run('psql.exe', ['-X', '-q', '-f', SQL('preflight_readonly.sql')], env); if (r.status !== 0) stop('preflight failed: ' + first(r)); return r.stdout; };

(async () => {
  // ── 1. environment and baseline ──────────────────────────────────────────────────────────────────────────────────
  const id = run('psql.exe', ['-X', '-q', '-A', '-t', '-F', '|', '-c', "select current_database(), current_setting('transaction_read_only'), (select count(*) from artworks), (select count(*) from artwork_sizes), version();"], stagingEnv(true));
  if (id.status !== 0) stop('cannot connect to staging: ' + first(id));
  const [db, ro, nArt, nSz, ver] = id.stdout.trim().split('|');
  if (db !== expectDb || ro !== 'on') stop(`identity/read-only check failed (db=${db}, read_only=${ro}).`);
  const probe = run('psql.exe', ['-X', '-q', '-c', 'create temp table _probe(x int);'], stagingEnv(true));
  if (probe.status === 0) stop('write probe was NOT refused.');
  step('1a target verified', `host=${stagingUrl.hostname} port=${stagingUrl.port} db=${db} (read-only session, write probe refused) ${ver.split(' on ')[0]}; artworks=${nArt} sizes=${nSz}`);

  const a0 = fs.readdirSync(OUT).filter((f) => /^staging_fingerprint_before_.*\.txt$/.test(f)).sort()[0];
  if (!a0) stop('the A0 baseline fingerprint file is missing.');
  const a0Rows = fpRows(fs.readFileSync(path.join(OUT, a0), 'utf8'));
  const nowText = fingerprint(stagingEnv(true));
  const nowRows = fpRows(nowText);
  if (JSON.stringify(a0Rows) !== JSON.stringify(nowRows)) { console.error('A0:\n' + a0Rows.join('\n') + '\nNOW:\n' + nowRows.join('\n')); stop('the staging baseline no longer matches the A0 fingerprint.'); }
  const pf = preflight(stagingEnv(true));
  if (/artwork_sizes\.price_usd \(D2-M\)\s*\|\s*t/.test(pf)) stop('the migration already appears applied.');
  if (!/uq_ori_physical_inventory_id[^|]*\|\s*t/.test(pf)) stop('the reservation constraint is missing (hard stop).');
  fs.writeFileSync(path.join(OUT, `staging_fingerprint_a2_baseline_${stamp}.txt`), nowText);
  step('1b baseline matches A0', `${nowRows.length} fingerprint rows identical to ${a0}; migration not yet applied; reservation constraint present`);

  // ── 2. backup ────────────────────────────────────────────────────────────────────────────────────────────────────
  const dump = path.join(OUT_BACKUPS, `staging_pre_a2_${stamp}.dump`);
  const d = run('pg_dump.exe', ['-Fc', '--no-owner', '--no-privileges', '-f', dump], stagingEnv(true));      // no -d and no URL: the PG* variables name the database
  if (d.status !== 0 || !fs.existsSync(dump)) stop('pg_dump failed: ' + first(d));
  const size = fs.statSync(dump).size;
  const lst = run('pg_restore.exe', ['--list', dump], base);
  if (lst.status !== 0 || !/TABLE DATA public artworks /.test(lst.stdout) || !/TABLE DATA public physical_inventory /.test(lst.stdout)) stop('the backup archive is unreadable or incomplete: ' + first(lst));
  const entries = lst.stdout.split('\n').filter((l) => /^\d+;/.test(l)).length;
  step('2 backup created', `${path.basename(dump)} ${size} bytes, ${entries} archive entries, sha256=${sha(dump)}, outside the repository`);
  if (size < 100000) stop('the backup is suspiciously small.');

  // ── 3. prove the restore on a separate disposable LOCAL database ─────────────────────────────────────────────────
  const scratch = 'chitrakala_scratch_restore';
  if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(scratch)) stop('internal: not a scratch name');
  const admin = (sql) => run('psql.exe', ['-X', '-q', '-d', 'postgres', '-c', sql], localEnv('postgres'));
  admin(`DROP DATABASE IF EXISTS ${scratch}`);
  if (admin(`CREATE DATABASE ${scratch}`).status !== 0) stop('could not create the local scratch database.');
  const rest = run('pg_restore.exe', ['--no-owner', '--no-privileges', '-d', scratch, dump], localEnv(scratch));
  if (rest.status > 1) stop('pg_restore failed: ' + first(rest));
  const restoredRows = fpRows(fingerprint(localEnv(scratch)));
  const same = JSON.stringify(restoredRows) === JSON.stringify(nowRows);
  admin(`DROP DATABASE IF EXISTS ${scratch}`);
  if (!same) { console.error('RESTORED:\n' + restoredRows.join('\n') + '\nSTAGING:\n' + nowRows.join('\n')); stop('the restored copy does NOT match staging. Migration NOT started.'); }
  step('3 restore proven', `restored into disposable local database ${scratch} (then dropped); all ${restoredRows.length} fingerprint rows identical to staging`);

  // ── 4. the reviewed migration (the ONLY write to staging) ────────────────────────────────────────────────────────
  const sql = fs.readFileSync(MIGRATION, 'utf8');
  const code = sql.replace(/--.*$/gm, '');
  if (/\b(DROP|DELETE|UPDATE|TRUNCATE|INSERT)\b/i.test(code.replace(/ADD COLUMN IF NOT EXISTS/gi, '').replace(/IF NOT EXISTS/gi, ''))) stop('the migration file contains a destructive/rewriting statement: refusing.');
  const migHash = sha(MIGRATION);
  const m = run('psql.exe', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', MIGRATION], stagingEnv(false));
  if (m.status !== 0) stop('the migration FAILED (it is a single transaction, so it rolled back): ' + first(m) + ' - nothing further was attempted.');
  step('4 migration applied', `migrate_arch_inv10_customer_pricing.sql sha256=${migHash} (single transaction, additive)`);

  // ── 5. preservation verification ─────────────────────────────────────────────────────────────────────────────────
  const afterText = fingerprint(stagingEnv(true)); const afterRows = fpRows(afterText);
  fs.writeFileSync(path.join(OUT, `staging_fingerprint_after_migration_${stamp}.txt`), afterText);
  const diffs = nowRows.filter((r, i) => r !== afterRows[i]);
  const pf2 = preflight(stagingEnv(true)); fs.writeFileSync(path.join(OUT, `staging_preflight_after_migration_${stamp}.txt`), pf2);
  const ind = (re) => new RegExp(re + '[^|]*\\|\\s*t').test(pf2);
  const cols = run('psql.exe', ['-X', '-q', '-A', '-t', '-F', '|', '-c',
    "select table_name || '.' || column_name || ':' || data_type from information_schema.columns where (table_name='artwork_sizes' and column_name='price_usd') or (table_name='order_request_items' and column_name in ('quoted_currency','quoted_unit_price','quoted_line_total','quote_country_code','quote_basis','inquiry_type')) or (table_name='order_requests' and column_name in ('quote_country_code','quote_currency','quote_total')) order by 1"], stagingEnv(true));
  const colList = cols.stdout.trim().split('\n').filter(Boolean);
  const legacy = run('psql.exe', ['-X', '-q', '-A', '-t', '-F', '|', '-c', 'select count(*) filter (where price_usd is null), count(*), (select count(*) from artworks where price_usd is not null) from artwork_sizes'], stagingEnv(true)).stdout.trim();
  const counts = run('psql.exe', ['-X', '-q', '-A', '-t', '-F', '|', '-c', 'select (select count(*) from artworks),(select count(*) from artwork_sizes),(select count(*) from shipments),(select count(*) from physical_inventory),(select count(*) from inventory_movements),(select count(*) from order_requests),(select count(*) from order_request_items)'], stagingEnv(true)).stdout.trim();
  const ok = { fingerprintsIdentical: diffs.length === 0 && afterRows.length === nowRows.length, indicators: ind('D2-M') && ind('D1-Q\\)\\s*\\|\\s*t|quoted_unit_price') , columns: colList.length === 10, legacy68: legacy.startsWith('68|68|') };
  results.after = { diffs, colList, legacy, counts, ok };
  fs.writeFileSync(path.join(OUT, `staging_a2_results_${stamp}.json`), JSON.stringify(results, null, 1));
  log('\nAfter-migration checks:');
  log(`  fingerprints identical (${afterRows.length} rows): ${ok.fingerprintsIdentical}${diffs.length ? '  DIFFERENCES: ' + diffs.join(' || ') : ''}`);
  log(`  new columns present (${colList.length}/10): ${colList.join(', ')}`);
  log(`  legacy sizes (persisted USD NULL | all sizes | artworks with a USD price): ${legacy}`);
  log(`  counts artworks|sizes|shipments|units|movements|orders|order_items: ${counts}`);
  if (!ok.fingerprintsIdentical || !ok.columns || !ok.legacy68) stop('PRESERVATION CHECK FAILED - investigate; no recovery attempted. Backup: ' + dump);
  step('5 preservation verified', 'all fingerprints identical, 10 new columns present, 68/68 sizes still legacy');
  log('\nA2 PASS. Nothing else was changed.');
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
