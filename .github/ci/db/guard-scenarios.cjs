'use strict';
// ARCH-CICD-01 Phase 2: scenarios for the CI self-test (.github/ci/self-test.cjs). Each one runs in a process that has the
// database safety guard preloaded, tries to start a child process (or a worker) in a way that could escape the guard,
// and prints one line "RESULT <json>" describing what happened. No database is needed: every refusal happens before
// any network traffic. Inputs (synthetic values only): SELFTEST_PG (path of the pg module), SELFTEST_DEV_URL.
//
//   node --require .github/ci/db-safety-guard.cjs .github/ci/db/guard-scenarios.cjs <scenario>
const cp = require('node:child_process');

const MARK = "global[Symbol.for('chitrakala.ci.dbSafetyGuard')]";
const printMark = `process.stdout.write(String(Boolean(${MARK})))`;
const tcp = "require('node:net').connect(5432, '192.0.2.10').on('error', () => {})";
const pgDev = `const { Client } = require(${JSON.stringify(process.env.SELFTEST_PG || 'pg')});
new Client({ connectionString: ${JSON.stringify(process.env.SELFTEST_DEV_URL || '')} }).connect()
  .then(() => process.exit(0), (e) => { console.error(e.message); process.exit(7); });`;
// a hand-built environment like the ones the suites give the backend: no NODE_OPTIONS
const minimal = (extra = {}) => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: process.env.DATABASE_URL, ...extra });

const report = (o) => console.log('RESULT ' + JSON.stringify(o));
function attempt(fn) {
  try {
    const r = fn();
    if (typeof r === 'string') return { started: true, status: 0, stdout: r, guardMessage: false };
    return { started: true, status: r.status, stdout: String(r.stdout || ''), guardMessage: /db-safety-guard/.test(String(r.stderr || '')) };
  } catch (e) {
    return { started: false, code: e.code || null, message: String(e.message || '') };
  }
}
const nodeChild = (code, env, extra = {}) => cp.spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8', ...extra });

const scenarios = {
  'minimal-env': () => attempt(() => nodeChild(printMark, minimal())),
  'cleared-node-options': () => attempt(() => nodeChild(printMark, minimal({ NODE_OPTIONS: '' }))),
  'other-node-options': () => attempt(() => nodeChild(printMark, minimal({ NODE_OPTIONS: '--max-old-space-size=256' }))),
  'default-env': () => attempt(() => cp.spawnSync(process.execPath, ['-e', printMark], { encoding: 'utf8' })),
  'exec-file-sync': () => attempt(() => cp.execFileSync(process.execPath, ['-e', printMark], { env: minimal(), encoding: 'utf8' })),
  'child-tcp': () => attempt(() => nodeChild(tcp, minimal())),
  'child-pg-dev': () => attempt(() => nodeChild(pgDev, minimal())),
  'grandchild-tcp': () => attempt(() => nodeChild(`const r = require('node:child_process').spawnSync(process.execPath, ['-e', ${JSON.stringify(tcp)}],
    { env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DATABASE_URL: process.env.DATABASE_URL }, encoding: 'utf8' });
    process.stdout.write(String(r.status !== 0 && /db-safety-guard/.test(r.stderr)));`, minimal())),
  'child-dev-url': () => attempt(() => nodeChild(printMark, minimal({ DATABASE_URL: process.env.SELFTEST_DEV_URL }))),
  'child-no-target': () => attempt(() => nodeChild(printMark, { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot })),
  'child-pghost': () => attempt(() => nodeChild(printMark, minimal({ PGHOST: 'db.ci-self-test.invalid' }))),
  'child-pgdatabase': () => attempt(() => nodeChild(printMark, { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PGHOST: '127.0.0.1', PGDATABASE: 'chitrakala_dev' })),
  'child-pgservice': () => attempt(() => nodeChild(printMark, minimal({ PGSERVICE: 'ci_self_test' }))),
  'non-node': () => attempt(() => cp.spawnSync('psql', ['--version'], { env: minimal(), encoding: 'utf8' })),
  'shell-option': () => attempt(() => cp.spawnSync(process.execPath, ['--version'], { env: minimal(), shell: true, encoding: 'utf8' })),
  'exec-shell': () => attempt(() => cp.execSync('node --version', { env: minimal(), encoding: 'utf8' })),
  'worker': () => attempt(() => new (require('node:worker_threads').Worker)(tcp, { eval: true })),
};

const name = process.argv[2];
if (name === 'fork') {
  // fork() is asynchronous: the child prints the guard marker and exits.
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-fork-')), 'child.cjs');
  fs.writeFileSync(file, `${printMark};\nprocess.exit(0);\n`);
  const done = (o) => { fs.rmSync(path.dirname(file), { recursive: true, force: true }); report(o); };
  let child;
  try {
    child = cp.fork(file, [], { env: minimal(), execArgv: [], silent: true }); // no inherited --require flag
  } catch (e) { done({ started: false, code: e.code || null, message: String(e.message || '') }); process.exit(0); }
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.on('exit', (status) => done({ started: true, status, stdout, guardMessage: false }));
} else if (scenarios[name]) {
  report(scenarios[name]());
} else {
  console.error(`unknown scenario: ${name}`); process.exit(2);
}
