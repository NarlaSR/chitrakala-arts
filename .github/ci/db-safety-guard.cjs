'use strict';
// ARCH-CICD-01 Phase 2: loaded with NODE_OPTIONS=--require for the database test suites (and every Node process the test
// runner starts for them). It enforces the rule in server/tests/helpers/dbTargetSafety.js at three points:
//   1. at start-up: DATABASE_URL must name a loopback chitrakala_scratch_* database, with no redirecting PG* variable;
//   2. on every PostgreSQL client connection (pg Client.connect): the host and database the client actually resolved must
//      pass the same rule (this catches a Pool built from some other connection string or from PG* defaults);
//   3. on every TCP connection: only loopback addresses are allowed (no hosted database, no external service).
// Any violation throws, so the suite fails; nothing is skipped. Messages never contain URLs, hosts, users or passwords.
const Module = require('node:module');
const net = require('node:net');
const path = require('node:path');

const safety = require(path.join(__dirname, '..', '..', 'server', 'tests', 'helpers', 'dbTargetSafety.js'));

const fail = (what) => { const e = new Error(`[db-safety-guard] ${what}`); e.code = 'CI_DB_SAFETY_GUARD'; throw e; };

const startupReason = safety.checkDatabaseTarget(process.env.DATABASE_URL);
if (startupReason) fail(`refused at start-up: ${startupReason}.`);

function guardClient(Client) {
  if (!Client || !Client.prototype || Client.prototype.__ciDbSafetyGuarded) return;
  const originalConnect = Client.prototype.connect;
  Client.prototype.connect = function guardedConnect(...args) {
    const host = this.host; const database = this.database;
    let reason = null;
    if (!safety.isLoopbackHost(host)) reason = 'a PostgreSQL connection to a non-loopback host was attempted';
    else if (!safety.isScratchDatabaseName(database)) reason = 'a PostgreSQL connection to a database that is not chitrakala_scratch_* was attempted';
    if (reason) {
      const e = new Error(`[db-safety-guard] ${reason}.`); e.code = 'CI_DB_SAFETY_GUARD';
      const cb = args.find((a) => typeof a === 'function');
      if (cb) { process.nextTick(cb, e); return undefined; }
      return Promise.reject(e);
    }
    return originalConnect.apply(this, args);
  };
  Object.defineProperty(Client.prototype, '__ciDbSafetyGuarded', { value: true });
}

const originalLoad = Module._load;
Module._load = function guardedLoad(request, parent, isMain) {
  if (request === 'pg-native' || request.startsWith('pg-native/')) fail('loading pg-native is not allowed in the database CI suites.');
  const exported = originalLoad.apply(this, arguments);
  // node-postgres, however it is required (by name or by path): it exports Client, Pool and types.
  if (exported && typeof exported.Client === 'function' && typeof exported.Pool === 'function' && exported.types) guardClient(exported.Client);
  return exported;
};

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0]; // internal normalized form
  if (typeof opts === 'string' && Number.isNaN(Number(opts))) return originalConnect.apply(this, args); // pipe / UNIX socket path
  if (opts && typeof opts === 'object' && typeof opts.path === 'string') return originalConnect.apply(this, args);
  let host;
  if (opts && typeof opts === 'object') host = opts.host;
  else host = typeof args[1] === 'string' ? args[1] : undefined;
  if (host === undefined || host === null || host === '') host = 'localhost'; // Node's default
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = safety.isLoopbackHost(h) || (net.isIPv4(h) && h.startsWith('127.')) || h === '::ffff:127.0.0.1';
  if (!loopback) fail('a TCP connection to a non-loopback host was attempted.');
  return originalConnect.apply(this, args);
};
