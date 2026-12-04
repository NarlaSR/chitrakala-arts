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
  r = node([path.join(CI, 'check-test-results.cjs'), '--backend', be([...all, ev(manifest.backend.notInPhase1.files[0])])]);
  expect('results check fails when a database suite ran', r.status === 1 && /not in the backend CI list/.test(out(r)), out(r).slice(-300));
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
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} guard self-tests passed.`);
if (failed) { console.error('CI SELF-TEST FAILED: a guard does not fail closed.'); process.exit(1); }
console.log('CI SELF-TEST PASS');
