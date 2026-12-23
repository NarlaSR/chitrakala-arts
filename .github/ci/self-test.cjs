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

  // Phase 3: browser suites
  const brAll = manifest.browser.ci.files.map((f) => ev(f));
  const brCheck = (lines) => node([path.join(CI, 'check-test-results.cjs'), '--browser', be(lines)]);
  r = brCheck(brAll);
  expect('results check passes a complete clean browser run and names the excluded suites', r.status === 0 && /NOT COVERED \(excluded browser suites\)/.test(out(r)), out(r).slice(-300));
  r = brCheck([...brAll, ev(manifest.browser.ci.files[0], { skip: true })]);
  expect('results check fails on a skipped browser test', r.status === 1 && /SKIPPED/.test(out(r)), out(r).slice(-300));
  r = brCheck([...brAll, ev(manifest.browser.ci.files[1], { outcome: 'fail', error: 'timeout' })]);
  expect('results check fails on a failed browser test', r.status === 1 && /FAILED/.test(out(r)), out(r).slice(-300));
  r = brCheck(brAll.slice(1));
  expect('results check fails when a browser suite did not run', r.status === 1 && /reported no tests/.test(out(r)), out(r).slice(-300));
  r = brCheck([...brAll, ev(manifest.browser.excluded.files[0])]);
  expect('results check fails when an excluded browser suite runs in CI', r.status === 1 && /not in the browser CI list/.test(out(r)), out(r).slice(-300));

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

  // 3b. a dump that is committed and removed again before the head, directly or on a merged side branch
  const hist = path.join(tmp, 'history');
  fs.mkdirSync(hist);
  const h = (...x) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=ci-self-test', '-c', 'user.email=ci-self-test@example.invalid', '-c', 'commit.gpgsign=false', ...x], { cwd: hist, encoding: 'utf8' });
  const put = (f, content, message) => { fs.writeFileSync(path.join(hist, f), content); h('add', '.'); h('commit', '-q', '-m', message); };
  h('init', '-q');
  put('README.md', 'clean\n', 'clean');
  const base = h('rev-parse', 'HEAD').trim();
  const check = (...x) => node([path.join(CI, 'check-tracked-files.cjs'), ...x], { env: { ...cleanEnv(), CI_SCAN_ROOT: hist } });
  put('notes.txt', 'fine\n', 'ordinary change');
  r = check('--range', `${base}..HEAD`);
  expect('tracked-file guard (range) passes ordinary commits', r.status === 0, out(r).slice(-300));
  put('export.dump', 'x', 'add');
  put('renamed.txt', Buffer.concat([Buffer.from('PGDMP'), crypto.randomBytes(16)]), 'add archive');
  h('rm', '-q', 'export.dump', 'renamed.txt'); h('commit', '-q', '-m', 'remove again');
  r = check();
  expect('tracked-file guard (current files) passes once the dump is removed', r.status === 0, out(r).slice(-300));
  r = check('--range', `${base}..HEAD`);
  expect('tracked-file guard (range) finds a dump that was added and removed again', r.status === 1 && /export\.dump: database-dump/.test(out(r)) && /renamed\.txt: database-dump/.test(out(r)), out(r).slice(-400));
  const trunk = h('rev-parse', '--abbrev-ref', 'HEAD').trim();
  const beforeMerge = h('rev-parse', 'HEAD').trim();
  h('switch', '-q', '-c', 'side'); put('side.dump', 'x', 'add on side'); h('switch', '-q', trunk);
  put('more.txt', 'fine\n', 'trunk moves on');
  h('merge', '-q', '--no-ff', '-m', 'merge', 'side'); h('rm', '-q', 'side.dump'); h('commit', '-q', '-m', 'drop it');
  r = check('--range', `${beforeMerge}..HEAD`);
  expect('tracked-file guard (range) finds a dump brought in by a merge and then removed', r.status === 1 && /side\.dump: database-dump/.test(out(r)), out(r).slice(-400));

  // 3c. backup files by name: compressed dumps and the output of server/backup.js
  const named = ['export.dump.gz', 'export.backup.zip', 'export.pgdump.tar.gz', 'export.dmp', 'export.sql.zst', 'backup_2026-01-01T00-00-00.json', 'server/backups/anything.json'];
  fs.mkdirSync(path.join(hist, 'server', 'backups'), { recursive: true });
  for (const f of named) fs.writeFileSync(path.join(hist, f), 'x');
  h('add', '-f', '.');
  r = check();
  const unnoticed = named.filter((f) => !out(r).includes(`${f}: database-dump`));
  expect('tracked-file guard fails on compressed dumps and backup tool output', r.status === 1 && unnoticed.length === 0, `not reported: ${unnoticed.join(', ')}`);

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
  // Every way of writing an UPDATE counts (ARCH-POS-14: aliased ones were missed); what only mentions the word does not.
  fs.writeFileSync(path.join(mdir, 'v1.sql'), 'BEGIN READ ONLY;\nSELECT count(*) FROM t;\nROLLBACK;\n');
  fs.writeFileSync(path.join(mdir, 'm2_new.sql'), [
    'UPDATE t2 AS x SET c = NULL;', 'DO $$ BEGIN UPDATE public.t x\n     SET c = 1; END $$;', 'UPDATE ONLY public.t SET c = 2;',
    'CREATE TRIGGER g BEFORE UPDATE OF status ON t FOR EACH ROW EXECUTE FUNCTION f();', 'CREATE TRIGGER h BEFORE INSERT OR UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();',
    'INSERT INTO t (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET c = 3;', 'SELECT 1 FROM t FOR UPDATE;',
  ].join('\n'));
  writeCfg(cfgFor({ schemaMigrations: [{ file: mfile('m1_add.sql') }, { file: mfile('m2_new.sql') }] }), { files: [{ file: mfile('r1.sql'), sha256: sha('r1.sql'), operations: ['DROP COLUMN x1'] }] });
  r = mig();
  expect('migration check counts aliased, schema-qualified and ONLY updates, and nothing that merely mentions UPDATE', r.status === 1 && /m2_new\.sql .*contains UPDATE x3 and has no review entry/.test(out(r)), out(r).slice(-500));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// Phase 3: staging promotion decision (pure) and the staging smoke target rules
{
  const { evaluatePromotion, POLICY } = require(path.join(CI, 'staging', 'promotion-check.cjs'));
  const { targetProblem, privateKeysIn } = require(path.join(CI, 'staging', 'staging-smoke.cjs'));
  const sha = crypto.randomBytes(20).toString('hex');
  const older = crypto.randomBytes(20).toString('hex');
  const goodRun = { event: 'push', head_branch: 'main', head_sha: sha, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' };
  const checks = [...POLICY.requiredChecks, ...POLICY.promotionChecks].map((name) => ({ name, app_id: POLICY.githubActionsAppId, status: 'completed', conclusion: 'success' }));
  const base = { sha, commitExists: true, mainCompareStatus: 'behind', mainPushRuns: [goodRun], checkRuns: checks, stagingSha: older, stagingCompareStatus: 'ahead', environmentReviewers: 1, createStagingBranch: false };
  const ev = (o) => evaluatePromotion({ ...base, ...o });
  let d = ev({});
  expect('promotion: a commit on main with a green main run and all four checks fast-forwards staging', d.ok && d.mode === 'fast-forward', JSON.stringify(d));
  expect('promotion: the policy requires exactly the four Protect main checks', POLICY.requiredChecks.length === 4 && POLICY.requiredChecks.includes('Database tests (disposable PostgreSQL 17, schema built from repository migrations)'), POLICY.requiredChecks.join('; '));
  d = ev({ checkRuns: checks.filter((c) => !POLICY.promotionChecks.includes(c.name)) });
  expect('promotion also requires the browser acceptance tests (not yet in the ruleset)', !d.ok && /Browser acceptance tests/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ environmentReviewers: 0 });
  expect('promotion refuses while the staging environment has no required reviewer', !d.ok && /no required reviewer/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ environmentReviewers: undefined });
  expect('promotion refuses when the staging environment could not be read', !d.ok && /no required reviewer/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ sha: sha.slice(0, 7) });
  expect('promotion refuses a short or malformed commit', !d.ok && /40-character/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainCompareStatus: 'ahead' });
  expect('promotion refuses a commit that is not on main', !d.ok && /not on main/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainCompareStatus: 'diverged' });
  expect('promotion refuses an unrelated (diverged) commit', !d.ok && /not on main/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainPushRuns: [{ ...goodRun, event: 'pull_request' }] });
  expect('promotion refuses a commit tested only in a pull request (no main run)', !d.ok && /no successful push run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainPushRuns: [{ ...goodRun, head_branch: 'feature/x' }] });
  expect('promotion refuses a commit whose run was on another branch', !d.ok && /no successful push run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainPushRuns: [{ ...goodRun, conclusion: 'failure' }] });
  expect('promotion refuses a commit whose main run failed', !d.ok && /no successful push run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ mainPushRuns: [{ ...goodRun, path: '.github/workflows/other.yml' }] });
  expect('promotion refuses a green run of a different workflow', !d.ok && /no successful push run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ checkRuns: checks.slice(0, 3) });
  expect('promotion refuses when a required check is missing (database tests)', !d.ok && /Database tests .* no successful run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ checkRuns: [...checks, { ...checks[1], conclusion: 'failure' }] });
  expect('promotion refuses when a required check also failed on the commit', !d.ok && /has a failed run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ checkRuns: checks.map((c) => ({ ...c, app_id: 99999 })) });
  expect('promotion refuses checks with the right names from another app', !d.ok && /no successful run/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ checkRuns: checks.map((c, i) => (i === 0 ? { ...c, status: 'in_progress', conclusion: null } : c)) });
  expect('promotion refuses while a required check is still running', !d.ok, JSON.stringify(d));
  d = ev({ stagingCompareStatus: 'behind' });
  expect('promotion refuses to move staging backwards (older commit)', !d.ok && /cannot move forward/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ stagingCompareStatus: 'diverged' });
  expect('promotion refuses a non-fast-forward staging update', !d.ok && /cannot move forward/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ stagingSha: sha });
  expect('promotion of the commit staging already has changes nothing', d.ok && d.mode === 'no-change', JSON.stringify(d));
  d = ev({ stagingSha: null });
  expect('promotion refuses to create the staging branch unless asked', !d.ok && /does not exist/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ stagingSha: null, createStagingBranch: true });
  expect('promotion creates the staging branch only when asked (first promotion)', d.ok && d.mode === 'create', JSON.stringify(d));
  d = ev({ createStagingBranch: true });
  expect('promotion refuses create_staging_branch when the branch exists', !d.ok && /already exists/.test(d.reasons.join()), JSON.stringify(d));
  d = ev({ commitExists: false });
  expect('promotion refuses a commit that does not exist', !d.ok && /does not exist in this repository/.test(d.reasons.join()), JSON.stringify(d));

  for (const host of POLICY.productionHosts) expect(`staging smoke refuses the production host ${host}`, /PRODUCTION/.test(targetProblem(new URL(`https://${host}/`)) || ''), host);
  expect('staging smoke refuses plain http', /https/.test(targetProblem(new URL(POLICY.staging.apiBaseUrl.replace('https:', 'http:'))) || ''), 'http allowed');
  expect('staging smoke refuses an unknown host', /not an allowed staging host/.test(targetProblem(new URL('https://example.invalid/')) || ''), 'unknown host allowed');
  expect('staging smoke refuses loopback unless --allow-loopback', /https|not an allowed/.test(targetProblem(new URL('http://127.0.0.1:5100/')) || ''), 'loopback allowed');
  expect('staging smoke accepts the staging API host', targetProblem(new URL(POLICY.staging.apiBaseUrl)) === null, 'staging refused');
  expect('staging smoke finds private fields at any depth', privateKeysIn({ a: [{ b: { password_hash: 'x' } }], token: 1 }).size === 2, 'not found');
  expect('promotion and smoke never list a production host as staging', POLICY.staging.allowedHosts.every((h) => !POLICY.productionHosts.includes(h)), 'overlap');
}

