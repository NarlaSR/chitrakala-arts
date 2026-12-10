'use strict';
// ARCH-INV-11 production release: the decisions of run_inv11_production.js as pure functions (no database client, no network,
// no file access), unit-tested by server/tests/arch_inv11_production_runner.test.js. Every check returns a list of problems;
// an empty list means "safe to continue". Schema and migration checks are the staging ones (version-tolerant comparison).
const path = require('node:path');
const S = require(path.join(__dirname, '..', 'staging', 'inv11StagingChecks'));

const PRODUCTION_MAJOR = '17';
const STAGING_MAJOR = '18';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REDIRECTING_ENV = ['DATABASE_URL', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS', 'PGSSLMODE', 'PGTARGETSESSIONATTRS', 'PGREQUIRESSL'];
const SCRATCH_RE = /^chitrakala_scratch_[a-z0-9_]+$/;
// Customers may send an inquiry while the runner works: such NEW rows are reported, never an existing row changed or removed.
const CUSTOMER_APPEND_TABLES = ['order_requests', 'order_request_items'];
const MAX_BACKUP_AGE_MINUTES = 240;
const DEFAULT_BACKUP_AGE_MINUTES = 120;
const BASELINE_KEYS = ['categories', 'settings', 'app_settings', 'users', 'image_storage_references', 'sequences'];

const lower = (s) => String(s || '').trim().toLowerCase();
const isPort = (p) => /^\d{1,5}$/.test(String(p || '')) && Number(p) > 0 && Number(p) < 65536;

function parseArgs(argv) {
  const flags = new Set(['verified-in-railway-production', 'remove-config', 'self-test-loopback']);
  const values = new Set(['production-host', 'production-port', 'production-db', 'production-major', 'staging-host', 'staging-port', 'staging-major',
    'config-file', 'expect-commit', 'expect-invoicing', 'backup-results', 'max-backup-age-minutes']);
  const o = { mode: argv[0] };
  const problems = [];
  if (!['apply', 'verify'].includes(o.mode)) problems.push('the first argument must be "apply" or "verify"');
  for (let i = 1; i < argv.length; i += 1) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : null;
    if (name && flags.has(name)) o[name] = true;
    else if (name && values.has(name) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) { o[name] = argv[i + 1]; i += 1; }
    else problems.push(`unknown or incomplete argument number ${i + 1}`); // the text is not echoed: it could be a secret
  }
  return { options: o, problems };
}

function checkExpectations(o) {
  const p = [];
  if (!o['production-host']) p.push('--production-host is required');
  if (!isPort(o['production-port'])) p.push('--production-port must be a port number');
  if (!o['production-db']) p.push('--production-db is required');
  if (o['production-major'] !== PRODUCTION_MAJOR) p.push(`--production-major must be ${PRODUCTION_MAJOR}`);
  if (!o['staging-host']) p.push('--staging-host is required (the endpoint that must be refused)');
  if (!isPort(o['staging-port'])) p.push('--staging-port must be a port number');
  if (o['staging-major'] !== STAGING_MAJOR) p.push(`--staging-major must be ${STAGING_MAJOR}`);
  if (p.length) return p;
  if (lower(o['production-host']) === lower(o['staging-host']) && String(o['production-port']) === String(o['staging-port'])) p.push('the stated production endpoint is the stated staging endpoint');
  const self = Boolean(o['self-test-loopback']);
  if (self) {
    if (!LOOPBACK.has(lower(o['production-host']))) p.push('the loopback self-test needs a loopback host');
    if (!SCRATCH_RE.test(String(o['production-db']))) p.push('the loopback self-test needs a chitrakala_scratch_* database');
  } else {
    if (LOOPBACK.has(lower(o['production-host']))) p.push('the stated production host is a local address');
    if (!o['verified-in-railway-production']) p.push('--verified-in-railway-production is required: the owner confirms in Railway that the endpoint is the PRODUCTION database');
    if (!/^[0-9a-f]{40}$/.test(o['expect-commit'] || '')) p.push('--expect-commit (the full commit the production API must report right now) is required');
  }
  if (o.mode === 'apply') {
    if (!o['backup-results']) p.push('apply needs --backup-results (a fresh backup whose restore proof passed)');
    if (o['expect-invoicing']) p.push('apply takes no --expect-invoicing (it requires the unmigrated database)');
  } else if (o.mode === 'verify') {
    if (!['absent', 'present'].includes(o['expect-invoicing'])) p.push('verify needs --expect-invoicing absent|present');
    if (o['expect-invoicing'] === 'absent' && !o['backup-results']) p.push('verify --expect-invoicing absent needs --backup-results (the pre-release gate)');
  }
  const age = o['max-backup-age-minutes'];
  if (age !== undefined && !(/^\d+$/.test(age) && Number(age) >= 1 && Number(age) <= MAX_BACKUP_AGE_MINUTES)) p.push(`--max-backup-age-minutes must be 1..${MAX_BACKUP_AGE_MINUTES}`);
  return p;
}

