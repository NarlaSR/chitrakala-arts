'use strict';
// ARCH-INV-11: apply the reviewed invoicing migration to the STAGING database, and verify (read-only) what changed.
//
//   node scripts/staging/run_inv11_staging.js verify|apply --staging-host <h> --staging-port <p> --staging-db <db> --staging-major 18
//        --production-host <h> --production-port <p> --production-major 17 --verified-in-railway-staging --expect-commit <sha>
//        [--config-file .env.staging.local] [--remove-config]
//
//   verify --expect-invoicing absent --backup-results <staging_backup_..._results.json>
//        Capture the baseline: the data must still equal the verified backup and nothing may carry the synthetic tag.
//   apply  --baseline <inv11_baseline_...json>
//        Only pre-existing rows unchanged and tagged synthetic additions since the baseline: apply the migration, apply it
//        a second time, and prove schema and data. The ONLY mode that writes, and it writes only the migration.
//   apply-draft-void --backup-results <staging_backup_..._results.json>
//        The D3 correction (migrate_arch_inv11_draft_void.sql) on a database that already has the invoicing tables, schema
//        exactly as before it and data identical to a just-verified backup: apply it, apply it a second time, and prove that
//        only its two constraints changed and that every row of every table is unchanged. Writes only the migration.
//   verify --expect-invoicing present|present-before-draft-void|absent --baseline <file> [--unchanged-since <inv11_post_migration_...json>]
//        Compare with the baseline; with --unchanged-since, business tables must be identical to that snapshot.
//
// It stops at the first failed condition and never repairs, retries or rolls back by hand (the migration is one
// transaction). It never deploys, restarts or configures anything; the only network calls are the database and GET
// requests to the staging API. No credential, URL, host or port is printed or written.
// Evidence: <artifact root>\ARCH-INV-11\{Reports,Logs}.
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
const T = require('./stagingTarget');
const C = require('./inv11StagingChecks');
const { artifactDir } = require('../lib/artifactPaths');

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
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

// Every public row as primary key -> md5 of the row, with the session settings of the backup runner.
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

async function syntheticKeys(c, snap, diff) {
  const found = {};
  for (const t of Object.keys(diff.tables)) {
    if (!diff.tables[t].added.length || !C.SYNTHETIC_ROWS[t]) continue;
    const key = `jsonb_build_array(${snap.tables[t].pk.map((n) => `x.${quote(n)}`).join(', ')})::text`;
    found[t] = (await c.query(`select ${key} k from public.${quote(t)} x where ${C.SYNTHETIC_ROWS[t]}`)).rows.map((r) => r.k);
  }
  return found;
}

const counts = (diff) => Object.entries(diff.tables).map(([t, d]) => `${t} +${d.added.length}${d.changed.length ? ` ~${d.changed.length}` : ''}${d.removed.length ? ` -${d.removed.length}` : ''}`).join(', ') || 'none';
const inv11RowCount = (snap) => C.INV11_TABLES.reduce((n, t) => n + (snap.tables[t] ? Object.keys(snap.tables[t].rows).length : 0), 0);

// One consistent look at the database (read-only session).
async function look(c) {
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const rows = await rowSnapshot(c);
    const results = await c.query(fs.readFileSync(path.join(SERVER, 'scripts', 'gate3b', 'schema_snapshot_readonly.sql'), 'utf8').split('\n')
      .filter((l) => !/^\s*(BEGIN READ ONLY|ROLLBACK);\s*$/i.test(l)).join('\n'));
    const s = [].concat(results).find((r) => r.rows && r.rows[0] && r.rows[0].schema_snapshot !== undefined).rows[0].schema_snapshot;
    return { rows, schema: typeof s === 'string' ? JSON.parse(s) : s };
  } finally { await c.query('ROLLBACK'); }
}

