'use strict';
// ARCH-CICD-01 Phase 3, step S2: STAGING database backup and LOCAL restore proof. Read-only on staging.
//
//   node scripts/staging/run_staging_backup.js --staging-host <host> --staging-port <port> --staging-db <db> --staging-major 18
//        --production-host <host> --production-port <port> --production-major 17 --verified-in-railway-staging
//        [--config-file .env.staging.local] [--remove-config]
//
// Separate from scripts/gate3b/run_production_backup.js, which stays as it is and keeps refusing staging.
//
// What it does, stopping at the first failed condition (nothing is retried or repaired):
//   1. checks the stated expectations, the process environment and the Git-ignored configuration file (only DATABASE_URL,
//      the stated staging endpoint and database, never the stated production endpoint, no redirecting parameters);
//      --remove-config overwrites and deletes that file as soon as it has been read;
//   2. reads the public staging API's artwork list (GET only; the API host comes from .github/ci/staging/promotion-policy.json);
//   3. connects with a read-only session (server-enforced) and proves it: a write probe must be refused; the database
//      name and the PostgreSQL major version must be the stated staging ones and not the production major;
//   4. inside ONE consistent snapshot (REPEATABLE READ READ ONLY + pg_export_snapshot): confirms staging-only synthetic
//      records exist and every artwork the staging API serves is in this database, records the baseline (row counts,
//      full-table fingerprints, sequences, schema), then dumps exactly that snapshot (pg_dump --snapshot -Fc);
//   5. verifies the archive (pg_restore --list, SHA-256 written and re-read) and restricts it to the current user;
//   6. creates a NEW throwaway PostgreSQL cluster on loopback (random port, random password, removed afterwards),
//      restores into chitrakala_scratch_stagingrestore and compares everything with the baseline;
//   7. re-reads staging (read-only) and confirms the counts and fingerprints are unchanged.
// Evidence goes to <artifact root>\ARCH-CICD-01\{Backups,Reports,Logs}. No credential, URL, host or port is printed or written.
//
// --self-test-loopback (development only): the "staging" target is a loopback chitrakala_scratch_* database. All other
// checks run unchanged except the staging API cross-check. Used to prove the runner before it touches staging.

process.env.CHITRAKALA_ARTIFACT_FEATURE = process.env.CHITRAKALA_ARTIFACT_FEATURE || 'ARCH-CICD-01';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const ROOT = path.join(SERVER, '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const T = require('./stagingTarget');
const { compare: compareSchemas } = require(path.join(ROOT, '.github', 'ci', 'db', 'schema-snapshot.cjs'));
const { artifactDir } = require('../lib/artifactPaths');

const args = process.argv.slice(2);
const get = (n, d = null) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const has = (n) => args.includes(`--${n}`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const PREFIX = has('self-test-loopback') ? 'staging_backup_selftest' : 'staging_backup';
const LOGFILE = path.join(artifactDir('Logs'), `${PREFIX}_${stamp}.log`);
let TARGET = null;   // connection parts, used only for connecting and for redaction
const out = (line) => { const s = T.redact(line, TARGET); console.log(s); fs.appendFileSync(LOGFILE, s + '\n'); };
const cleanup = [];
async function runCleanup() { while (cleanup.length) { const f = cleanup.pop(); try { await f(); } catch (e) { out(`[warn] cleanup step failed: ${T.redact(e.message, TARGET)}`); } } }
async function stop(msg, code = 3) { out(`STOP: ${msg}`); await runCleanup(); out(`Log: ${LOGFILE}`); process.exit(code); }
const failIf = async (problems, label) => { if (problems.length) await stop(`${label}: ${problems.join('; ')}`); out(`[OK] ${label}`); };

const PG = process.env.PG_BIN || 'C:/Program Files/PostgreSQL/18/bin';
const run = (exe, a, env, extra = {}) => spawnSync(path.join(PG, exe), a, { env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, windowsHide: true, ...extra });
const first = (r) => String(r.stderr || r.stdout || (r.error && r.error.message) || '').split('\n').find((l) => l.trim()) || '(no output)';
const sha256 = (f) => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const baseEnv = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP, PGCONNECT_TIMEOUT: '30' });

