'use strict';
// ARCH-CICD-01 Phase 3, step S2: is this connection configuration the Railway STAGING database, and nothing else?
//
// Pure functions (no database client, no network, no file access), used by run_staging_backup.js and unit-tested by
// server/tests/cicd04_staging_backup_target.test.js. Every function returns a list of problems; an empty list means
// "safe to continue". The runner stops on the first non-empty list. Nothing here returns or echoes a password, and
// problem messages name hosts only by role ("the production endpoint"), never by value.
//
// Three independent layers must all agree before a backup is taken:
//   1. configuration: exactly one DATABASE_URL, pointing at the stated staging endpoint and database, not at the stated
//      production endpoint, not local (unless the loopback self-test is requested), no redirecting parameters, and no
//      PG* / DATABASE_URL variables in the process environment that could redirect a client;
//   2. server: the stated database, a read-only session that refuses a write, and the stated staging major version
//      (staging and production run different PostgreSQL majors, so the version is itself a discriminator);
//   3. content: synthetic staging test records that never exist in production are present, and every artwork the
//      staging API serves exists in this database.

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ALLOWED_KEYS = new Set(['DATABASE_URL']);
const REDIRECTING_ENV = ['DATABASE_URL', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE',
  'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS', 'PGSSLMODE', 'PGTARGETSESSIONATTRS', 'PGREQUIRESSL'];
const SCRATCH_RE = /^chitrakala_scratch_[a-z0-9_]+$/;

const isPort = (p) => /^\d{1,5}$/.test(String(p || '')) && Number(p) > 0 && Number(p) < 65536;
const lower = (s) => String(s || '').trim().toLowerCase();

// The command-line expectations themselves must be complete and consistent.
function checkExpectations(e) {
  const p = [];
  if (!e || typeof e !== 'object') return ['no expectations were given'];
  if (!e.stagingHost) p.push('--staging-host is required');
  if (!isPort(e.stagingPort)) p.push('--staging-port must be a port number');
  if (!e.stagingDb) p.push('--staging-db is required');
  if (!/^\d{2}$/.test(String(e.stagingMajor || ''))) p.push('--staging-major must be a PostgreSQL major version (e.g. 18)');
  if (!e.productionHost) p.push('--production-host is required (the endpoint that must be refused)');
  if (!isPort(e.productionPort)) p.push('--production-port must be a port number');
  if (!/^\d{2}$/.test(String(e.productionMajor || ''))) p.push('--production-major must be a PostgreSQL major version (e.g. 17)');
  if (p.length) return p;
  if (lower(e.stagingHost) === lower(e.productionHost) && String(e.stagingPort) === String(e.productionPort)) {
    p.push('the stated staging endpoint is the stated production endpoint');
  }
  if (String(e.stagingMajor) === String(e.productionMajor)) {
    p.push('staging and production are stated to run the same PostgreSQL major version, so the version cannot tell them apart; stop and re-check');
  }
  if (!e.selfTestLoopback && LOOPBACK.has(lower(e.stagingHost))) p.push('the stated staging host is a local address');
  if (e.selfTestLoopback && !LOOPBACK.has(lower(e.stagingHost))) p.push('the loopback self-test needs a loopback staging host');
  if (e.selfTestLoopback && !SCRATCH_RE.test(String(e.stagingDb))) p.push('the loopback self-test needs a chitrakala_scratch_* database');
  return p;
}

// Variables a PostgreSQL client could silently use instead of (or on top of) the configuration file.
function checkProcessEnvironment(env) {
  const set = REDIRECTING_ENV.filter((k) => env && env[k] !== undefined && String(env[k]).trim() !== '');
  return set.length ? [`the environment sets ${set.join(', ')}; unset them so that only the configuration file decides the target`] : [];
}

