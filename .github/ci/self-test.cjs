'use strict';
// ARCH-CICD-01 Phase 1: proves that every CI guard FAILS when it should, so a green run means something.
// Uses a throw-away Git repository in the OS temp folder with synthetic values generated at run time (no real or
// realistic-looking secret is stored in this repository). Checks that no synthetic value ever appears in the output.
//
//   node .github/ci/self-test.cjs
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync, execFileSync } = require('node:child_process');

const CI = __dirname;
const results = [];
const node = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts });
const out = (r) => `${r.stdout || ''}${r.stderr || ''}`;
function expect(name, ok, detail) { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' — ' + detail}`); }
const cleanEnv = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k === 'DATABASE_URL' || /^PG[A-Z]+$/.test(k) || k === 'NODE_OPTIONS') delete e[k]; return e; };
const guard = path.join(CI, 'no-db-guard.cjs');

// 1. no-db-guard
{
  const env = cleanEnv();
  let r = node(['--require', guard, '-e', "require('pg')"], { env });
  expect('no-db-guard blocks loading the PostgreSQL client', r.status !== 0 && /CI_NO_DB_GUARD|no-db-guard/.test(out(r)), out(r).slice(0, 200));
  r = node(['--require', guard, '-e', "require('node:net').connect(5432, '127.0.0.1').on('error', () => {})"], { env });
  expect('no-db-guard blocks TCP connections, loopback included', r.status !== 0 && /no-db-guard/.test(out(r)), out(r).slice(0, 200));
  r = node(['--require', guard, '-e', '0'], { env: { ...env, DATABASE_URL: 'postgresql://ci-self-test.invalid/x' } });
  expect('no-db-guard refuses a DATABASE_URL in the environment', r.status !== 0 && /DATABASE_URL/.test(out(r)), out(r).slice(0, 200));
  r = node(['--require', guard, '-e', "require('node:path'); console.log('ok')"], { env });
  expect('no-db-guard allows ordinary modules', r.status === 0 && /ok/.test(r.stdout), out(r).slice(0, 200));
}

// 2. check-test-results
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-self-test-'));
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(CI, 'test-manifest.json'), 'utf8'));
  const root = path.resolve(CI, '..', '..');
  const ev = (file, o = {}) => JSON.stringify({ outcome: 'pass', kind: 'test', name: 't', nesting: 0, file: path.join(root, file), skip: false, todo: false, ...o });
  const be = (lines) => { const f = path.join(tmp, `be-${crypto.randomUUID()}.jsonl`); fs.writeFileSync(f, lines.join('\n') + '\n'); return f; };
  const all = manifest.backend.ci.map((f) => ev(f));
  let r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be(all)]);
  expect('results check passes a complete clean backend run', r.status === 0, out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be([...all, ev(manifest.backend.ci[0], { skip: true })])]);
  expect('results check fails on a skipped backend test', r.status === 1 && /SKIPPED/.test(out(r)), out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be([...all, ev(manifest.backend.ci[0], { todo: true })])]);
  expect('results check fails on a todo backend test', r.status === 1 && /TODO/.test(out(r)), out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be(all.slice(1))]);
  expect('results check fails when a backend suite did not run', r.status === 1 && /reported no tests/.test(out(r)), out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be([...all, ev(manifest.backend.db.files[0])])]);
  expect('results check fails when a database suite ran in the database-free job', r.status === 1 && /not in the backend CI list/.test(out(r)), out(r).slice(-300));

  // Phase 2: database suites, per schema profile
  const dbAll = manifest.backend.db.files.map((f) => ev(f));
  const dbCheck = (lines, profile = manifest.backend.db.profiles[0]) => node([path.join(CI, 'check-test-results.cjs'), '--backend-db', be(lines), '--profile', profile]);
  r = dbCheck(dbAll);
  expect('results check passes a complete clean database run', r.status === 0, out(r).slice(-300));
  r = dbCheck([...dbAll, ev(manifest.backend.db.files[0], { skip: true })]);
  expect('results check fails on a skipped database test', r.status === 1 && /SKIPPED/.test(out(r)), out(r).slice(-300));
  r = dbCheck([...dbAll, ev(manifest.backend.db.files[1], { outcome: 'fail', error: 'cancelled' })]);
  expect('results check fails on a failed or cancelled database test', r.status === 1 && /FAILED/.test(out(r)), out(r).slice(-300));
  r = dbCheck(dbAll.slice(1));
  expect('results check fails when a database suite did not run', r.status === 1 && /reported no tests/.test(out(r)), out(r).slice(-300));
  r = dbCheck([...dbAll, ev(manifest.backend.ci[0])]);
  expect('results check fails when a database-free suite appears in the database run', r.status === 1 && /not in the backend database list/.test(out(r)), out(r).slice(-300));
  r = dbCheck(dbAll, 'no_such_profile');
  expect('results check fails on an unknown schema profile', r.status === 1 && /--profile/.test(out(r)), out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', path.join(tmp, 'missing.jsonl')]);
  expect('results check fails when the results file is missing', r.status === 1 && /missing/.test(out(r)), out(r).slice(-300));

  const suite = (f, statuses) => ({ name: path.join(root, f), status: statuses.every((s) => s === 'passed') ? 'passed' : 'failed', assertionResults: statuses.map((s, i) => ({ title: `t${i}`, status: s })) });
  const fe = (suites, extra = {}) => {
    const n = (s) => suites.reduce((a, x) => a + x.assertionResults.filter((t) => t.status === s).length, 0);
    const f = path.join(tmp, `fe-${crypto.randomUUID()}.json`);
    fs.writeFileSync(f, JSON.stringify({ success: n('failed') === 0, numPassedTests: n('passed'), numPendingTests: n('pending'), numTodoTests: n('todo'), numFailedTests: n('failed'), numFailedTestSuites: 0, numRuntimeErrorTestSuites: 0, testResults: suites, ...extra }));
    return f;
  };
  const feAll = manifest.frontend.ci.map((f) => suite(f, ['passed']));
  r = node([path.join(CI, 'check-test-results.cjs'), '--frontend', fe(feAll)]);
  expect('results check passes a complete clean frontend run', r.status === 0, out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--frontend', fe([...feAll.slice(1), suite(manifest.frontend.ci[0], ['passed', 'pending'])])]);
  expect('results check fails on a skipped (pending) frontend test', r.status === 1 && /PENDING/.test(out(r)), out(r).slice(-300));
  r = node([path.join(CI, 'check-test-results.cjs'), '--frontend', fe(feAll.slice(1))]);
  expect('results check fails when a frontend suite did not run', r.status === 1 && /did not run/.test(out(r)), out(r).slice(-300));
  const feClean = fe(feAll);
  for (const zone of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
    r = node([path.join(CI, 'check-test-results.cjs'), '--frontend', feClean, '--zone', zone], { env: { ...cleanEnv(), TZ: zone } });
    expect(`results check verifies a process really started in ${zone}`, r.status === 0 && new RegExp(`process verified in ${zone}`).test(out(r)), out(r).slice(-300));
  }
  r = node([path.join(CI, 'check-test-results.cjs'), '--frontend', feClean, '--zone', 'Asia/Kolkata'], { env: { ...cleanEnv(), TZ: 'UTC' } });
  expect('results check fails when the process is not in the expected zone', r.status === 1 && /is not running in Asia\/Kolkata/.test(out(r)), out(r).slice(-300));

  // 3. tracked-file guard and secret scan on a throw-away repository
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=ci-self-test', '-c', 'user.email=ci-self-test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
  g('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'clean\n');
  g('add', '.'); g('commit', '-q', '-m', 'clean');
  const envR = { ...cleanEnv(), CI_SCAN_ROOT: repo };
  r = node([path.join(CI, 'check-tracked-files.cjs')], { env: envR });
  expect('tracked-file guard passes a clean repository', r.status === 0, out(r).slice(-300));
  r = node([path.join(CI, 'scan-secrets.cjs'), '--tree'], { env: envR });
  expect('secret scan passes a clean repository', r.status === 0, out(r).slice(-300));

  const rnd = (alphabet, n) => Array.from(crypto.randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
  const UP = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'; const AN = UP + 'abcdefghijklmnopqrstuvwxyz0123456789';
  const synthetic = {
    aws: 'AKIA' + rnd(UP + '234567', 16),
    resend: 're_' + rnd(AN, 8) + 'Q7_' + rnd(AN, 24),
    dbPassword: rnd(AN, 24) + 'aZ9',
  };
  fs.writeFileSync(path.join(repo, 'config.js'), `module.exports = { key: '${synthetic.aws}', mail: '${synthetic.resend}' };\n`);
  fs.writeFileSync(path.join(repo, 'notes.md'), `postgresql://app:${synthetic.dbPassword}@db.ci-self-test.invalid:5432/app\n`);
  fs.mkdirSync(path.join(repo, 'server'));
  fs.writeFileSync(path.join(repo, 'server', '.env'), 'SOME_SETTING=1\n');
  fs.writeFileSync(path.join(repo, 'export.dump'), 'x');
  fs.writeFileSync(path.join(repo, 'renamed.txt'), Buffer.concat([Buffer.from('PGDMP'), crypto.randomBytes(16)]));
  fs.writeFileSync(path.join(repo, 'id_ed25519'), 'x');
  g('add', '.'); g('commit', '-q', '-m', 'bad');
  fs.rmSync(path.join(repo, 'config.js')); g('add', '-A'); g('commit', '-q', '-m', 'remove again');

  r = node([path.join(CI, 'check-tracked-files.cjs')], { env: envR });
  const t = out(r);
  expect('tracked-file guard fails on server/.env', r.status === 1 && /server\/\.env: env-file/.test(t), t.slice(-400));
  expect('tracked-file guard fails on a .dump file', /export\.dump: database-dump/.test(t), t.slice(-400));
  expect('tracked-file guard fails on a PostgreSQL archive by content, whatever its name', /renamed\.txt: database-dump/.test(t), t.slice(-400));
  expect('tracked-file guard fails on a private key file', /id_ed25519: private-key-or-certificate/.test(t), t.slice(-400));

  r = node([path.join(CI, 'scan-secrets.cjs'), '--tree'], { env: envR });
  expect('secret scan (tree) fails on a database URL with a password', r.status === 1 && /database-url-with-password at notes\.md:1/.test(out(r)), out(r).slice(-400));
  const head = g('rev-parse', 'HEAD').trim(); const first = g('rev-list', '--max-parents=0', 'HEAD').trim();
  r = node([path.join(CI, 'scan-secrets.cjs'), '--range', `${first}..${head}`], { env: envR });
  const s = out(r);
  expect('secret scan (range) finds a key that was added and removed again', r.status === 1 && /aws-access-key-id at config\.js:1/.test(s) && /resend-api-key at config\.js:1/.test(s), s.slice(-400));
  const leaked = Object.values(synthetic).filter((v) => s.includes(v) || t.includes(v) || out(node([path.join(CI, 'scan-secrets.cjs'), '--tree'], { env: envR })).includes(v));
  expect('no synthetic secret value appears in any output', leaked.length === 0, `${leaked.length} value(s) printed`);

  // 4. Phase 2: database safety guard (no database is needed: every refusal happens before any network traffic).
  // The run-time checks use the real node-postgres client when server dependencies are installed (the database job runs
  // this self-test with --require-real-pg); otherwise (the guards job) a stand-in with the same Client/Pool/types shape.
  const dbGuard = path.join(CI, 'db-safety-guard.cjs');
  const realPg = path.join(root, 'server', 'node_modules', 'pg');
  let pgModule = realPg;
  if (!fs.existsSync(path.join(realPg, 'package.json'))) {
    if (process.argv.includes('--require-real-pg')) { expect('the real node-postgres client is installed for the guard self-test', false, 'server/node_modules/pg is missing'); }
    pgModule = path.join(tmp, 'stand-in-pg');
    fs.mkdirSync(pgModule, { recursive: true });
    fs.writeFileSync(path.join(pgModule, 'index.js'), [
      "'use strict';",
      'class Client {',
      "  constructor(o = {}) { const u = new URL(o.connectionString || 'postgresql://x@localhost/x'); this.host = o.host || u.hostname; this.database = o.database || decodeURIComponent(u.pathname.slice(1)); }",
      "  connect(cb) { if (cb) { cb(null); return undefined; } return Promise.resolve('connected'); }",
      '}',
      'class Pool { constructor(o) { this.o = o; } query() { return new Client(this.o).connect().then(() => ({ rows: [] })); } }',
      'module.exports = { Client, Pool, types: {} };',
    ].join('\n'));
  }
  console.log(`(database guard run-time checks use ${pgModule === realPg ? 'the real node-postgres client' : 'a stand-in client: server dependencies are not installed in this job'})`);
  const pgPath = JSON.stringify(pgModule);
  const synthPw = rnd(AN, 20);
  const okUrl = `postgresql://ci_self_test:${synthPw}@127.0.0.1:9/chitrakala_scratch_selftest`;
  const guarded = (code, url, extraEnv = {}) => node(['--require', dbGuard, '-e', code], { env: { ...cleanEnv(), ...(url === undefined ? {} : { DATABASE_URL: url }), ...extraEnv } });
  const refused = (r) => r.status !== 0 && /db-safety-guard/.test(out(r));
  const dbOutputs = [];
  const refusedCases = [
    ['a missing DATABASE_URL', undefined],
    ['a hosted database host', `postgresql://ci_self_test:${synthPw}@db.ci-self-test.invalid:5432/chitrakala_scratch_selftest`],
    ['a private-network host', `postgresql://ci_self_test:${synthPw}@10.0.0.5:5432/chitrakala_scratch_selftest`],
    ['chitrakala_dev on this machine', `postgresql://ci_self_test:${synthPw}@127.0.0.1:5432/chitrakala_dev`],
    ['the maintenance database "postgres"', `postgresql://ci_self_test:${synthPw}@localhost:5432/postgres`],
    ['a staging-like database name', `postgresql://ci_self_test:${synthPw}@127.0.0.1:5432/railway`],
    ['a name that only resembles a scratch database', `postgresql://ci_self_test:${synthPw}@127.0.0.1:5432/chitrakala_scratch_X`],
    ['a ?host= redirect in the URL', `postgresql://ci_self_test:${synthPw}@127.0.0.1:5432/chitrakala_scratch_selftest?host=db.ci-self-test.invalid`],
    ['a second host in the URL', `postgresql://ci_self_test:${synthPw}@127.0.0.1:5432,db.ci-self-test.invalid:5432/chitrakala_scratch_selftest`],
    ['a non-postgres URL', `mysql://ci_self_test:${synthPw}@127.0.0.1/chitrakala_scratch_selftest`],
    ['an ?options= parameter in the URL', `${okUrl}?options=-c%20search_path%3Dx`],
    ['a socket-directory ?host= override', `${okUrl}?host=%2Fvar%2Frun%2Fpostgresql`],
    ['a host name that only starts like localhost', `postgresql://ci_self_test:${synthPw}@localhost.ci-self-test.invalid:5432/chitrakala_scratch_selftest`],
    ['a host name that only starts like 127.0.0.1', `postgresql://ci_self_test:${synthPw}@127.0.0.1.ci-self-test.invalid:5432/chitrakala_scratch_selftest`],
  ];
  for (const [what, url] of refusedCases) {
    r = guarded('0', url); dbOutputs.push(out(r));
    expect(`db-safety-guard refuses ${what}`, refused(r), out(r).slice(0, 200));
  }
  r = guarded('0', okUrl, { PGHOST: 'db.ci-self-test.invalid' }); dbOutputs.push(out(r));
  expect('db-safety-guard refuses a redirecting PGHOST variable', refused(r) && /PGHOST/.test(out(r)), out(r).slice(0, 200));
  r = guarded("console.log('ok')", okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard accepts a loopback chitrakala_scratch_* database', r.status === 0 && /ok/.test(r.stdout), out(r).slice(0, 200));
  r = guarded("require('node:net').connect(5432, '192.0.2.10').on('error', () => {})", okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard blocks TCP to a non-loopback address at run time', refused(r), out(r).slice(0, 200));
  r = guarded(`const { Client } = require(${pgPath}); new Client({ connectionString: 'postgresql://ci_self_test:${synthPw}@127.0.0.1:9/chitrakala_dev' }).connect().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(7); });`, okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard refuses a pg connection to a non-scratch database at run time', r.status === 7 && /db-safety-guard/.test(out(r)), out(r).slice(0, 300));
  r = guarded(`const { Pool } = require(${pgPath}); new Pool({ host: 'db.ci-self-test.invalid', database: 'chitrakala_scratch_selftest' }).query('select 1').then(() => process.exit(0), (e) => { console.error(e.message); process.exit(7); });`, okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard refuses a pg Pool to a non-loopback host at run time', r.status === 7 && /db-safety-guard/.test(out(r)), out(r).slice(0, 300));
  // alternative connection settings: PG* variables
  const devUrl = `postgresql://ci_self_test:${synthPw}@127.0.0.1:9/chitrakala_dev`;
  for (const [what, url, env] of [
    ['a PGSERVICE variable', okUrl, { PGSERVICE: 'ci_self_test' }],
    ['a non-loopback PGHOSTADDR', okUrl, { PGHOSTADDR: '192.0.2.10' }],
    ['a PGDATABASE naming chitrakala_dev', okUrl, { PGDATABASE: 'chitrakala_dev' }],
    ['PG* variables naming chitrakala_dev without a DATABASE_URL', undefined, { PGHOST: '127.0.0.1', PGDATABASE: 'chitrakala_dev' }],
  ]) {
    r = guarded('0', url, env); dbOutputs.push(out(r));
    expect(`db-safety-guard refuses ${what}`, refused(r), out(r).slice(0, 200));
  }
  r = guarded(`const { Client } = require(${pgPath}); new Client({ host: '127.0.0.1', database: 'postgres' }).connect().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(7); });`, okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard refuses the maintenance database outside the schema builder', r.status === 7 && /db-safety-guard/.test(out(r)), out(r).slice(0, 300));
  r = guarded(`const { Client } = require(${pgPath}); new Client({ host: '/var/run/postgresql', database: 'chitrakala_scratch_selftest' }).connect().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(7); });`, okUrl); dbOutputs.push(out(r));
  expect('db-safety-guard refuses a pg connection through a socket directory', r.status === 7 && /db-safety-guard/.test(out(r)), out(r).slice(0, 300));

  // child processes: every Node.js child carries the guard, whatever environment a test builds for it
  const scenario = (name) => {
    const x = node(['--require', dbGuard, path.join(CI, 'db', 'guard-scenarios.cjs'), name], { env: { ...cleanEnv(), DATABASE_URL: okUrl, SELFTEST_PG: pgModule, SELFTEST_DEV_URL: devUrl } });
    dbOutputs.push(out(x));
    const m = /RESULT (.*)/.exec(x.stdout || '');
    return m ? JSON.parse(m[1]) : { noResult: out(x).slice(0, 300) };
  };
  const carries = (x) => x.started === true && x.status === 0 && x.stdout === 'true';
  const childRefused = (x) => x.started === true && x.status !== 0 && x.guardMessage === true;
  const blockedAtSpawn = (x) => x.started === false && x.code === 'CI_DB_SAFETY_GUARD';
  for (const [name, what, ok] of [
    ['minimal-env', 'a child started with a hand-built environment (no NODE_OPTIONS) carries the guard', carries],
    ['cleared-node-options', 'a child started with NODE_OPTIONS cleared carries the guard', carries],
    ['other-node-options', 'a child started with other NODE_OPTIONS carries the guard', carries],
    ['default-env', 'a child started with the default environment carries the guard', carries],
    ['exec-file-sync', 'a child started with execFileSync carries the guard', carries],
    ['fork', 'a child started with fork carries the guard', carries],
    ['child-tcp', 'a child cannot open TCP to a non-loopback address', childRefused],
    ['child-pg-dev', 'a child cannot open a pg connection to chitrakala_dev', childRefused],
    ['grandchild-tcp', 'a grandchild started with a hand-built environment is still guarded', carries],
    ['child-dev-url', 'a child whose DATABASE_URL names chitrakala_dev is not started', blockedAtSpawn],
    ['child-no-target', 'a child without any test database setting is not started', blockedAtSpawn],
    ['child-pghost', 'a child with a non-loopback PGHOST is not started', blockedAtSpawn],
    ['child-pgdatabase', 'a child whose PGDATABASE names chitrakala_dev is not started', blockedAtSpawn],
    ['child-pgservice', 'a child with a PGSERVICE variable is not started', blockedAtSpawn],
    ['non-node', 'a non-Node.js program (psql) is not started', blockedAtSpawn],
    ['shell-option', 'a child through a shell (shell: true) is not started', blockedAtSpawn],
    ['exec-shell', 'a shell command (execSync) is not started', blockedAtSpawn],
    ['worker', 'a worker thread is not started', blockedAtSpawn],
  ]) {
    const x = scenario(name);
    expect(`db-safety-guard: ${what}`, ok(x), JSON.stringify(x).slice(0, 300));
  }

  // the schema builder refuses an unsafe target by itself (without the guard, before loading the PostgreSQL client)
  for (const [what, url] of [
    ['chitrakala_dev', devUrl],
    ['a hosted database host', `postgresql://ci_self_test:${synthPw}@db.ci-self-test.invalid:5432/chitrakala_scratch_selftest`],
    ['the maintenance database as its target', `postgresql://ci_self_test:${synthPw}@127.0.0.1:9/postgres`],
  ]) {
    r = node([path.join(CI, 'db', 'build-test-database.cjs'), '--profile', 'current'], { env: { ...cleanEnv(), DATABASE_URL: url } }); dbOutputs.push(out(r));
    expect(`schema builder refuses ${what} (exit 3)`, r.status === 3 && /Refusing to run against this database/.test(r.stderr), out(r).slice(0, 300));
  }
  expect('no database URL or password appears in any guard output',!dbOutputs.some((o) => o.includes(synthPw) || o.includes('ci-self-test.invalid')), 'a URL, host or password was printed');

  // 5. Phase 2: migration safety check on a throw-away repository layout
  const mroot = path.join(tmp, 'mig');
  const mdir = path.join(mroot, 'server', 'dbMigration'); const cdir = path.join(mroot, '.github', 'ci', 'db');
  fs.mkdirSync(mdir, { recursive: true }); fs.mkdirSync(cdir, { recursive: true });
  const mfile = (n) => `server/dbMigration/${n}`;
  const writeCfg = (buildCfg, reviewCfg) => { fs.writeFileSync(path.join(cdir, 'schema-build.json'), JSON.stringify(buildCfg)); fs.writeFileSync(path.join(cdir, 'migration-review.json'), JSON.stringify(reviewCfg)); };
  const sha = (n) => crypto.createHash('sha256').update(fs.readFileSync(path.join(mdir, n), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
  const cfgFor = (extra = {}) => ({ schemaMigrations: [{ file: mfile('m1_add.sql') }], rollbacks: [{ file: mfile('r1.sql'), reverts: mfile('m1_add.sql') }], oneOffDataCorrections: { files: [] }, readOnlyChecks: { files: [mfile('v1.sql')] }, profiles: {}, ...extra });
  const mig = () => node([path.join(CI, 'db', 'check-migrations.cjs')], { env: { ...cleanEnv(), CI_SCAN_ROOT: mroot } });
  fs.writeFileSync(path.join(mdir, 'm1_add.sql'), "-- DROP TABLE x is only a comment\nALTER TABLE t ADD COLUMN IF NOT EXISTS c TEXT;\nCOMMENT ON COLUMN t.c IS 'never DELETE FROM t';\n");
  fs.writeFileSync(path.join(mdir, 'r1.sql'), 'ALTER TABLE t DROP COLUMN IF EXISTS c;\n');
  fs.writeFileSync(path.join(mdir, 'v1.sql'), 'BEGIN READ ONLY;\nSELECT count(*) FROM t;\nROLLBACK;\n');
  writeCfg(cfgFor(), { files: [{ file: mfile('r1.sql'), sha256: sha('r1.sql'), operations: ['DROP COLUMN x1'] }] });
  r = mig();
  expect('migration check passes reviewed SQL and ignores keywords in comments and strings', r.status === 0, out(r).slice(-400));
  fs.writeFileSync(path.join(mdir, 'm2_new.sql'), 'ALTER TABLE t ADD COLUMN d TEXT;\n');
  r = mig();
  expect('migration check fails on an unclassified SQL file', r.status === 1 && /m2_new\.sql is not classified/.test(out(r)), out(r).slice(-400));
  fs.writeFileSync(path.join(mdir, 'm2_new.sql'), 'UPDATE t SET c = NULL;\nALTER TABLE t DROP COLUMN c;\n');
  writeCfg(cfgFor({ schemaMigrations: [{ file: mfile('m1_add.sql') }, { file: mfile('m2_new.sql') }] }), { files: [{ file: mfile('r1.sql'), sha256: sha('r1.sql'), operations: ['DROP COLUMN x1'] }] });
  r = mig();
  expect('migration check fails on an unreviewed destructive migration', r.status === 1 && /m2_new\.sql .*DROP COLUMN x1, UPDATE x1 and has no review entry/.test(out(r)), out(r).slice(-400));
  expect('migration check requires a rollback for a new schema migration', /m2_new\.sql is a new schema migration without a rollback/.test(out(r)), out(r).slice(-400));
  fs.writeFileSync(path.join(mdir, 'r1.sql'), 'ALTER TABLE t DROP COLUMN IF EXISTS c;\nDROP TABLE t;\n');
  writeCfg(cfgFor(), { files: [{ file: mfile('r1.sql'), sha256: 'stale', operations: ['DROP COLUMN x1'] }] });
  fs.rmSync(path.join(mdir, 'm2_new.sql'));
  r = mig();
  expect('migration check fails when a reviewed file changes', r.status === 1 && /r1\.sql changed since its review/.test(out(r)), out(r).slice(-400));
  fs.writeFileSync(path.join(mdir, 'r1.sql'), 'ALTER TABLE t DROP COLUMN IF EXISTS c;\n');
  fs.writeFileSync(path.join(mdir, 'v1.sql'), 'SELECT 1;\nDELETE FROM t;\n');
  writeCfg(cfgFor(), { files: [{ file: mfile('r1.sql'), sha256: sha('r1.sql'), operations: ['DROP COLUMN x1'] }] });
  r = mig();
  expect('migration check fails when a read-only check writes', r.status === 1 && /v1\.sql is classified as a read-only check but contains "DELETE"/.test(out(r)), out(r).slice(-400));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} guard self-tests passed.`);
if (failed) { console.error('CI SELF-TEST FAILED: a guard does not fail closed.'); process.exit(1); }
console.log('CI SELF-TEST PASS');
