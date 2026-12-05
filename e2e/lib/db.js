'use strict';
// Direct database access for fixtures and verification. Refuses anything that is not a loopback chitrakala_scratch_* database.
// Tests that change data call requireDisposable(): they never run against the manual retest environment.
const path = require('node:path');
const SERVER = path.join(__dirname, '..', '..', 'server');
require(path.join(SERVER, 'node_modules', 'dotenv')).config({ path: path.join(SERVER, '.env'), quiet: true });
const { Pool } = require(path.join(SERVER, 'node_modules', 'pg'));
const { CFG } = require('./env');

function connect() {
  if (CFG.name === 'staging') {
    const cfg = require(path.join(SERVER, 'node_modules', 'dotenv')).parse(require('node:fs').readFileSync(process.env.E2E_STAGING_CONFIG));
    const su = new URL(cfg.DATABASE_URL);
    if (su.hostname !== process.env.E2E_EXPECT_HOST || su.pathname.slice(1) !== (process.env.E2E_EXPECT_DB || 'railway') || su.hostname === process.env.E2E_DENY_HOST) throw new Error('refusing: not the verified staging target');
    return new Pool({ connectionString: cfg.DATABASE_URL, ...(['localhost','127.0.0.1'].includes(su.hostname) ? {} : { ssl: { rejectUnauthorized: false } }) });
  }
  const u = new URL(process.env.DATABASE_URL);
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname)) throw new Error('refusing: PostgreSQL host is not loopback');
  if (!/^chitrakala_scratch_[a-z0-9_]+$/.test(CFG.db)) throw new Error('refusing: not a scratch database');
  u.pathname = '/' + CFG.db;
  // the same rule as the backend suites (ARCH-CICD-01 Phase 2): loopback, chitrakala_scratch_*, no redirecting parameters
  require(path.join(SERVER, 'tests', 'helpers', 'dbTargetSafety.js')).assertScratchDatabase(u.toString());
  return new Pool({ connectionString: u.toString() });
}
const requireDisposable = () => {
  if (CFG.name === 'retest') throw new Error('This test changes data: run it with E2E_PROFILE=e2e, not against the manual retest environment.');
};
module.exports = { connect, requireDisposable };