// Phase 3: the workflows that touch staging are manual, least-privilege and never interpolate inputs into shell code
{
  const wf = (f) => fs.readFileSync(path.join(CI, '..', 'workflows', f), 'utf8');
  const promote = wf('promote-staging.yml'); const verify = wf('staging-verify.yml');
  expect('promote-staging runs only on manual dispatch', /^on:\s*\n\s+workflow_dispatch:/m.test(promote) && !/^\s+(push|pull_request|schedule|workflow_run):/m.test(promote), 'other trigger');
  expect('promote-staging has top-level permissions {} and one serial concurrency group', /^permissions: \{\}/m.test(promote) && /group: staging-promotion\s*\n\s+cancel-in-progress: false/.test(promote), 'missing');
  expect('only the promote job may write contents', (promote.match(/contents: write/g) || []).length === 1 && !/contents: write/.test(verify), 'contents: write count');
  expect('the promote job uses the reviewer-protected staging environment', /environment: staging/.test(promote), 'environment missing');
  expect('promote-staging only runs from main', /github\.ref == 'refs\/heads\/main'/.test(promote), 'ref check missing');
  // an input may appear only as the whole value of a YAML key (env:, with:), never inside a run script or a condition
  const inputLines = [promote, verify].flatMap((t) => t.split('\n')).filter((l) => /\$\{\{\s*(inputs|github\.event\.inputs)\./.test(l));
  const unsafe = inputLines.filter((l) => /^\s*(run|if)\s*:/.test(l) || !/^\s*[A-Za-z_][\w-]*:\s*\$\{\{\s*(inputs|github\.event\.inputs)\.[\w-]+\s*\}\}\s*$/.test(l));
  expect('no workflow input is interpolated into a run script or condition', inputLines.length > 0 && unsafe.length === 0, unsafe.join(' | ') || 'no input lines found');
  expect('the staging workflows reference no production host and no deployment credential', ![promote, verify].some((t) => POLICY_HOSTS().some((h) => t.includes(h)) || /RAILWAY_TOKEN|VERCEL_TOKEN|DATABASE_URL/.test(t)), 'found');
  function POLICY_HOSTS() { return JSON.parse(fs.readFileSync(path.join(CI, 'staging', 'promotion-policy.json'), 'utf8')).productionHosts; }
}

// Phase 3: gather() turns GitHub API answers (in GitHub's response shapes) into the decision input; no network is used
async function promotionGatherChecks() {
  const { gather, evaluatePromotion, POLICY } = require(path.join(CI, 'staging', 'promotion-check.cjs'));
  const sha = crypto.randomBytes(20).toString('hex'); const prev = crypto.randomBytes(20).toString('hex');
  const names = [...POLICY.requiredChecks, ...POLICY.promotionChecks];
  const fakeGitHub = (o = {}) => {
    const calls = [];
    const gh = async (method, p) => {
      calls.push(`${method} ${p}`);
      if (method !== 'GET') throw new Error('gather must only read');
      if (p === `/commits/${sha}`) return { status: 200, body: { sha } };
      if (p === `/compare/${POLICY.mainBranch}...${sha}`) return { status: 200, body: { status: o.mainStatus || 'behind' } };
      if (p.startsWith(`/actions/workflows/${POLICY.ciWorkflowFile}/runs?head_sha=${sha}&event=push&branch=${POLICY.mainBranch}`)) {
        return { status: 200, body: { workflow_runs: [{ id: 1, event: 'push', head_branch: 'main', head_sha: sha, path: `.github/workflows/${POLICY.ciWorkflowFile}`, status: 'completed', conclusion: 'success' }] } };
      }
      if (p.startsWith(`/commits/${sha}/check-runs`)) return { status: 200, body: { check_runs: names.map((name) => ({ name, status: 'completed', conclusion: 'success', app: { id: POLICY.githubActionsAppId } })) } };
      if (p === `/environments/${POLICY.stagingEnvironment}`) {
        return o.noEnvironment ? { status: 404, body: null } : { status: 200, body: { protection_rules: [{ type: 'wait_timer' }, { type: 'required_reviewers', reviewers: o.noReviewer ? [] : [{ type: 'User' }] }] } };
      }
      if (p === `/git/ref/heads/${POLICY.stagingBranch}`) return o.noStaging ? { status: 404, body: null } : o.refError ? { status: 500, body: null } : { status: 200, body: { object: { sha: prev } } };
      if (p === `/compare/${prev}...${sha}`) return { status: 200, body: { status: o.stagingStatus || 'ahead' } };
      throw new Error(`unexpected request ${p}`);
    };
    return { gh, calls };
  };
  let f = fakeGitHub(); let facts = await gather(f.gh, sha, false); let d = evaluatePromotion(facts);
  expect('gather: GitHub answers for a green main commit become a fast-forward decision (read requests only)', d.ok && d.mode === 'fast-forward' && f.calls.every((c) => c.startsWith('GET ')), JSON.stringify(d));
  f = fakeGitHub({ noReviewer: true }); d = evaluatePromotion(await gather(f.gh, sha, false));
  expect('gather: an environment without a required reviewer is refused', !d.ok && /no required reviewer/.test(d.reasons.join()), JSON.stringify(d));
  f = fakeGitHub({ noEnvironment: true }); d = evaluatePromotion(await gather(f.gh, sha, false));
  expect('gather: a missing staging environment is refused (GitHub would create it unprotected)', !d.ok && /no required reviewer/.test(d.reasons.join()), JSON.stringify(d));
  f = fakeGitHub({ noStaging: true }); d = evaluatePromotion(await gather(f.gh, sha, true));
  expect('gather: a missing staging branch with create_staging_branch becomes "create"', d.ok && d.mode === 'create', JSON.stringify(d));
  f = fakeGitHub({ stagingStatus: 'diverged' }); d = evaluatePromotion(await gather(f.gh, sha, false));
  expect('gather: a diverged staging branch is refused', !d.ok && /cannot move forward/.test(d.reasons.join()), JSON.stringify(d));
  f = fakeGitHub({ refError: true }); let threw = false; try { await gather(f.gh, sha, false); } catch { threw = true; }
  expect('gather: an unreadable staging branch stops the check (never treated as missing)', threw, 'did not throw');
}

promotionGatherChecks().catch((e) => expect('promotion gather checks ran', false, e.message)).then(() => {
  const failed = results.filter((x) => !x.ok).length;
  console.log(`\n${results.length - failed}/${results.length} guard self-tests passed.`);
  if (failed) { console.error('CI SELF-TEST FAILED: a guard does not fail closed.'); process.exit(1); }
  console.log('CI SELF-TEST PASS');
});