(async () => {
  const { options: o, problems: argProblems } = C.parseArgs(process.argv.slice(2));
  LOGFILE = path.join(artifactDir('Logs'), `${o['self-test-loopback'] ? 'inv11_selftest' : 'inv11_staging'}_${['apply', 'verify'].includes(o.mode) ? o.mode : 'run'}_${stamp}.log`);
  fs.writeFileSync(LOGFILE, '');
  const selfTest = Boolean(o['self-test-loopback']);
  const prefix = selfTest ? 'inv11_selftest' : 'inv11';
  out(`ARCH-INV-11 staging runner, mode ${o.mode}, ${new Date().toISOString()}${selfTest ? ' (LOOPBACK SELF-TEST)' : ''}`);

  // ── 1. arguments, environment, migration file, saved files (nothing is connected yet) ───────────────────────────────
  await gate(argProblems, 'arguments are understood');
  const expect = { stagingHost: o['staging-host'], stagingPort: o['staging-port'], stagingDb: o['staging-db'], stagingMajor: o['staging-major'],
    productionHost: o['production-host'], productionPort: o['production-port'], productionMajor: o['production-major'], selfTestLoopback: selfTest };
  await gate([...T.checkExpectations(expect), ...C.checkRunExpectations(o)], 'expectations are complete and consistent');
  await gate(T.checkProcessEnvironment(process.env), 'no PG*/DATABASE_URL variable in the environment can redirect a client');
  const draftVoid = o.mode === 'apply-draft-void';
  const migrationFile = draftVoid ? C.DRAFT_VOID_FILE : C.MIGRATION_FILE;
  const pinned = draftVoid ? C.DRAFT_VOID_SHA256 : C.MIGRATION_SHA256;
  const migrationSql = fs.readFileSync(path.join(ROOT, migrationFile), 'utf8');
  const review = readJson(path.join(ROOT, '.github', 'ci', 'db', 'migration-review.json')).files.find((f) => f.file === migrationFile);
  await gate(C.checkMigrationFile(migrationSql, review && review.sha256, pinned), `migration file is the reviewed content (sha256 ${pinned.slice(0, 12)}…)`);
  // The repository schema (with the draft-void constraints) and the schema of the release before it (staging today).
  const finalSchema = readJson(path.join(__dirname, 'expected-schema', 'after-draft-void.json')); // that release's schema, not today's
  const beforeDraftVoid = readJson(path.join(__dirname, 'expected-schema', 'before-draft-void.json'));
  const expectedSchema = o['expect-invoicing'] === 'present-before-draft-void' || o.mode === 'apply' ? beforeDraftVoid : finalSchema;
  const load = async (f, label) => { try { return readJson(path.resolve(f)); } catch { return stop(`the ${label} file cannot be read.`); } };
  const baseline = o.baseline ? await load(o.baseline, 'baseline') : null;
  const since = o['unchanged-since'] ? await load(o['unchanged-since'], 'post-migration') : null;
  const backup = o['backup-results'] ? await load(o['backup-results'], 'backup results') : null;

  // The backup archive itself must still be there and intact (capture and apply).
  const backupInfo = backup && backup.backup ? { file: backup.backup.file, sha256: backup.backup.sha256, path: path.join(path.dirname(path.resolve(o['backup-results'])), '..', 'Backups', backup.backup.file) }
    : baseline && baseline.backup ? baseline.backup : null;
  if (backup || o.mode === 'apply' || draftVoid) {
    const intact = backupInfo && fs.existsSync(backupInfo.path) && crypto.createHash('sha256').update(fs.readFileSync(backupInfo.path)).digest('hex') === backupInfo.sha256;
    await gate(intact ? [] : ['the backup archive is missing or its SHA-256 differs'], 'the verified backup archive is present and intact');
  }

  // ── 2. configuration ───────────────────────────────────────────────────────────────────────────────────────────────
  const cfgPath = path.resolve(SERVER, o['config-file'] || '.env.staging.local');
  if (!cfgPath.startsWith(SERVER + path.sep)) await stop('the configuration file must be inside the server folder.');
  if (spawnSync('git', ['check-ignore', '-q', cfgPath], { cwd: SERVER }).status !== 0) await stop('the configuration file is not Git-ignored.');
  if (!fs.existsSync(cfgPath)) await stop('the configuration file does not exist.');
  const parsed = dotenv.parse(fs.readFileSync(cfgPath));
  if (o['remove-config']) { shred(cfgPath); out('[OK] configuration file read once, then overwritten and deleted (--remove-config)'); }
  const cfg = T.checkConfig(parsed, expect);
  TARGET = cfg.target;
  await gate(cfg.problems, 'configuration: the stated staging endpoint and database, not production, no redirecting parameters');
  for (const [file, kind] of [[baseline, 'baseline'], [since, 'post-migration']]) if (file) await gate(C.checkSnapshotFile(file, kind, TARGET), `the ${kind} snapshot belongs to this database`);

  // ── 3. staging API (GET only): the release staging runs, and its public artworks ───────────────────────────────────
  const api = { checked: false, ids: [], missingInDatabase: [] };
  if (!selfTest) {
    const policy = readJson(path.join(ROOT, '.github', 'ci', 'staging', 'promotion-policy.json'));
    const base = new URL(policy.staging.apiBaseUrl);
    if (policy.productionHosts.includes(base.hostname) || !policy.staging.allowedHosts.includes(base.hostname)) await stop('the staging API in promotion-policy.json is not an allowed staging host.');
    const getJson = async (p) => {
      const r = await fetch(new URL(p, base), { method: 'GET', redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (r.status !== 200) throw new Error(`HTTP ${r.status} for ${p}`);
      return r.json();
    };
    let version; let artworks;
    try { version = await getJson('/api/version'); artworks = await getJson('/api/artworks'); } catch (e) { await stop(`the staging API could not be read: ${e.message}`); }
    await gate(version.commit === o['expect-commit'] ? [] : [`it reports ${String(version.commit).slice(0, 7)}`], `staging API runs the expected release ${o['expect-commit'].slice(0, 7)}`);
    api.ids = (Array.isArray(artworks) ? artworks : []).map((a) => a && a.id).filter(Boolean); api.checked = true;
  }

  // ── 4. read-only session and identity ──────────────────────────────────────────────────────────────────────────────
  const connect = async (readOnly) => {
    const c = new Client({ host: TARGET.host, port: Number(TARGET.port), database: TARGET.database, user: TARGET.user, password: TARGET.password,
      ssl: selfTest ? false : { rejectUnauthorized: false }, // as run_staging_backup.js: the endpoint is verified by layers above and below
      options: readOnly ? '-c default_transaction_read_only=on -c statement_timeout=120000' : '-c lock_timeout=5000 -c statement_timeout=120000',
      connectionTimeoutMillis: 30000, application_name: readOnly ? 'arch-inv-11-readonly' : 'arch-inv-11-migration' });
    await c.connect(); open.add(c);
    await c.query("SET TimeZone = 'UTC'"); await c.query("SET bytea_output = 'hex'"); await c.query('SET extra_float_digits = 1');
    return c;
  };
  const identify = async (c) => (await c.query("select current_database() d, current_setting('transaction_read_only') ro, current_setting('server_version_num') vn, current_setting('server_version') v")).rows[0];
  let ro; try { ro = await connect(true); } catch (e) { await stop(`cannot connect: ${e.message}`); }
  const id = await identify(ro);
  let writeRefused = false; try { await ro.query('create temp table _arch_inv11_probe(x int)'); } catch (e) { writeRefused = /read-only transaction/i.test(e.message); }
  await gate(T.checkServer({ database: id.d, readOnly: id.ro, writeRefused, versionNum: id.vn }, expect), `server: database "${id.d}", PostgreSQL ${id.v}, read-only session, write probe refused`);
  const markers = (await ro.query(`select (select count(*) from shipments where reference_number like 'STAG-%')::int as "stagingTestShipments",
      ((select count(*) from artworks where title like 'GATE3B-TEST%') + (select count(*) from shipments where reference_number like 'GATE3B-TEST%'))::int as "gate3bTestRecords"`)).rows[0];
  if (api.checked) { const ids = new Set((await ro.query('select id from artworks')).rows.map((r) => String(r.id))); api.missingInDatabase = api.ids.filter((x) => !ids.has(String(x))); }
  await gate(T.checkContent(markers, api, expect), 'content: staging test records present' + (api.checked ? `, all ${api.ids.length} API artworks present` : ''));

  const save = (kind, data) => {
    const file = path.join(artifactDir('Reports'), `${prefix}_${kind}_${stamp}.json`);
    fs.writeFileSync(file, JSON.stringify(data, null, 1)); out(`Wrote ${file}`); return file;
  };
  const compareWith = async (c, now, file, label) => {
    const diff = C.diffRows(file, now.rows);
    await gate(C.checkPreserved(diff, await syntheticKeys(c, now.rows, diff)), label);
    out(`     changes since it, all tagged synthetic or invoicing records: ${counts(diff)}`);
    return diff;
  };

  const now = await look(ro);
  const present = Object.keys(now.rows.tables).some((t) => C.INV11_TABLES.includes(t));
  const wanted = o.mode === 'apply' ? 'absent' : draftVoid ? 'present' : o['expect-invoicing'] === 'absent' ? 'absent' : 'present';
  await gate(C.checkSchemaState(now.schema, wanted, draftVoid ? beforeDraftVoid : expectedSchema), `schema is exactly the reviewed schema ${wanted === 'present' ? 'WITH' : 'WITHOUT'} the migration${present && wanted === 'absent' ? ' (invoicing tables exist)' : ''}`);

  // ── verify ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  if (o.mode === 'verify') {
    if (backup) {
      const tag = (await ro.query(C.TAG_COLLISION_SQL)).rows[0];
      await gate(tag.artworks || tag.shipments ? [`${tag.artworks} artwork(s) and ${tag.shipments} shipment(s) already carry the ${C.TAG} tag`] : [], `no existing record carries the ${C.TAG} tag`);
      await gate(C.checkAgainstBackup(now.rows, backup), 'every table is identical to the verified backup');
      save('baseline', { kind: 'baseline', stamp, targetId: C.targetId(TARGET), backup: backupInfo, tables: now.rows.tables });
      out(`[OK] baseline: ${Object.keys(now.rows.tables).length} tables, ${Object.values(now.rows.tables).reduce((n, t) => n + Object.keys(t.rows).length, 0)} rows`);
    } else {
      await compareWith(ro, now, baseline, 'every pre-existing row is unchanged and every new row is classified');
      if (since) await gate(C.checkBusinessIdentical(C.diffRows(since, now.rows)), 'business tables are identical to the post-migration snapshot (invoicing changed none of them)');
      save('verify', { stamp, invoicing: wanted, inv11Rows: inv11RowCount(now.rows), changesSinceBaseline: C.diffRows(baseline, now.rows).tables, businessIdenticalSincePostMigration: since ? true : null });
    }
    out('\nVERIFY PASS. The database was only read.');
    return finish(0);
  }

  // ── apply-draft-void ─────────────────────────────────────────────────────────────────────────────────────────────────
  if (draftVoid) {
    // The database must be exactly what the verified backup holds (nothing was written since), including every invoicing row.
    await gate(C.checkAgainstBackup(now.rows, backup), 'every table is identical to the verified backup');
    const rwv = await connect(false);
    const widv = await identify(rwv);
    await gate(widv.d === id.d && widv.vn === id.vn ? [] : ['the writing session reached a different server'], 'the writing session is on the same database and version');
    const runDraftVoid = async (label) => {
      try { await rwv.query(migrationSql); } catch (e) {
        try { await rwv.query('ROLLBACK'); } catch { /* connection gone: the server rolls back */ }
        const after = await look(ro);
        const same = !Object.keys(C.diffRows(now.rows, after.rows).tables).length;
        const schemaSame = C.checkSchemaState(after.schema, 'present', beforeDraftVoid).length === 0;
        out(`[!!] ${label} failed: ${e.message}${e.code ? ` [SQLSTATE ${e.code}]` : ''}`);
        await stop(`the migration is one transaction. Re-read: schema ${schemaSame ? 'unchanged' : 'CHANGED'}, data ${same ? 'unchanged' : 'CHANGED'}. Nothing was repaired.`);
      }
    };
    const proveDraftVoid = async (after, label) => {
      await gate(C.checkSchemaState(after.schema, 'present', finalSchema), `${label}: schema is exactly the reviewed repository schema`);
      await gate(C.checkDraftVoidChange(now.schema, after.schema), `${label}: only the two provenance constraints changed`);
      await gate(C.checkDataUnchanged(C.diffRows(now.rows, after.rows)), `${label}: every row of every table is unchanged`);
    };
    await runDraftVoid('first application');
    out('[OK] draft-void migration applied');
    const firstDv = await look(ro);
    await proveDraftVoid(firstDv, 'after the first application');
    await runDraftVoid('second application');
    const secondDv = await look(ro);
    await proveDraftVoid(secondDv, 'after the second application');
    await gate(JSON.stringify(firstDv.schema) === JSON.stringify(secondDv.schema) ? [] : ['the schema snapshot differs'], 'second application is a no-op');
    const fileDv = save('post_draft_void', { kind: 'post-migration', stamp, targetId: C.targetId(TARGET), migrationSha256: C.DRAFT_VOID_SHA256, tables: secondDv.rows.tables });
    out(`
APPLY-DRAFT-VOID PASS. Only the reviewed migration was written. Compare later with: --unchanged-since "${fileDv}"`);
    return finish(0);
  }

  // ── apply ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  await compareWith(ro, now, baseline, 'since the baseline: pre-existing rows unchanged, only tagged synthetic additions');
  const rw = await connect(false);
  const wid = await identify(rw);
  await gate(wid.d === id.d && wid.vn === id.vn ? [] : ['the writing session reached a different server'], 'the writing session is on the same database and version');

  const runMigration = async (label) => {
    try { await rw.query(migrationSql); } catch (e) {
      try { await rw.query('ROLLBACK'); } catch { /* connection gone: the server rolls back */ }
      const after = await look(ro);
      const same = !Object.keys(C.diffRows(now.rows, after.rows).tables).length;
      out(`[!!] ${label} failed: ${e.message}${e.code ? ` [SQLSTATE ${e.code}]` : ''}`);
      if (label === 'first application') {
        const schemaSame = C.checkSchemaState(after.schema, 'absent', expectedSchema).length === 0;
        await stop(`the migration is one transaction. Re-read: schema ${schemaSame ? 'unchanged' : 'CHANGED'}, data ${same ? 'unchanged' : 'CHANGED'}. Nothing was repaired.`);
      }
      await stop(`the second application failed; the first one stays applied. Data ${same ? 'unchanged' : 'CHANGED'}. Nothing was repaired.`);
    }
  };
  const prove = async (after, label) => {
    await gate(C.checkSchemaState(after.schema, 'present', expectedSchema), `${label}: schema is exactly the reviewed schema with the migration`);
    const additive = C.checkAdditive(now.schema, after.schema);
    await gate(additive.problems, `${label}: additive only (${additive.added} new objects, none removed or changed)`);
    await gate(C.checkBusinessIdentical(C.diffRows(now.rows, after.rows)), `${label}: every pre-existing table has the same rows`);
    const missing = C.INV11_TABLES.filter((t) => !after.rows.tables[t]);
    await gate(missing.length || inv11RowCount(after.rows) ? [`${missing.length} table(s) missing, ${inv11RowCount(after.rows)} row(s) present`] : [], `${label}: ${C.INV11_TABLES.length} new tables, all empty`);
  };

  await runMigration('first application');
  out('[OK] migration applied');
  const first = await look(ro);
  await prove(first, 'after the first application');
  await runMigration('second application');
  const second = await look(ro);
  await prove(second, 'after the second application');
  await gate(JSON.stringify(first.schema) === JSON.stringify(second.schema) ? [] : ['the schema snapshot differs'], 'second application is a no-op');
  const file = save('post_migration', { kind: 'post-migration', stamp, targetId: C.targetId(TARGET), migrationSha256: C.MIGRATION_SHA256, tables: second.rows.tables });
  out(`\nAPPLY PASS. Only the reviewed migration was written. Compare later with: --unchanged-since "${file}"`);
  return finish(0);
})().catch(async (e) => { await stop(`unexpected error: ${T.redact(e.message, TARGET)}`, 1); });
