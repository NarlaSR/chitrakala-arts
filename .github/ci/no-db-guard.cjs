'use strict';
// ARCH-CICD-01 Phase 1: loaded with NODE_OPTIONS=--require for the database-free backend suites (and every process they spawn).
// It proves those suites need no database or network. Any of the following makes the test fail:
//   - loading a PostgreSQL client module (pg, pg-pool, pg-native, postgres);
//   - opening a TCP connection to any host (UNIX sockets and pipes, which the test runner uses, are still allowed);
//   - a DATABASE_URL or PG* connection variable in the environment.
const Module = require('node:module');
const net = require('node:net');

const BLOCKED_MODULES = new Set(['pg', 'pg-pool', 'pg-native', 'postgres']);
const fail = (what) => { const e = new Error(`[no-db-guard] ${what} is not allowed in the database-free CI suites.`); e.code = 'CI_NO_DB_GUARD'; throw e; };

for (const k of ['DATABASE_URL', 'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'PGSERVICE']) {
  if (process.env[k] !== undefined) fail(`the environment variable ${k}`);
}

const originalLoad = Module._load;
Module._load = function guardedLoad(request, parent, isMain) {
  if (BLOCKED_MODULES.has(request) || [...BLOCKED_MODULES].some((m) => request.startsWith(m + '/'))) fail(`loading "${request}"`);
  return originalLoad.apply(this, arguments);
};

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const opts = args[0];
  const isPath = (typeof opts === 'string' && Number.isNaN(Number(opts))) || (opts && typeof opts === 'object' && !Array.isArray(opts) && typeof opts.path === 'string');
  if (!isPath) fail('opening a TCP connection');
  return originalConnect.apply(this, args);
};