const checkProcessEnvironment = (env) => {
  const set = REDIRECTING_ENV.filter((k) => env && env[k] !== undefined && String(env[k]).trim() !== '');
  return set.length ? [`the environment sets ${set.join(', ')}; unset them so that only the configuration file decides the target`] : [];
};

// `parsed` is the dotenv-parsed configuration file.
function checkConfig(parsed, o) {
  const p = [];
  const keys = Object.keys(parsed || {});
  if (!keys.includes('DATABASE_URL')) return { problems: ['the configuration file has no DATABASE_URL'], target: null };
  if (keys.length > 1) p.push('the configuration file must contain only DATABASE_URL; an ambiguous file is refused');
  const raw = String(parsed.DATABASE_URL || '').trim();
  let u;
  try { u = new URL(raw); } catch { return { problems: [...p, 'DATABASE_URL is not a valid URL'], target: null }; }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) p.push('DATABASE_URL is not a PostgreSQL URL');
  const host = lower(u.hostname);
  if (raw.includes(',')) p.push('DATABASE_URL names more than one host');
  if (!u.port) p.push('DATABASE_URL has no explicit port (the endpoint is identified by host AND port)');
  if (!u.username || !u.password) p.push('DATABASE_URL has no user or no password');
  const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!db || db.includes('/')) p.push('DATABASE_URL has no single database name');
  for (const [k, v] of u.searchParams) {
    if (k === 'sslmode' && ['require', 'verify-ca', 'verify-full'].includes(v)) continue;
    p.push(`DATABASE_URL has the parameter "${k}", which can redirect or alter the connection; refused`);
  }
  if (host === lower(o['staging-host']) && u.port === String(o['staging-port'])) p.push('DATABASE_URL is the STAGING endpoint');
  else if (host === lower(o['staging-host'])) p.push('DATABASE_URL uses the staging host name; refused even on another port');
  if (LOOPBACK.has(host) && !o['self-test-loopback']) p.push('DATABASE_URL is a local database, not production');
  if (host && host !== lower(o['production-host'])) p.push('DATABASE_URL host is not the stated production host');
  if (u.port && u.port !== String(o['production-port'])) p.push('DATABASE_URL port is not the stated production port');
  if (db && db !== o['production-db']) p.push('DATABASE_URL database is not the stated production database');
  if (p.length) return { problems: p, target: null };
  return { problems: [], target: { host, port: u.port, database: db, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } };
}

// info: { database, readOnly, writeRefused, versionNum }
function checkServer(info, o) {
  const p = [];
  if (!info) return ['no server information'];
  if (info.database !== o['production-db']) p.push('the server reports a different database than the stated production database');
  if (info.readOnly !== 'on') p.push('the session is not read-only');
  if (info.writeRefused !== true) p.push('a write probe was not refused by the server');
  const major = Math.floor(Number(info.versionNum) / 10000);
  if (!Number.isFinite(major) || major <= 0) p.push('the server version could not be read');
  else if (!o['self-test-loopback'] && String(major) !== PRODUCTION_MAJOR) p.push(`the server runs PostgreSQL ${major}, not the production major ${PRODUCTION_MAJOR}`);
  return p;
}

// corro: the identity_corroboration row; api: { checked, ids, missingInDatabase }
function checkContent(corro, api, o) {
  const p = [];
  if (!corro) return ['no content corroboration'];
  if (!corro.about_image_is_production_host) p.push('the About image does not point at the production backend host');
  if (Number(corro.staging_test_shipments) !== 0) p.push('staging test shipments (STAG-*) are present: this looks like staging');
  if (Number(corro.gate3b_test_records) !== 0) p.push('GATE3B-TEST records are present: this does not look like production');
  if (!(Number(corro.artworks) > 0) || !(Number(corro.order_requests) > 0)) p.push('the database holds no artworks or no order requests: this does not look like production');
  if (!o['self-test-loopback']) {
    if (!api || api.checked !== true) p.push('the production API was not checked against this database');
    else if (!Array.isArray(api.ids) || !api.ids.length) p.push('the production API served no artworks, so it cannot corroborate this database');
    else if ((api.missingInDatabase || []).length) p.push(`${api.missingInDatabase.length} artwork(s) served by the production API are not in this database`);
  }
  return p;
}

