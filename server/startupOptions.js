'use strict';
// Startup options parsed from the environment. Pure (no I/O, no database access) so it can be unit-tested
// without starting the server.

// SKIP_DB_INIT is an explicit, opt-in switch for controlled validation runs. It is deliberately strict and
// fails closed (case-insensitive, surrounding whitespace ignored):
//   - absent / empty / whitespace-only -> normal startup (initialization runs)
//   - "false"                          -> normal startup
//   - "true"                           -> skip database initialization and default-admin setup
//   - any other non-empty value        -> THROWS, so startup stops before any database work or listening.
//                                         A mistyped value must never silently run (or skip) initialization.
// It does not depend on NODE_ENV and it does not make the database connection read-only.
// The error message never includes the value itself (it could be a mis-pasted secret).
function evaluateSkipDbInit(env) {
  const raw = env && env.SKIP_DB_INIT;
  if (raw === undefined || raw === null) return { skip: false };
  const v = String(raw).trim().toLowerCase();
  if (v === '' || v === 'false') return { skip: false };
  if (v === 'true') return { skip: true };
  const err = new Error(
    'Invalid SKIP_DB_INIT value (' + String(raw).trim().length + ' characters). ' +
    'Allowed values: unset/empty, "false" (normal startup) or "true" (skip database initialization). ' +
    'Refusing to start.'
  );
  err.code = 'INVALID_SKIP_DB_INIT';
  throw err;
}

module.exports = { evaluateSkipDbInit };
