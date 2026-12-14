'use strict';
// ARCH-INV-11: apply the two reviewed migrations to the PRODUCTION database (invoicing, then draft-void), and verify (read-only).
// Run by the OWNER through production_release.ps1 (Git-ignored). Nothing here is run by Claude against production.
//
//   node scripts/production/run_inv11_production.js verify|apply
//        --production-host <h> --production-port <p> --production-db <db> --production-major 17
//        --staging-host <h> --staging-port <p> --staging-major 18 --verified-in-railway-production --expect-commit <40-hex>
//        [--backup-results <production_backup_..._results.json>] [--max-backup-age-minutes 120] [--expect-invoicing absent|present]
//        [--config-file .env.production.local] [--remove-config]
//
//   verify --expect-invoicing absent --backup-results ...  PRE-RELEASE GATE (read-only): production is the unmigrated schema AND is
//        row-for-row what the fresh verified backup holds.
//   apply  --backup-results ...   the ONLY mode that writes, and it writes only the two migration files, in order, each twice.
//   verify --expect-invoicing present   POST-RELEASE (read-only): the schema is exactly the reviewed final schema; reports invoicing rows.
// The production API (GET only) must report --expect-commit, and every artwork it serves must be in the database. No credential, URL,
// host or port is printed or written. Production is refused unless it is the stated host, port, database and PostgreSQL 17.
// --self-test-loopback (development only): the target is a loopback chitrakala_scratch_* database; no API checks.

process.env.CHITRAKALA_ARTIFACT_FEATURE = process.env.CHITRAKALA_ARTIFACT_FEATURE || 'ARCH-INV-11';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER = path.join(__dirname, '..', '..');
const ROOT = path.join(SERVER, '..');
const dotenv = require(path.join(SERVER, 'node_modules', 'dotenv'));
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const T = require('../staging/stagingTarget');
const C = require('./inv11ProductionChecks');
const { body, EXTRA } = require('../gate3b/productionBaselineQueries');
const { artifactDir } = require('../lib/artifactPaths');

const PRODUCTION_API = 'https://chitrakalaarts-production.up.railway.app';
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
let TARGET = null;
let LOGFILE = null;
const out = (line) => { const s = T.redact(line, TARGET); console.log(s); if (LOGFILE) fs.appendFileSync(LOGFILE, s + '\n'); };
const open = new Set();
async function finish(code) { for (const c of open) { try { await c.end(); } catch { /* closed */ } } if (LOGFILE) out(`Log: ${LOGFILE}`); process.exit(code); }
async function stop(msg, code = 3) { out(`STOP: ${msg}`); await finish(code); }
const gate = async (problems, label) => { if (problems.length) await stop(`${label}: ${problems.join('; ')}`); out(`[OK] ${label}`); };

function shred(file) {
  const n = Math.max(64, fs.statSync(file).size);
  const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, crypto.randomBytes(n), 0, n, 0); fs.fsyncSync(fd); fs.closeSync(fd);
  fs.rmSync(file, { force: true });
}
const quote = (id) => `"${String(id).replace(/"/g, '""')}"`;

// Every public row as primary key -> md5 of the row.
async function rowSnapshot(c) {
  const tables = {};
  const names = (await c.query("select tablename t from pg_tables where schemaname = 'public' order by tablename collate \"C\"")).rows.map((r) => r.t);
  for (const t of names) {
    const pk = (await c.query(`select a.attname n from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey::int2[], a.attnum)`, [`public.${quote(t)}`])).rows.map((r) => r.n);
    if (!pk.length) throw new Error(`table ${t} has no primary key: rows cannot be compared`);
    const key = `jsonb_build_array(${pk.map((n) => `x.${quote(n)}`).join(', ')})::text`;
    const rows = {};
    for (const r of (await c.query(`select ${key} k, md5(to_jsonb(x)::text) h from public.${quote(t)} x`)).rows) rows[r.k] = r.h;
    tables[t] = { pk, rows };
  }
  return { tables };
}

// The backup runner's baseline (counts, 12 preservation fingerprints, categories/settings/users/images, sequences), taken the same way.
async function liveBaseline(c) {
  const b = { counts: {} };
  for (const t of (await c.query("select tablename from pg_tables where schemaname = 'public' order by 1")).rows.map((r) => r.tablename)) b.counts[t] = Number((await c.query(`select count(*) n from "${t}"`)).rows[0].n);
  b.fingerprint = (await c.query(body('preservation_fingerprint.sql'))).rows.map((r) => `${r.area}|${r.n}|${r.fingerprint || ''}`);
  for (const k of C.BASELINE_KEYS) b[k] = JSON.stringify((await c.query(EXTRA[k])).rows);
  return b;
}
const inv11Count = (snap) => C.INV11_TABLES.reduce((n, t) => n + (snap.tables[t] ? Object.keys(snap.tables[t].rows).length : 0), 0);