// results: the production backup results file; now: Date. Whether the dump file is intact is checked by the runner (file access).
function checkBackupResults(results, now, maxAgeMinutes) {
  const p = [];
  if (!results || typeof results !== 'object') return ['the backup results cannot be read'];
  if (results.verdict !== 'PASS' || (results.restoreDifferences || []).length) p.push('the backup results do not record a PASSED restore verification');
  if (!results.schemaVersionTolerant || results.schemaVersionTolerant.missing || results.schemaVersionTolerant.extra || results.schemaVersionTolerant.changed) p.push('the backup results do not record a version-tolerant schema comparison with no difference (take the backup with the current tooling)');
  if (!/^17\./.test(String(results.serverVersion || ''))) p.push('the backup was not taken from a PostgreSQL 17 server');
  if (!/^[0-9a-f]{64}$/.test(results.sha256 || '') || !results.backup) p.push('the backup results name no archive and checksum');
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)$/.exec(String(results.stamp || ''));
  if (!m) p.push('the backup results have no readable time stamp');
  else {
    const taken = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    const age = (now.getTime() - taken) / 60000;
    if (age < -2) p.push('the backup time stamp is in the future');
    else if (age > maxAgeMinutes) p.push(`the backup is ${Math.round(age)} minutes old; a backup no older than ${maxAgeMinutes} minutes is required immediately before the release`);
  }
  return p;
}

// live and backup are baselines: { counts, fingerprint, categories, settings, app_settings, users, image_storage_references, sequences }
function checkLiveMatchesBackup(live, backup) {
  const p = [];
  if (JSON.stringify(live.counts) !== JSON.stringify(backup.counts)) {
    p.push(`row counts differ from the backup in: ${Object.keys(backup.counts).filter((t) => live.counts[t] !== backup.counts[t]).join(', ') || 'the set of tables'}`);
  }
  if (JSON.stringify(live.fingerprint) !== JSON.stringify(backup.fingerprint)) {
    const l = new Set(live.fingerprint);
    p.push(`${backup.fingerprint.filter((x) => !l.has(x)).length} preservation fingerprint(s) differ from the backup`);
  }
  for (const k of BASELINE_KEYS) if (live[k] !== backup[k]) p.push(`${k} differs from the backup`);
  return p;
}

// After a migration: no existing row of any table changed or disappeared, no table disappeared, and only customer inquiries
// may have been appended (reported); the ARCH-INV-11 tables are judged separately.
function checkPostMigrationData(diff) {
  const p = [];
  const appended = {};
  if (diff.missingTables.length) p.push(`table(s) disappeared: ${diff.missingTables.join(', ')}`);
  for (const [t, d] of Object.entries(diff.tables)) {
    if (S.INV11_TABLES.includes(t)) continue;
    if (d.changed.length) p.push(`${t}: ${d.changed.length} existing row(s) changed`);
    if (d.removed.length) p.push(`${t}: ${d.removed.length} existing row(s) removed`);
    if (d.added.length) {
      if (CUSTOMER_APPEND_TABLES.includes(t)) appended[t] = d.added.length;
      else p.push(`${t}: ${d.added.length} row(s) added`);
    }
  }
  return { problems: p, appended };
}

module.exports = {
  PRODUCTION_MAJOR, STAGING_MAJOR, DEFAULT_BACKUP_AGE_MINUTES, MAX_BACKUP_AGE_MINUTES, CUSTOMER_APPEND_TABLES, BASELINE_KEYS,
  parseArgs, checkExpectations, checkProcessEnvironment, checkConfig, checkServer, checkContent, checkBackupResults, checkLiveMatchesBackup, checkPostMigrationData,
  // staging checks reused unchanged
  INV11_TABLES: S.INV11_TABLES, MIGRATION_FILE: S.MIGRATION_FILE, MIGRATION_SHA256: S.MIGRATION_SHA256, DRAFT_VOID_FILE: S.DRAFT_VOID_FILE, DRAFT_VOID_SHA256: S.DRAFT_VOID_SHA256,
  checkMigrationFile: S.checkMigrationFile, checkSchemaState: S.checkSchemaState, checkAdditive: S.checkAdditive, checkDraftVoidChange: S.checkDraftVoidChange,
  diffRows: S.diffRows, targetId: S.targetId, lfSha256: S.lfSha256,
};