// Overwrite a small secret file with random bytes, flush, then delete it.
function shred(file) {
  if (!fs.existsSync(file)) return;
  const n = Math.max(64, fs.statSync(file).size);
  const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, crypto.randomBytes(n), 0, n, 0); fs.fsyncSync(fd); fs.closeSync(fd);
  fs.rmSync(file, { force: true });
}

// ── data fingerprints (collation-independent: rows are hashed, then ordered by hash with COLLATE "C") ─────────────────
async function sessionDefaults(c) { await c.query("SET TimeZone = 'UTC'"); await c.query("SET bytea_output = 'hex'"); await c.query('SET extra_float_digits = 1'); }
async function tables(c) { return (await c.query("select tablename from pg_tables where schemaname = 'public' order by tablename collate \"C\"")).rows.map((r) => r.tablename); }
async function dataBaseline(c) {
  const out2 = { counts: {}, fingerprints: {} };
  for (const t of await tables(c)) {
    const q = `select count(*)::bigint n, md5(coalesce(string_agg(h, '' order by h collate "C"), '')) f from (select md5(to_jsonb(x)::text) h from public."${t.replace(/"/g, '""')}" x) s`;
    const r = (await c.query(q)).rows[0];
    out2.counts[t] = Number(r.n); out2.fingerprints[t] = r.f;
  }
  out2.sequences = Object.fromEntries((await c.query("select sequencename, last_value from pg_sequences where schemaname = 'public' order by sequencename collate \"C\"")).rows.map((r) => [r.sequencename, r.last_value === null ? null : String(r.last_value)]));
  return out2;
}
const SNAPSHOT_SQL = fs.readFileSync(path.join(SERVER, 'scripts', 'gate3b', 'schema_snapshot_readonly.sql'), 'utf8')
  .split('\n').filter((l) => !/^\s*--/.test(l) && !/^\s*(BEGIN READ ONLY|ROLLBACK);\s*$/i.test(l)).join('\n').trim().replace(/;\s*$/, '');
async function schemaSnapshot(c) { const s = (await c.query(SNAPSHOT_SQL)).rows[0].schema_snapshot; return typeof s === 'string' ? JSON.parse(s) : s; }
async function constraintSummary(c) {
  const rows = (await c.query("select k.contype::text t, count(*)::int n, count(*) filter (where not k.convalidated)::int notvalid from pg_constraint k join pg_namespace n on n.oid = k.connamespace where n.nspname = 'public' and k.contype <> 'n' group by 1 order by 1")).rows;
  return Object.fromEntries(rows.map((r) => [r.t, { n: r.n, notValidated: r.notvalid }]));
}
const DOMAIN = ['artworks', 'artwork_sizes', 'categories', 'physical_inventory', 'inventory_movements', 'shipments', 'shipment_items', 'order_requests', 'order_request_items', 'users'];

function freePort() { return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); }); }