// `parsed` is the dotenv-parsed configuration file. Returns { problems, target } where target holds the connection
// parts only when there are no problems.
function checkConfig(parsed, e) {
  const p = [];
  const keys = Object.keys(parsed || {});
  if (!keys.includes('DATABASE_URL')) return { problems: ['the configuration file has no DATABASE_URL'], target: null };
  const extra = keys.filter((k) => !ALLOWED_KEYS.has(k));
  if (extra.length) p.push(`the configuration file must contain only DATABASE_URL (it also sets ${extra.length} other key${extra.length > 1 ? 's' : ''}); an ambiguous file is refused`);
  const raw = String(parsed.DATABASE_URL || '').trim();
  let u;
  try { u = new URL(raw); } catch { return { problems: [...p, 'DATABASE_URL is not a valid URL'], target: null }; }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) p.push('DATABASE_URL is not a PostgreSQL URL');
  const host = lower(u.hostname);
  if (!host) p.push('DATABASE_URL has no host');
  if (raw.includes(',')) p.push('DATABASE_URL names more than one host');
  if (!u.port) p.push('DATABASE_URL has no explicit port (the staging endpoint is identified by host AND port)');
  if (!u.username || !u.password) p.push('DATABASE_URL has no user or no password');
  const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  if (!db || db.includes('/')) p.push('DATABASE_URL has no single database name');
  for (const [k, v] of u.searchParams) {
    if (k === 'sslmode' && ['require', 'verify-ca', 'verify-full'].includes(v)) continue;
    p.push(`DATABASE_URL has the parameter "${k}", which can redirect or alter the connection; refused`);
  }
  if (host === lower(e.productionHost) && u.port === String(e.productionPort)) p.push('DATABASE_URL is the PRODUCTION endpoint');
  else if (host === lower(e.productionHost)) p.push('DATABASE_URL uses the production host name; refused even on another port');
  if (LOOPBACK.has(host) && !e.selfTestLoopback) p.push('DATABASE_URL is a local database, not staging');
  if (host && host !== lower(e.stagingHost)) p.push('DATABASE_URL host is not the stated staging host');
  if (u.port && u.port !== String(e.stagingPort)) p.push('DATABASE_URL port is not the stated staging port');
  if (db && db !== e.stagingDb) p.push('DATABASE_URL database is not the stated staging database');
  if (p.length) return { problems: p, target: null };
  return { problems: [], target: { host, port: u.port, database: db, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) } };
}

// `info`: { database, readOnly ('on'|'off'), writeRefused (bool), versionNum (server_version_num as a string) }
function checkServer(info, e) {
  const p = [];
  if (!info) return ['no server information'];
  if (info.database !== e.stagingDb) p.push('the server reports a different database than the stated staging database');
  if (info.readOnly !== 'on') p.push('the session is not read-only');
  if (info.writeRefused !== true) p.push('a write probe was not refused by the server');
  const major = Math.floor(Number(info.versionNum) / 10000);
  if (!Number.isFinite(major) || major <= 0) p.push('the server version could not be read');
  else if (String(major) === String(e.productionMajor)) p.push(`the server runs PostgreSQL ${major}, the PRODUCTION major version`);
  else if (String(major) !== String(e.stagingMajor)) p.push(`the server runs PostgreSQL ${major}, not the stated staging major ${e.stagingMajor}`);
  return p;
}

// `markers`: { stagingTestShipments, gate3bTestRecords } counted inside the backup snapshot.
// `api`: { checked (bool), ids (array of artwork ids served by the staging API), missingInDatabase (array) }
function checkContent(markers, api, e) {
  const p = [];
  const stag = Number(markers && markers.stagingTestShipments) || 0;
  const g3b = Number(markers && markers.gate3bTestRecords) || 0;
  if (stag + g3b === 0) p.push('no staging-only synthetic records (STAG-* shipments or GATE3B-TEST records) were found: this database cannot be confirmed as staging');
  if (!e.selfTestLoopback) {
    if (!api || api.checked !== true) p.push('the staging API was not checked against this database');
    else if (!Array.isArray(api.ids) || api.ids.length === 0) p.push('the staging API served no artworks, so it cannot corroborate this database');
    else if ((api.missingInDatabase || []).length) p.push(`${api.missingInDatabase.length} artwork(s) served by the staging API are not in this database: it is not the staging database`);
  }
  return p;
}

// Replace every part of the connection that could identify or open it.
function redact(text, target) {
  let s = String(text == null ? '' : text).replace(/postgres(ql)?:\/\/\S+/gi, '<redacted-url>');
  if (!target) return s;
  const parts = [target.password, encodeURIComponent(target.password || ''), target.user, target.host].filter((x) => x && String(x).length >= 3);
  for (const x of parts.sort((a, b) => String(b).length - String(a).length)) s = s.split(String(x)).join('<redacted>');
  if (target.port) s = s.replace(new RegExp(`\\b${target.port}\\b`, 'g'), '<port>');
  return s;
}

module.exports = { checkExpectations, checkProcessEnvironment, checkConfig, checkServer, checkContent, redact, REDIRECTING_ENV, SCRATCH_RE };
