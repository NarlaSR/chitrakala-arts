'use strict';
// ARCH-CICD-01 Phase 2: the single rule for which PostgreSQL database a backend test (or the CI schema builder) may use.
//
// A test database is accepted only when ALL of the following hold:
//   1. it is given explicitly in DATABASE_URL (postgres:// or postgresql://);
//   2. its host is this machine (127.0.0.1, localhost or ::1) and there is exactly one host;
//   3. its name is chitrakala_scratch_<lowercase letters, digits and _> (chitrakala_dev, postgres, railway, templates and
//      every other name are refused);
//   4. the URL carries no query parameters except sslmode=disable (libpq-style parameters such as ?host= could silently
//      redirect the connection);
//   5. no PGHOST / PGHOSTADDR / PGDATABASE / PGSERVICE / PGSERVICEFILE variable is set (they could change where a client
//      connects).
// The reasons never contain the URL, host name, user or password, so they are safe to print in CI logs.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const SCRATCH = /^chitrakala_scratch_[a-z0-9_]+$/;
const REDIRECTING_PG_ENV = ['PGHOST', 'PGHOSTADDR', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE'];

function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK.has(host.toLowerCase());
}

function isScratchDatabaseName(name) {
  return typeof name === 'string' && SCRATCH.test(name);
}

// Returns null when the target is acceptable, otherwise a short reason (no URL, host, user or password in it).
function checkDatabaseTarget(rawUrl, { env = process.env } = {}) {
  if (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === '') return 'DATABASE_URL is not set';
  for (const k of REDIRECTING_PG_ENV) if (env[k] !== undefined) return `the environment variable ${k} is set (it could redirect the connection)`;
  let u;
  try { u = new URL(String(rawUrl)); } catch { return 'DATABASE_URL is not a valid URL'; }
  if (!['postgres:', 'postgresql:'].includes(u.protocol)) return 'DATABASE_URL is not a postgres:// or postgresql:// URL';
  if (String(rawUrl).includes(',')) return 'DATABASE_URL lists more than one host';
  if (!isLoopbackHost(u.hostname)) return 'the database host is not a loopback address (only a database on this machine is allowed)';
  for (const [k, v] of u.searchParams) {
    if (!(k === 'sslmode' && v === 'disable')) return `DATABASE_URL has the query parameter "${k}" (only sslmode=disable is allowed)`;
  }
  let name;
  try { name = decodeURIComponent(u.pathname.replace(/^\//, '')); } catch { return 'the database name is not valid'; }
  if (!isScratchDatabaseName(name)) return 'the database is not a chitrakala_scratch_* database (development, staging, production and other databases are refused)';
  return null;
}

class UnsafeTestDatabaseError extends Error {
  constructor(reason) {
    super(`Refusing to run against this database: ${reason}. Backend database tests run only against a disposable ` +
      'loopback database named chitrakala_scratch_* (see .github/ci/db/README.md).');
    this.code = 'UNSAFE_TEST_DATABASE';
  }
}

// Throws (fail closed) unless DATABASE_URL is an acceptable disposable test database. Returns the database name.
function assertScratchDatabase(rawUrl = process.env.DATABASE_URL, opts) {
  const reason = checkDatabaseTarget(rawUrl, opts);
  if (reason) throw new UnsafeTestDatabaseError(reason);
  return decodeURIComponent(new URL(rawUrl).pathname.slice(1));
}

module.exports = { checkDatabaseTarget, assertScratchDatabase, isLoopbackHost, isScratchDatabaseName, UnsafeTestDatabaseError, REDIRECTING_PG_ENV };