(async () => {
  fs.writeFileSync(LOGFILE, '');
  out(`ARCH-CICD-01 S2 staging backup runner, ${new Date().toISOString()}${has('self-test-loopback') ? ' (LOOPBACK SELF-TEST)' : ''}`);

  // ── 1. expectations, environment, configuration ────────────────────────────────────────────────────────────────────
  const expect = {
    stagingHost: get('staging-host'), stagingPort: get('staging-port'), stagingDb: get('staging-db'), stagingMajor: get('staging-major'),
    productionHost: get('production-host'), productionPort: get('production-port'), productionMajor: get('production-major'),
    selfTestLoopback: has('self-test-loopback'),
  };
  await failIf(T.checkExpectations(expect), 'expectations are complete and consistent');
  if (!expect.selfTestLoopback && !has('verified-in-railway-staging')) await stop('--verified-in-railway-staging is required: the owner confirms in Railway that the stated endpoint belongs to the STAGING database service.');
  await failIf(T.checkProcessEnvironment(process.env), 'no PG*/DATABASE_URL variable in the environment can redirect a client');

  const cfgPath = path.resolve(SERVER, get('config-file', '.env.staging.local'));
  if (!cfgPath.startsWith(SERVER + path.sep)) await stop('the configuration file must be inside the server folder.');
  if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) await stop('the configuration file is not Git-ignored.');
  if (!fs.existsSync(cfgPath)) await stop('the configuration file does not exist.');
  let parsed; try { parsed = dotenv.parse(fs.readFileSync(cfgPath)); } catch { await stop('the configuration file cannot be read.'); }
  if (has('remove-config')) { shred(cfgPath); out('[OK] configuration file read once, then overwritten and deleted (--remove-config)'); }
  const cfg = T.checkConfig(parsed, expect); parsed = null;
  TARGET = cfg.target;
  await failIf(cfg.problems, 'configuration: exactly one DATABASE_URL, the stated staging endpoint and database, not production, no redirecting parameters');

  // ── 2. public staging API (GET only) ───────────────────────────────────────────────────────────────────────────────
  const policy = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'ci', 'staging', 'promotion-policy.json'), 'utf8'));
  const api = { checked: false, ids: [], missingInDatabase: [] };
  if (!expect.selfTestLoopback) {
    const base = new URL(policy.staging.apiBaseUrl);
    if (policy.productionHosts.includes(base.hostname) || !policy.staging.allowedHosts.includes(base.hostname)) await stop('the staging API in promotion-policy.json is not an allowed staging host.');
    try {
      const r = await fetch(new URL('/api/artworks', base), { method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      const body = await r.json();
      if (r.status !== 200 || !Array.isArray(body)) await stop(`the staging API answered HTTP ${r.status} without an artwork list.`);
      api.ids = body.map((a) => a && a.id).filter(Boolean); api.checked = true;
      out(`[OK] staging API (${base.hostname}) serves ${api.ids.length} public artworks`);
    } catch (e) { await stop(`the staging API could not be read: ${e.message}`); }
  }

  // ── 3. read-only connection and identity ───────────────────────────────────────────────────────────────────────────
  const ssl = expect.selfTestLoopback ? false : { rejectUnauthorized: false };   // Railway's TCP proxy presents its own certificate; the endpoint itself is verified by layers 1-3
  const connect = async () => {
    const c = new Client({ host: TARGET.host, port: Number(TARGET.port), database: TARGET.database, user: TARGET.user, password: TARGET.password, ssl,
      options: '-c default_transaction_read_only=on -c statement_timeout=0 -c idle_in_transaction_session_timeout=0', connectionTimeoutMillis: 30000, application_name: 'arch-cicd-01-s2-readonly' });
    await c.connect(); await sessionDefaults(c); return c;
  };
  let c; try { c = await connect(); } catch (e) { await stop(`cannot connect: ${e.message}`); }
  cleanup.push(async () => { try { await c.end(); } catch { /* closed */ } });
  const idRow = (await c.query("select current_database() d, current_setting('transaction_read_only') ro, current_setting('server_version_num') vn, current_setting('server_version') v")).rows[0];
  let writeRefused = false; try { await c.query('create temp table _arch_cicd01_probe(x int)'); } catch (e) { writeRefused = /read-only transaction/i.test(e.message); }
  await failIf(T.checkServer({ database: idRow.d, readOnly: idRow.ro, writeRefused, versionNum: idRow.vn }, expect),
    `server: database "${idRow.d}", PostgreSQL ${idRow.v}, read-only session, write probe refused`);
  const clientVer = (run('pg_dump.exe', ['--version'], baseEnv()).stdout || '').trim();
  const cmaj = Number((/(\d+)\./.exec(clientVer) || [])[1]);
  if (!(cmaj >= Math.floor(Number(idRow.vn) / 10000))) await stop(`pg_dump ${clientVer} is older than the server.`);

  // ── 4. one snapshot: content checks, baseline, dump ────────────────────────────────────────────────────────────────
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const snap = (await c.query('select pg_export_snapshot() s')).rows[0].s;
  const markers = (await c.query(`select (select count(*) from shipments where reference_number like 'STAG-%')::int as "stagingTestShipments",
      ((select count(*) from artworks where title like 'GATE3B-TEST%') + (select count(*) from shipments where reference_number like 'GATE3B-TEST%'))::int as "gate3bTestRecords"`)).rows[0];
  if (api.checked) { const ids = new Set((await c.query('select id from artworks')).rows.map((r) => String(r.id))); api.missingInDatabase = api.ids.filter((id) => !ids.has(String(id))); }
  await failIf(T.checkContent(markers, api, expect),
    `content: ${markers.stagingTestShipments} STAG-* test shipment(s), ${markers.gate3bTestRecords} GATE3B-TEST record(s)${api.checked ? `, all ${api.ids.length} API artworks present` : ' (API cross-check skipped in self-test)'}`);

  const base = await dataBaseline(c);
  const baseSchema = await schemaSnapshot(c);
  const baseConstraints = await constraintSummary(c);
  const migration = {};
  for (const prof of ['current', 'pre_inv10']) {
    const exp = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'ci', 'db', 'expected-schema', `${prof}.json`), 'utf8'));
    const d = compareSchemas(exp, baseSchema);
    migration[prof] = { same: d.same, onlyInRepository: d.onlyInA, onlyInStaging: d.onlyInB, changed: d.changed };
  }
  const nTables = Object.keys(base.counts).length;
  out(`[OK] baseline inside snapshot: ${nTables} tables; ${DOMAIN.filter((t) => t in base.counts).map((t) => `${t}=${base.counts[t]}`).join(' ')}`);
  out(`[OK] schema vs repository: current ${migration.current.same ? 'IDENTICAL' : `differs (${migration.current.onlyInRepository.length} only in repository, ${migration.current.onlyInStaging.length} only here, ${migration.current.changed.length} changed)`}; pre_inv10 ${migration.pre_inv10.same ? 'IDENTICAL' : 'differs'}`);

  const OUT_B = artifactDir('Backups'); const OUT_R = artifactDir('Reports');
  const dump = path.join(OUT_B, `${PREFIX}_${stamp}_pg${idRow.v.split(' ')[0]}.dump`);
  const penv = { ...baseEnv(), PGHOST: TARGET.host, PGPORT: TARGET.port, PGUSER: TARGET.user, PGPASSWORD: TARGET.password, PGDATABASE: TARGET.database,
    PGSSLMODE: expect.selfTestLoopback ? 'disable' : 'require', PGOPTIONS: '-c default_transaction_read_only=on', PGAPPNAME: 'arch-cicd-01-s2-pg_dump' };
  const t0 = Date.now();
  const d = run('pg_dump.exe', ['-Fc', '--no-owner', '--no-privileges', `--snapshot=${snap}`, '-f', dump], penv);
  await c.query('ROLLBACK');
  if (d.status !== 0 || !fs.existsSync(dump)) await stop('pg_dump failed: ' + first(d));
  const dumpWarnings = String(d.stderr || '').split('\n').filter((l) => l.trim()).map((l) => T.redact(l, TARGET));
  spawnSync('icacls', [dump, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(R,W,D)`], { stdio: 'ignore' });
  const size = fs.statSync(dump).size; const sum = await sha256(dump);
  fs.writeFileSync(dump + '.sha256', `${sum}  ${path.basename(dump)}\n`);
  const lst = run('pg_restore.exe', ['--list', dump], baseEnv());
  const entries = String(lst.stdout || '').split('\n').filter((l) => /^\d+;/.test(l)).length;
  const dataEntries = String(lst.stdout || '').split('\n').filter((l) => /TABLE DATA public /.test(l)).length;
  if (lst.status !== 0 || dataEntries !== nTables) await stop(`the archive is unreadable or incomplete (${dataEntries} table-data entries for ${nTables} tables).`);
  const reread = (fs.readFileSync(dump + '.sha256', 'utf8').split(/\s+/)[0]);
  if (reread !== sum || (await sha256(dump)) !== sum) await stop('the checksum could not be re-verified.');
  out(`[OK] backup ${path.basename(dump)}: ${size} bytes in ${((Date.now() - t0) / 1000).toFixed(1)}s; ${entries} archive entries, ${dataEntries} table-data entries for ${nTables} tables; sha256 ${sum} (re-verified); pg_dump warnings: ${dumpWarnings.length}`);

  // ── 6. throwaway local cluster, restore, compare ───────────────────────────────────────────────────────────────────
  const work = fs.mkdtempSync(path.join(artifactDir('Working'), `${PREFIX}_${stamp}_restore_`));
  const pwFile = path.join(work, 'pw.txt'); const dataDir = path.join(work, 'cluster'); const pgLog = path.join(work, 'postgres.log');
  const localPw = crypto.randomBytes(24).toString('base64url');
  fs.writeFileSync(pwFile, localPw, { mode: 0o600 });
  let started = false;
  cleanup.push(async () => {
    if (started) run('pg_ctl.exe', ['-D', dataDir, '-m', 'fast', '-w', 'stop'], baseEnv(), { stdio: 'ignore' });
    shred(pwFile); fs.rmSync(work, { recursive: true, force: true });
    out(`[OK] throwaway restore cluster stopped and removed; its password file overwritten and deleted (${fs.existsSync(work) ? 'NOT removed: ' + work : 'removed'})`);
  });
  const init = run('initdb.exe', ['-D', dataDir, '-U', 'postgres', '-A', 'scram-sha-256', `--pwfile=${pwFile}`, '-E', 'UTF8', '--locale=C', '--no-instructions'], baseEnv());
  if (init.status !== 0) await stop('initdb failed: ' + first(init));
  const port = await freePort();
  const st = run('pg_ctl.exe', ['-D', dataDir, '-l', pgLog, '-w', '-t', '60', '-o', `-p ${port} -c listen_addresses=127.0.0.1`, 'start'], baseEnv(), { stdio: 'ignore' });
  if (st.status !== 0) await stop('the throwaway restore cluster did not start.');
  started = true;
  const SCRATCH = 'chitrakala_scratch_stagingrestore';
  if (!T.SCRATCH_RE.test(SCRATCH)) await stop('internal: scratch name');
  const lenv = (db) => ({ ...baseEnv(), PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'postgres', PGPASSWORD: localPw, PGDATABASE: db, PGSSLMODE: 'disable' });
  if (run('psql.exe', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', `CREATE DATABASE ${SCRATCH}`], lenv('postgres')).status !== 0) await stop('cannot create the scratch database in the throwaway cluster.');
  const rt0 = Date.now();
  const rest = run('pg_restore.exe', ['--no-owner', '--no-privileges', '--exit-on-error', '-d', SCRATCH, dump], lenv(SCRATCH));
  if (rest.status !== 0) await stop('pg_restore reported an error: ' + T.redact(first(rest), TARGET));
  const lv = (run('psql.exe', ['-X', '-A', '-t', '-c', 'show server_version'], lenv(SCRATCH)).stdout || '').trim();
  out(`[OK] restored into ${SCRATCH} on a new throwaway PostgreSQL ${lv} cluster (loopback only) in ${((Date.now() - rt0) / 1000).toFixed(1)}s`);

  const rc = new Client({ host: '127.0.0.1', port, user: 'postgres', password: localPw, database: SCRATCH });
  await rc.connect(); await sessionDefaults(rc);
  await rc.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const rb = await dataBaseline(rc); const rSchema = await schemaSnapshot(rc); const rConstraints = await constraintSummary(rc);
  await rc.query('ROLLBACK'); await rc.end();

  const diffs = [];
  const tCounts = Object.keys(base.counts).filter((t) => rb.counts[t] !== base.counts[t]);
  if (JSON.stringify(Object.keys(rb.counts)) !== JSON.stringify(Object.keys(base.counts))) diffs.push('the restored database has a different set of tables');
  if (tCounts.length) diffs.push(`row counts differ in ${tCounts.join(', ')}`);
  const tFp = Object.keys(base.fingerprints).filter((t) => rb.fingerprints[t] !== base.fingerprints[t]);
  if (tFp.length) diffs.push(`row data differs in ${tFp.join(', ')}`);
  if (JSON.stringify(rb.sequences) !== JSON.stringify(base.sequences)) diffs.push('sequence positions differ');
  const sd = compareSchemas(baseSchema, rSchema);
  if (!sd.same) diffs.push(`schema differs (${sd.onlyInA.length} missing, ${sd.onlyInB.length} extra, ${sd.changed.length} changed)`);
  if (JSON.stringify(rConstraints) !== JSON.stringify(baseConstraints)) diffs.push('constraint counts differ');
  const notValid = Object.values(rConstraints).reduce((n, x) => n + x.notValidated, 0);
  if (notValid) diffs.push(`${notValid} restored constraint(s) are not validated`);
  const schemaObjects = { tables: nTables, columns: (baseSchema.tables || []).length, constraints: (baseSchema.constraints || []).filter((k) => k.type !== 'n').length, indexes: (baseSchema.indexes || []).length,
    sequences: (baseSchema.sequences || []).length, triggers: (baseSchema.triggers || []).length, functions: (baseSchema.functions || []).length, views: (baseSchema.views || []).length };
  if (diffs.length) await stop('RESTORE VERIFICATION FAILED: ' + diffs.join(' | '));
  out(`[OK] restore verified: ${nTables}/${nTables} tables with equal row counts and identical full-row fingerprints; ${Object.keys(base.sequences).length} sequence positions equal; schema identical (${schemaObjects.columns} columns, ${schemaObjects.constraints} constraints, ${schemaObjects.indexes} indexes, ${schemaObjects.sequences} sequences, ${schemaObjects.triggers} triggers, ${schemaObjects.functions} functions); constraint types ${JSON.stringify(rConstraints)}, all validated`);

  // ── 7. staging unchanged ───────────────────────────────────────────────────────────────────────────────────────────
  await c.end();
  const c2 = await connect();
  await c2.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const after = await dataBaseline(c2);
  await c2.query('ROLLBACK'); await c2.end();
  const changedAfter = Object.keys(base.counts).filter((t) => after.counts[t] !== base.counts[t] || after.fingerprints[t] !== base.fingerprints[t]);
  const unchanged = !changedAfter.length && JSON.stringify(Object.keys(after.counts)) === JSON.stringify(Object.keys(base.counts));
  out(unchanged ? `[OK] staging re-read after the restore: all ${nTables} tables have the same row counts and fingerprints as the backup snapshot` : `[!!] staging changed since the snapshot in: ${changedAfter.join(', ')} (not caused by this runner, whose sessions were read-only)`);

  const results = {
    stamp, mode: expect.selfTestLoopback ? 'loopback self-test' : 'staging',
    server: { database: idRow.d, version: idRow.v, readOnlySession: idRow.ro, writeProbeRefused: writeRefused }, clientVersion: clientVer, restoreServerVersion: lv,
    identity: { stagingMajor: expect.stagingMajor, productionMajorRefused: expect.productionMajor, markers, stagingApi: api.checked ? { artworks: api.ids.length, missingInDatabase: api.missingInDatabase.length } : 'skipped (self-test)' },
    backup: { file: path.basename(dump), bytes: size, sha256: sum, archiveEntries: entries, tableDataEntries: dataEntries, pgDumpWarnings: dumpWarnings },
    counts: base.counts, fingerprints: base.fingerprints, sequences: base.sequences, constraints: baseConstraints, schemaObjects, migration,
    restore: { database: SCRATCH, differences: diffs, verdict: 'PASS' },
    stagingUnchangedAfterwards: unchanged, stagingChangedTables: changedAfter,
  };
  fs.writeFileSync(path.join(OUT_R, `${PREFIX}_${stamp}_results.json`), JSON.stringify(results, null, 1));
  fs.writeFileSync(path.join(OUT_R, `${PREFIX}_${stamp}_schema.json`), JSON.stringify(baseSchema, null, 1));
  await runCleanup();
  out(`\n${unchanged ? 'STAGING BACKUP PASS' : 'STAGING BACKUP PASS (restore verified) - STAGING CHANGED DURING THE RUN, see above'}. Staging was only read.`);
  out(`Results: ${path.join(OUT_R, `${PREFIX}_${stamp}_results.json`)}`);
  out(`Log: ${LOGFILE}`);
  process.exit(unchanged ? 0 : 4);
})().catch(async (e) => { await stop(`unexpected error: ${T.redact(e.message, TARGET)}`, 1); });
