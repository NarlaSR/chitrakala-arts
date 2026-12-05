'use strict';
// ARCH-CICD-01 Phase 2: loaded with NODE_OPTIONS=--require for the database test suites and the schema builder. It enforces
// the rule in server/tests/helpers/dbTargetSafety.js (a loopback chitrakala_scratch_* database only) at four points:
//   1. at start-up: the process's database settings (DATABASE_URL and the PG* variables) must name a loopback
//      chitrakala_scratch_* database; a service file or a non-loopback PGHOST is refused;
//   2. on every PostgreSQL client connection (pg Client.connect): the host and database the client actually resolved -
//      from a connection string, a config object or PG* defaults - must pass the same rule;
//   3. on every TCP connection: only loopback addresses are allowed (no hosted database, no external service);
//   4. on every child process: only Node.js may be started, never through a shell, and the child always gets this guard
//      (it is put back into NODE_OPTIONS even when a test builds a minimal environment or clears NODE_OPTIONS). The child's
//      database settings are checked before it starts. Worker threads are refused (they would not carry the hooks).
// The only exception: the reviewed schema builder (.github/ci/db/build-test-database.cjs) may also connect to the
// loopback maintenance database "postgres", which it needs to create and drop the disposable database.
// Any violation throws, so the suite fails; nothing is skipped. Messages never contain URLs, hosts, users or passwords.
const Module = require('node:module');
const net = require('node:net');
const path = require('node:path');

const MARK = Symbol.for('chitrakala.ci.dbSafetyGuard');
if (global[MARK]) return; // already active in this process (loaded twice under different path spellings)
global[MARK] = true;

const safety = require(path.join(__dirname, '..', '..', 'server', 'tests', 'helpers', 'dbTargetSafety.js'));

const GUARD_FILE = __filename.replace(/\\/g, '/');
const BUILDER = path.join(__dirname, 'db', 'build-test-database.cjs');
const samePath = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const isBuilder = typeof process.argv[1] === 'string' && samePath(process.argv[1], BUILDER);

const guardError = (what) => { const e = new Error(`[db-safety-guard] ${what}`); e.code = 'CI_DB_SAFETY_GUARD'; return e; };
const fail = (what) => { throw guardError(what); };

// Returns null when the database settings in env are acceptable, otherwise a reason without any value in it.
function checkEnvTarget(env) {
  for (const k of ['PGSERVICE', 'PGSERVICEFILE']) if (env[k] !== undefined) return `the environment variable ${k} is set (a service file could point anywhere)`;
  for (const k of ['PGHOST', 'PGHOSTADDR']) {
    if (env[k] !== undefined && !String(env[k]).split(',').every((h) => safety.isLoopbackHost(h.trim()))) return `${k} is not a loopback address`;
  }
  if (env.PGDATABASE !== undefined && !safety.isScratchDatabaseName(env.PGDATABASE)) return 'PGDATABASE is not a chitrakala_scratch_* database';
  if (env.DATABASE_URL !== undefined) {
    const rest = { ...env }; for (const k of safety.REDIRECTING_PG_ENV) delete rest[k]; // checked above, one by one
    const reason = safety.checkDatabaseTarget(env.DATABASE_URL, { env: rest });
    if (reason) return reason;
  } else if (env.PGDATABASE === undefined) {
    return 'DATABASE_URL is not set (and no PGDATABASE names a test database)';
  }
  return null;
}

const startupReason = checkEnvTarget(process.env);
if (startupReason) fail(`refused at start-up: ${startupReason}.`);

// 2. PostgreSQL client connections
function guardClient(Client) {
  if (!Client || !Client.prototype || Client.prototype.__ciDbSafetyGuarded) return;
  const originalConnect = Client.prototype.connect;
  Client.prototype.connect = function guardedConnect(...args) {
    const host = this.host; const database = this.database;
    let reason = null;
    if (!safety.isLoopbackHost(host)) reason = 'a PostgreSQL connection to a non-loopback host was attempted';
    else if (!safety.isScratchDatabaseName(database) && !(isBuilder && database === 'postgres')) reason = 'a PostgreSQL connection to a database that is not chitrakala_scratch_* was attempted';
    if (reason) {
      const e = guardError(`${reason}.`);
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

// 3. TCP connections
const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0]; // internal normalized form
  if (typeof opts === 'string' && Number.isNaN(Number(opts))) return originalSocketConnect.apply(this, args); // pipe / UNIX socket path
  if (opts && typeof opts === 'object' && typeof opts.path === 'string') return originalSocketConnect.apply(this, args);
  let host;
  if (opts && typeof opts === 'object') host = opts.host;
  else host = typeof args[1] === 'string' ? args[1] : undefined;
  if (host === undefined || host === null || host === '') host = 'localhost'; // Node's default
  const h = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = safety.isLoopbackHost(h) || (net.isIPv4(h) && h.startsWith('127.')) || h === '::ffff:127.0.0.1';
  if (!loopback) fail('a TCP connection to a non-loopback host was attempted.');
  return originalSocketConnect.apply(this, args);
};

// 4. child processes
const childProcess = require('node:child_process');

function isNodeExecutable(file) {
  if (typeof file !== 'string' || file === '') return false;
  if (samePath(file, process.execPath)) return true;
  return ['node', 'node.exe'].includes(path.basename(file).toLowerCase());
}

function childEnv(env) {
  const e = { ...(env || process.env) };
  const opts = e.NODE_OPTIONS || '';
  if (!opts.replace(/\\/g, '/').includes(GUARD_FILE)) e.NODE_OPTIONS = `--require "${GUARD_FILE}"${opts ? ' ' + opts : ''}`;
  const reason = checkEnvTarget(e);
  if (reason) fail(`refused to start a child process: ${reason}.`);
  return e;
}

// Splits (file, [args], [options], ...rest) the way child_process does, guards the options and rebuilds the call.
function guardCall(name, original, { shellOnly = false, forkStyle = false } = {}) {
  return function guardedChildProcessCall(file, ...rest) {
    if (shellOnly) fail(`refused to start a child process: ${name}() runs a shell command, which cannot carry this guard.`);
    let args = []; let options; let tail = rest;
    if (Array.isArray(tail[0])) { args = tail[0]; tail = tail.slice(1); }
    if (tail[0] && typeof tail[0] === 'object') { options = tail[0]; tail = tail.slice(1); }
    options = { ...(options || {}) };
    if (options.shell) fail('refused to start a child process: a shell cannot carry this guard.');
    const executable = forkStyle ? (options.execPath || process.execPath) : file;
    if (!isNodeExecutable(executable)) fail('refused to start a child process: only Node.js processes (which inherit this guard) may be started by database tests.');
    options.env = childEnv(options.env);
    return original.call(this, file, args, options, ...tail);
  };
}

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) childProcess[name] = guardCall(name, childProcess[name]);
childProcess.fork = guardCall('fork', childProcess.fork, { forkStyle: true });
for (const name of ['exec', 'execSync']) childProcess[name] = guardCall(name, childProcess[name], { shellOnly: true });

const workerThreads = require('node:worker_threads');
workerThreads.Worker = class GuardedWorker {
  constructor() { fail('refused to start a worker thread: worker threads would not carry this guard.'); }
};