// One consistent look at the database (read-only session).
async function look(c) {
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const rows = await rowSnapshot(c);
    const live = await liveBaseline(c);
    const results = await c.query(fs.readFileSync(path.join(SERVER, 'scripts', 'gate3b', 'schema_snapshot_readonly.sql'), 'utf8').split('\n')
      .filter((l) => !/^\s*(BEGIN READ ONLY|ROLLBACK);\s*$/i.test(l)).join('\n'));
    const s = [].concat(results).find((r) => r.rows && r.rows[0] && r.rows[0].schema_snapshot !== undefined).rows[0].schema_snapshot;
    return { rows, live, schema: typeof s === 'string' ? JSON.parse(s) : s };
  } finally { await c.query('ROLLBACK'); }
}

(async () => {
  const { options: o, problems: argProblems } = C.parseArgs(process.argv.slice(2));
  const selfTest = Boolean(o['self-test-loopback']);
  LOGFILE = path.join(artifactDir('Logs'), `${selfTest ? 'inv11_prod_selftest' : 'inv11_production'}_${o.mode || 'run'}_${stamp}.log`);
  fs.writeFileSync(LOGFILE, '');
  out(`ARCH-INV-11 production runner, mode ${o.mode}, ${new Date().toISOString()}${selfTest ? ' (LOOPBACK SELF-TEST)' : ''}`);

  // ── 1. arguments, environment, migration files, backup files (nothing is connected yet) ─────────────────────────────
  await gate(argProblems, 'arguments are understood');
  await gate(C.checkExpectations(o), 'expectations are complete and consistent');
  await gate(C.checkProcessEnvironment(process.env), 'no PG*/DATABASE_URL variable in the environment can redirect a client');
  const review = readJson(path.join(ROOT, '.github', 'ci', 'db', 'migration-review.json')).files;
  const migrations = [[C.MIGRATION_FILE, C.MIGRATION_SHA256], [C.DRAFT_VOID_FILE, C.DRAFT_VOID_SHA256]].map(([file, pinned]) => {
    const sql = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const entry = review.find((f) => f.file === file);
    return { file, pinned, sql, problems: C.checkMigrationFile(sql, entry && entry.sha256, pinned) };
  });
  for (const m of migrations) await gate(m.problems, `migration file ${path.basename(m.file)} is the reviewed content (sha256 ${m.pinned.slice(0, 12)}…)`);
  const finalSchema = readJson(path.join(ROOT, 'server', 'scripts', 'staging', 'expected-schema', 'after-draft-void.json')); // that release's schema, not today's
  const beforeDraftVoid = readJson(path.join(ROOT, 'server', 'scripts', 'staging', 'expected-schema', 'before-draft-void.json'));

  let backup = null; let backupBaseline = null;
  if (o['backup-results']) {
    const resultsPath = path.resolve(o['backup-results']);
    try { backup = readJson(resultsPath); } catch { await stop('the backup results file cannot be read.'); }
    await gate(C.checkBackupResults(backup, new Date(), Number(o['max-backup-age-minutes'] || C.DEFAULT_BACKUP_AGE_MINUTES)), 'the backup results record a passed restore proof and are fresh');
    const dir = path.dirname(resultsPath);
    const dump = path.join(dir, path.basename(String(backup.backup)));
    const intact = fs.existsSync(dump) && crypto.createHash('sha256').update(fs.readFileSync(dump)).digest('hex') === backup.sha256;
    await gate(intact ? [] : ['the backup archive is missing or its SHA-256 differs'], `the backup archive is present and intact (sha256 ${String(backup.sha256).slice(0, 12)}…)`);
    try { backupBaseline = readJson(path.join(dir, `production_backup_${backup.stamp}_baseline.json`)); } catch { await stop('the baseline file written with the backup cannot be read.'); }
  }

  // ── 2. configuration ───────────────────────────────────────────────────────────────────────────────────────────────
  const cfgPath = path.resolve(SERVER, o['config-file'] || '.env.production.local');
  if (!cfgPath.startsWith(SERVER + path.sep)) await stop('the configuration file must be inside the server folder.');
  if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) await stop('the configuration file is not Git-ignored.');
  if (!fs.existsSync(cfgPath)) await stop('the configuration file does not exist.');
  const parsed = dotenv.parse(fs.readFileSync(cfgPath));
  if (o['remove-config']) { shred(cfgPath); out('[OK] configuration file read once, then overwritten and deleted (--remove-config)'); }
  const cfg = C.checkConfig(parsed, o);
  TARGET = cfg.target;
  await gate(cfg.problems, 'configuration: the stated production endpoint and database, not staging, no redirecting parameters');

  // ── 3. production API (GET only) ───────────────────────────────────────────────────────────────────────────────────
  const api = { checked: false, ids: [], missingInDatabase: [] };
  if (!selfTest) {
    const policy = readJson(path.join(ROOT, '.github', 'ci', 'staging', 'promotion-policy.json'));
    const base = new URL(PRODUCTION_API);
    if (!policy.productionHosts.includes(base.hostname) || policy.staging.allowedHosts.includes(base.hostname)) await stop('the production API host is not a production host in promotion-policy.json.');
    const getJson = async (p) => {
      const r = await fetch(new URL(p, base), { method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (r.status !== 200) throw new Error(`HTTP ${r.status} for ${p}`);
      return r.json();
    };
    let version; let artworks;
    try { version = await getJson('/api/version'); artworks = await getJson('/api/artworks'); } catch (e) { await stop(`the production API could not be read: ${e.message}`); }
    await gate(version.commit === o['expect-commit'] ? [] : [`it reports ${String(version.commit).slice(0, 7)}`], `production API runs the expected release ${o['expect-commit'].slice(0, 7)}`);
    api.ids = (Array.isArray(artworks) ? artworks : []).map((a) => a && a.id).filter(Boolean); api.checked = true;
  }

  // ── 4. read-only session and identity ──────────────────────────────────────────────────────────────────────────────
  const connect = async (readOnly) => {
    const c = new Client({ host: TARGET.host, port: Number(TARGET.port), database: TARGET.database, user: TARGET.user, password: TARGET.password,
      ssl: selfTest ? false : { rejectUnauthorized: false }, // as the backup runner: the endpoint is verified by the layers above and below
      options: readOnly ? '-c default_transaction_read_only=on -c statement_timeout=120000' : '-c lock_timeout=5000 -c statement_timeout=120000',
      connectionTimeoutMillis: 30000, application_name: readOnly ? 'arch-inv-11-prod-readonly' : 'arch-inv-11-prod-migration' });
    await c.connect(); open.add(c);
    await c.query("SET TimeZone = 'UTC'"); await c.query("SET bytea_output = 'hex'"); await c.query('SET extra_float_digits = 1');
    return c;
  };
  const identify = async (c) => (await c.query("select current_database() d, current_setting('transaction_read_only') ro, current_setting('server_version_num') vn, current_setting('server_version') v")).rows[0];
  let ro; try { ro = await connect(true); } catch (e) { await stop(`cannot connect: ${e.message}`); }
  const id = await identify(ro);
  let writeRefused = false; try { await ro.query('create temp table _arch_inv11_probe(x int)'); } catch (e) { writeRefused = /read-only transaction/i.test(e.message); }
  await gate(C.checkServer({ database: id.d, readOnly: id.ro, writeRefused, versionNum: id.vn }, o), `server: database "${id.d}", PostgreSQL ${id.v}, read-only session, write probe refused`);
  const corro = (await ro.query(EXTRA.identity_corroboration)).rows[0];
  corro.gate3b_test_records = (await ro.query("select ((select count(*) from artworks where title like 'GATE3B-TEST%') + (select count(*) from shipments where reference_number like 'GATE3B-TEST%'))::int n")).rows[0].n;
  if (api.checked) { const ids = new Set((await ro.query('select id from artworks')).rows.map((r) => String(r.id))); api.missingInDatabase = api.ids.filter((x) => !ids.has(String(x))); }
  await gate(C.checkContent(corro, api, o), `content: production identity corroborated (${corro.artworks} artworks, ${corro.order_requests} order requests${api.checked ? `, all ${api.ids.length} API artworks present` : ''})`);

  const now = await look(ro);
  const wanted = o.mode === 'apply' ? 'absent' : o['expect-invoicing'];
  await gate(C.checkSchemaState(now.schema, wanted, wanted === 'absent' ? beforeDraftVoid : finalSchema), `schema is exactly the reviewed schema ${wanted === 'present' ? 'WITH' : 'WITHOUT'} the migrations (version-tolerant, every object compared)`);
  if (backup) await gate(C.checkLiveMatchesBackup(now.live, backupBaseline), 'production is row for row what the verified backup holds (counts, fingerprints, sequences, settings, users, images)');

  const save = (kind, data) => {
    const file = path.join(artifactDir('Reports'), `inv11_production_${kind}_${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(data, null, 1)); out(`Wrote ${file}`); return file;
  };

  // ── verify ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  if (o.mode === 'verify') {
    if (wanted === 'present') out(`     invoicing tables: ${C.INV11_TABLES.length}, rows held: ${inv11Count(now.rows)}`);
    save('verify', { stamp, invoicing: wanted, counts: now.live.counts });
    out(`\nVERIFY PASS (${wanted === 'absent' ? 'ready for the release' : 'migrated schema is exactly as reviewed'}). The database was only read.`);
    return finish(0);
  }

  // ── apply ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  const rw = await connect(false);
  const wid = await identify(rw);
  await gate(wid.d === id.d && wid.vn === id.vn ? [] : ['the writing session reached a different server'], 'the writing session is on the same database and version');
  const runOne = async (m, label, before) => {
    try { await rw.query(m.sql); } catch (e) {
      try { await rw.query('ROLLBACK'); } catch { /* connection gone: the server rolls back */ }
      const after = await look(ro);
      const same = !Object.keys(C.diffRows(before.rows, after.rows).tables).length;
      out(`[!!] ${label} failed: ${e.message}${e.code ? ` [SQLSTATE ${e.code}]` : ''}`);
      await stop(`each migration is one transaction. Re-read: data ${same ? 'unchanged' : 'CHANGED'}. Nothing was repaired. Do NOT re-run; tell Claude.`);
    }
  };
  const proveData = async (snap, label) => {
    const r = C.checkPostMigrationData(C.diffRows(now.rows, snap.rows));
    await gate(r.problems, `${label}: every existing row of every table is unchanged`);
    if (Object.keys(r.appended).length) out(`     customer inquiries received while this ran (new rows, not changes): ${JSON.stringify(r.appended)}`);
  };
  const names = migrations.map((m) => path.basename(m.file));

  // 1. invoicing migration, twice
  await runOne(migrations[0], `${names[0]} first application`, now);
  out(`[OK] ${names[0]} applied`);
  const s1 = await look(ro);
  await gate(C.checkSchemaState(s1.schema, 'present', beforeDraftVoid), 'after invoicing: schema is exactly the reviewed schema with the invoicing migration');
  const add = C.checkAdditive(now.schema, s1.schema);
  await gate(add.problems, `after invoicing: additive only (${add.added} new objects, none removed or changed)`);
  await proveData(s1, 'after invoicing');
  const missing = C.INV11_TABLES.filter((t) => !s1.rows.tables[t]);
  await gate(missing.length || inv11Count(s1.rows) ? [`${missing.length} table(s) missing, ${inv11Count(s1.rows)} row(s) present`] : [], `after invoicing: ${C.INV11_TABLES.length} new tables, all empty`);
  await runOne(migrations[0], `${names[0]} second application`, s1);
  const s1b = await look(ro);
  await gate(JSON.stringify(s1.schema) === JSON.stringify(s1b.schema) && !Object.keys(C.diffRows(s1.rows, s1b.rows).tables).length ? [] : ['the schema or data differs'], 'invoicing applied a second time is a no-op');

  // 2. draft-void migration, twice
  await runOne(migrations[1], `${names[1]} first application`, s1b);
  out(`[OK] ${names[1]} applied`);
  const s2 = await look(ro);
  await gate(C.checkSchemaState(s2.schema, 'present', finalSchema), 'after draft-void: schema is exactly the reviewed repository schema');
  await gate(C.checkDraftVoidChange(s1b.schema, s2.schema), 'after draft-void: only the two provenance constraints changed');
  await proveData(s2, 'after draft-void');
  await runOne(migrations[1], `${names[1]} second application`, s2);
  const s2b = await look(ro);
  await gate(JSON.stringify(s2.schema) === JSON.stringify(s2b.schema) && !Object.keys(C.diffRows(s2.rows, s2b.rows).tables).length ? [] : ['the schema or data differs'], 'draft-void applied a second time is a no-op');

  const file = save('post_migration', { kind: 'post-migration', stamp, targetId: C.targetId(TARGET), migrationSha256: [C.MIGRATION_SHA256, C.DRAFT_VOID_SHA256], backupSha256: backup.sha256, counts: s2b.live.counts });
  out(`\nAPPLY PASS. Only the two reviewed migrations were written, in order. Record: ${file}`);
  return finish(0);
})().catch(async (e) => { await stop(`unexpected error: ${T.redact(e.message, TARGET)}`, 1); });
