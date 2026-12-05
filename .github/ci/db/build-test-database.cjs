'use strict';
// ARCH-CICD-01 Phase 2: build a disposable test database from repository files only.
//
//   node .github/ci/db/build-test-database.cjs --profile current|pre_inv10 [--manifest <schema-build.json>]
//   node .github/ci/db/build-test-database.cjs --drop
//
// DATABASE_URL names the database to (re)create. It must pass server/tests/helpers/dbTargetSafety.js: a loopback
// chitrakala_scratch_* database. The builder connects to the server's maintenance database only to DROP and CREATE that
// one scratch database, then:
//   1. runs server/db.js initializeDatabase() (the base tables the application creates at start-up);
//   2. applies the profile's schema migrations from schema-build.json in order, each file in one round trip.
// The first error stops the build (exit 1) and names the file; later migrations are not applied. Nothing is skipped or
// ignored. Output never contains the URL, user or password.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SERVER = path.join(ROOT, 'server');
const safety = require(path.join(SERVER, 'tests', 'helpers', 'dbTargetSafety.js'));

const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const stop = (msg, code = 1) => { console.error(`SCHEMA BUILD FAILED: ${msg}`); process.exit(code); };

let dbName;
try { dbName = safety.assertScratchDatabase(process.env.DATABASE_URL); } catch (e) { stop(e.message, 3); }
// The PostgreSQL client is loaded only after the target passed the rule (an unsafe target is refused even where the
// server dependencies are not installed).
const { Client } = require(path.join(SERVER, 'node_modules', 'pg'));
const quoted = `"${dbName}"`; // safe: the name matched ^chitrakala_scratch_[a-z0-9_]+$

const maintenanceUrl = () => { const u = new URL(process.env.DATABASE_URL); u.pathname = '/postgres'; return u.toString(); };

async function recreate(drop) {
  const admin = new Client({ connectionString: maintenanceUrl() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${quoted} WITH (FORCE)`);
    if (!drop) await admin.query(`CREATE DATABASE ${quoted} TEMPLATE template0 ENCODING 'UTF8'`);
  } finally { await admin.end(); }
}

function loadPlan(profileName) {
  const manifestPath = path.resolve(arg('manifest') || path.join(__dirname, 'schema-build.json'));
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const profile = m.profiles && m.profiles[profileName];
  if (!profile) stop(`unknown profile "${profileName}" (known: ${Object.keys(m.profiles || {}).join(', ')})`, 2);
  const exclude = new Set(profile.exclude || []);
  for (const x of exclude) if (!m.schemaMigrations.some((s) => s.file === x)) stop(`profile ${profileName} excludes ${x}, which is not a schema migration`, 2);
  const files = m.schemaMigrations.filter((s) => !exclude.has(s.file)).map((s) => s.file);
  return { files, base: m.base !== false && m.base !== null };
}

async function main() {
  if (args.includes('--drop')) { await recreate(true); console.log(`Dropped the disposable database ${dbName}.`); return; }
  const profileName = arg('profile');
  if (!profileName) stop('--profile is required', 2);
  const plan = loadPlan(profileName);
  for (const f of plan.files) if (!fs.existsSync(path.resolve(ROOT, f))) stop(`migration file ${f} does not exist`, 2);

  await recreate(false);
  console.log(`Created the empty disposable database ${dbName}; profile "${profileName}".`);

  if (plan.base) {
    const { initializeDatabase, pool } = require(path.join(SERVER, 'db.js'));
    const log = console.log; console.log = () => {}; // initializeDatabase prints its own banner
    try { await initializeDatabase(); } catch (e) { console.log = log; stop(`base schema (server/db.js initializeDatabase): ${e.message}${e.code ? ` [${e.code}]` : ''}`); }
    finally { console.log = log; await pool.end(); }
    console.log('  applied  server/db.js initializeDatabase()');
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    for (const f of plan.files) {
      const sql = fs.readFileSync(path.resolve(ROOT, f), 'utf8');
      try {
        await client.query(sql);
      } catch (e) {
        stop(`${f}: ${e.message}${e.code ? ` [SQLSTATE ${e.code}]` : ''}. The build stopped here; no later migration was applied.`);
      }
      const tx = (await client.query('SELECT pg_current_xact_id_if_assigned() AS x, now() = statement_timestamp() AS idle')).rows[0];
      // Outside a transaction block now() equals the statement timestamp; inside one left open by the file it does not.
      if (tx.x !== null || tx.idle === false) stop(`${f} left a transaction open.`);
      console.log(`  applied  ${f}`);
    }
    const t = (await client.query("SELECT count(*)::int n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")).rows[0].n;
    const v = (await client.query('SHOW server_version')).rows[0].server_version;
    console.log(`SCHEMA BUILD PASS: ${dbName} has ${t} tables after the base schema and ${plan.files.length} migrations (PostgreSQL ${v}).`);
  } finally { await client.end(); }
}

main().catch((e) => stop(`${e.message}${e.code ? ` [${e.code}]` : ''}`));
