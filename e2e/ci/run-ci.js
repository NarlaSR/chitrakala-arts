'use strict';
// ARCH-CICD-01 Phase 3: runs the browser acceptance suites in CI (GitHub's Ubuntu runners) or locally, against a disposable
// environment it creates and removes itself. SYNTHETIC DATA ONLY.
//
//   DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:<port>/<any chitrakala_scratch_* name> \
//     node e2e/ci/run-ci.js --report-dir <folder> [--commit <sha>] [--keep]
//
// Steps:
//   1. the database chitrakala_scratch_e2e is built from repository files (.github/ci/db/build-test-database.cjs,
//      profile "current"); DATABASE_URL only supplies the local server and credentials and must pass the scratch rule;
//   2. the backend starts on :5100 under .github/ci/db-safety-guard.cjs (loopback chitrakala_scratch_* only, Node-only
//      child processes, loopback-only TCP), with a throwaway admin password and JWT secret, the contact form in dry-run
//      mode and no email key; /api/version and /api/health/ready must answer before anything else runs;
//   3. synthetic fixtures (server/scripts/retest/retest-env.js seed);
//   4. the frontend DEVELOPMENT server (react-scripts start) on localhost:3100, API = the loopback backend. The suites
//      need it: there the website relay runs (src/setupProxy.js) with the visitor's network country simulated by each
//      test (e2e/lib/browser.js). The production build itself is checked by the frontend job;
//   5. the suites in test-manifest.json browser.ci, in order, in one node --test run (spec + JSON results); the browser may
//      reach loopback addresses only (e2e/lib/browser.js);
//   6. the completeness gate (check-test-results.cjs --browser) and a report (browser-report.json / .md);
//   7. always: both servers are stopped; the database and this run's throwaway credentials are removed (unless --keep).
// No password, secret or connection string is printed or written to the report folder.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SERVER = path.join(ROOT, 'server');
const CI_DIR = path.join(ROOT, '.github', 'ci');
const GUARD = path.join(CI_DIR, 'db-safety-guard.cjs');
const BUILDER = path.join(CI_DIR, 'db', 'build-test-database.cjs');
const IS_WINDOWS = process.platform === 'win32';
const DB_NAME = 'chitrakala_scratch_e2e';
const BACK_PORT = 5100; const FRONT_PORT = 3100;

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const REPORT_DIR = path.resolve(arg('report-dir', path.join(os.tmpdir(), `chitrakala-browser-${Date.now()}`)));
fs.mkdirSync(REPORT_DIR, { recursive: true });

const log = (m) => console.log(`[browser-ci] ${m}`);
const fail = (m) => { console.error(`[browser-ci] FAILED: ${m}`); process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const portOpen = (port) => new Promise((res) => { const s = net.connect({ port, host: '127.0.0.1' }); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });

const COMMIT = (() => {
  const c = arg('commit') || process.env.GITHUB_SHA || spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(c)) throw new Error('could not determine the commit under test (pass --commit <40-character sha>)');
  return c;
})();

// ── 1. the disposable database ─────────────────────────────────────────────────────────────────────────────────────
const safety = require(path.join(SERVER, 'tests', 'helpers', 'dbTargetSafety.js'));
safety.assertScratchDatabase(process.env.DATABASE_URL); // the server and credentials given must already be a scratch target
const e2eUrl = (() => { const u = new URL(process.env.DATABASE_URL); u.pathname = `/${DB_NAME}`; return u.toString(); })();
safety.assertScratchDatabase(e2eUrl);
const secretsToHide = (() => { const u = new URL(e2eUrl); return [e2eUrl, decodeURIComponent(u.password)].filter((s) => s && s.length >= 4); })();
const guardOptions = `--require "${GUARD.split(path.sep).join("/")}"`; // forward slashes: NODE_OPTIONS treats backslashes as escapes
const childEnvBase = () => {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (/^PG[A-Z]+$/.test(k) || k === 'NODE_OPTIONS') delete e[k];
  return e;
};

function builder(extra) {
  const r = spawnSync(process.execPath, [BUILDER, ...extra], { cwd: ROOT, encoding: 'utf8',
    env: { ...childEnvBase(), DATABASE_URL: e2eUrl, NODE_OPTIONS: guardOptions } });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  for (const l of out.split('\n').filter(Boolean)) log(`  ${l}`);
  if (r.status !== 0) throw new Error(`schema builder ${extra.join(' ')} exited ${r.status}`);
}

// ── processes ──────────────────────────────────────────────────────────────────────────────────────────────────────
const started = [];
function startDetached(name, cmd, cmdArgs, opts) {
  const out = fs.openSync(path.join(REPORT_DIR, `${name}.log`), 'a');
  const child = spawn(cmd, cmdArgs, { ...opts, detached: !IS_WINDOWS, stdio: ['ignore', out, out], windowsHide: true });
  started.push({ name, child });
  child.on('exit', (code) => { if (!child.stopping) log(`${name} exited (code ${code})`); });
  return child;
}
function stopAll() {
  for (const { name, child } of started.reverse()) {
    if (child.exitCode !== null) continue;
    child.stopping = true;
    if (IS_WINDOWS) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }
    log(`stopped ${name}`);
  }
}
async function waitFor(fn, ms, label, child) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (child && child.exitCode !== null) throw new Error(`${label}: the process exited (code ${child.exitCode}) before it was ready`);
    try { if (await fn()) return; } catch { /* not yet */ }
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const getJson = async (url) => { const r = await fetch(url); return { status: r.status, body: await r.json().catch(() => null) }; };

// ── report ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function scrub(text) {
  let t = String(text || '');
  for (const s of secretsToHide) t = t.split(s).join('<hidden>');
  return t.replace(/postgres(ql)?:\/\/[^\s'"]+/gi, '<connection string hidden>');
}
function writeReport({ jsonl, gate, phases, startedAt }) {
  const manifest = JSON.parse(fs.readFileSync(path.join(CI_DIR, 'test-manifest.json'), 'utf8'));
  const perFile = Object.fromEntries(manifest.browser.ci.files.map((f) => [f, { tests: 0, pass: 0, fail: 0, skipped: 0 }]));
  const failures = [];
  const events = fs.existsSync(jsonl) ? fs.readFileSync(jsonl, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  for (const e of events) {
    const f = e.file ? path.relative(ROOT, e.file).split(path.sep).join('/') : '(unknown)';
    const c = perFile[f] || (perFile[f] = { tests: 0, pass: 0, fail: 0, skipped: 0, unexpected: true });
    if (e.kind !== 'test') { if (e.outcome !== 'pass') failures.push({ file: f, test: e.name, error: scrub(e.error).slice(0, 300) }); continue; }
    c.tests++;
    if (e.skip || e.todo) c.skipped++;
    else if (e.outcome === 'pass') c.pass++;
    else { c.fail++; failures.push({ file: f, test: e.name, error: scrub(e.error).slice(0, 300) }); }
  }
  const total = Object.values(perFile).reduce((a, c) => ({ tests: a.tests + c.tests, pass: a.pass + c.pass, fail: a.fail + c.fail, skipped: a.skipped + c.skipped }), { tests: 0, pass: 0, fail: 0, skipped: 0 });
  const result = gate === 0 && total.fail === 0 && total.skipped === 0 && total.tests > 0 ? 'PASS' : 'FAIL';
  const report = { kind: 'browser-acceptance', environment: 'disposable (CI runner loopback)', result, commit: COMMIT,
    startedAt, finishedAt: new Date().toISOString(), phases, total, files: perFile, failures,
    notCovered: manifest.browser.excluded.files, gate: gate === 0 ? 'pass' : 'fail' };
  fs.writeFileSync(path.join(REPORT_DIR, 'browser-report.json'), JSON.stringify(report, null, 1));
  const md = [
    `## Browser acceptance tests: ${result}`,
    '',
    `Commit \`${COMMIT}\` · disposable environment on the runner (loopback only, synthetic data)`,
    '',
    '| Suite | Passed | Failed | Skipped |', '|---|---|---|---|',
    ...Object.entries(perFile).map(([f, c]) => `| ${f.replace('e2e/tests/', '')} | ${c.pass}/${c.tests} | ${c.fail} | ${c.skipped} |`),
    `| **Total** | **${total.pass}/${total.tests}** | **${total.fail}** | **${total.skipped}** |`,
    '',
    `Completeness gate: ${gate === 0 ? 'pass' : 'FAIL'}. Not run in CI: ${manifest.browser.excluded.files.map((f) => f.replace('e2e/tests/', '')).join(', ')}.`,
    ...(failures.length ? ['', '### Failures', ...failures.slice(0, 30).map((x) => `- ${x.file.replace('e2e/tests/', '')} — ${x.test}: ${x.error.replace(/\n/g, ' ')}`)] : []),
    '',
    `Phases: ${phases.map((p) => `${p.name} ${p.seconds}s`).join(', ')}`,
  ].join('\n');
  fs.writeFileSync(path.join(REPORT_DIR, 'browser-report.md'), md + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  log(`report: ${result}, ${total.pass}/${total.tests} passed, ${total.fail} failed, ${total.skipped} skipped -> ${REPORT_DIR}`);
  return result;
}

// ── main ───────────────────────────────────────────────────────────────────────────────────────────────────────────
(async () => {
  const startedAt = new Date().toISOString();
  const phases = []; let t = Date.now();
  const phase = (name) => { phases.push({ name, seconds: Math.round((Date.now() - t) / 1000) }); t = Date.now(); };
  let result = 'FAIL';
  let stateDir = null; // the throwaway admin password and token of this run (retest-env.js)
  try {
    for (const p of [BACK_PORT, FRONT_PORT]) if (await portOpen(p)) throw new Error(`port ${p} is already in use (stop the local e2e environment first)`);

    log(`commit under test ${COMMIT}`);
    log('building the disposable database from repository files (profile current)');
    builder(['--profile', 'current']);
    phase('database');

    // retest-env.js reads these at load time: the e2e profile and the disposable database
    process.env.RETEST_PROFILE = 'e2e';
    process.env.DATABASE_URL = e2eUrl;
    const retest = require(path.join(SERVER, 'scripts', 'retest', 'retest-env.js'));
    if (retest.DB_NAME !== DB_NAME || retest.BACKEND_PORT !== BACK_PORT || retest.FRONTEND_PORT !== FRONT_PORT) throw new Error('retest-env.js e2e profile does not match');
    stateDir = retest.STATE_DIR;
    fs.rmSync(stateDir, { recursive: true, force: true }); // fresh throwaway secrets for every run
    const s = retest.secrets();
    secretsToHide.push(s.adminPassword, s.jwt, s.edge);

    log('starting the backend under the CI database guard');
    const backend = startDetached('backend', process.execPath, ['server.js'], { cwd: SERVER, env: {
      ...childEnvBase(), DATABASE_URL: e2eUrl, PORT: String(BACK_PORT), JWT_SECRET: s.jwt, DEFAULT_ADMIN_PASSWORD: s.adminPassword,
      NODE_ENV: 'test', POS_RECORDING: 'on', CONTACT_FORM_DRY_RUN: 'true', PRICING_EDGE_SECRET: s.edge,
      // the email service is a mock on this machine (the receipt tests run it): nothing is ever delivered
      RESEND_API_KEY: 're_synthetic_mock_only', RESEND_BASE_URL: 'http://127.0.0.1:5109', FRONTEND_URL: `http://localhost:${FRONT_PORT}`,
      BASE_URL: `http://localhost:${BACK_PORT}`, GIT_COMMIT_SHA: COMMIT, NODE_OPTIONS: guardOptions } });
    await waitFor(async () => (await getJson(`http://127.0.0.1:${BACK_PORT}/api/health/ready`)).status === 200, 90000, 'backend readiness', backend);
    const v = await getJson(`http://127.0.0.1:${BACK_PORT}/api/version`);
    if (v.status !== 200 || !v.body || v.body.commit !== COMMIT) throw new Error('/api/version does not report the commit under test');
    log(`backend ready; /api/version reports ${v.body.commitShort}`);
    phase('backend');

    log('creating synthetic fixtures');
    await retest.seed();
    phase('fixtures');

    log('starting the frontend development server (loopback, API on the loopback backend)');
    // Bound to loopback only (HOST). CRA 5 refuses a specific HOST unless its host-name check is off (its allowed-host list
    // would be empty); with the server reachable from this machine only, and a test browser that can reach nothing but
    // loopback, that check adds nothing here.
    const frontend = startDetached('frontend', process.execPath, [path.join(ROOT, 'node_modules', 'react-scripts', 'bin', 'react-scripts.js'), 'start'], { cwd: ROOT, env: {
      ...childEnvBase(), DATABASE_URL: '', BROWSER: 'none', HOST: 'localhost', DANGEROUSLY_DISABLE_HOST_CHECK: 'true', PORT: String(FRONT_PORT), GENERATE_SOURCEMAP: 'false',
      REACT_APP_API_URL: `http://localhost:${BACK_PORT}`, REACT_APP_GIT_COMMIT_SHA: COMMIT, PRICING_EDGE_SECRET: s.edge } });
    // the development server answers only once the first compilation has finished
    await waitFor(async () => { const r = await fetch(`http://localhost:${FRONT_PORT}/`); return r.status === 200 && /<div id="root">/.test(await r.text()); }, 300000, 'the frontend development server', frontend);
    // prove the binding: the development server must not answer on any of this machine's non-loopback addresses
    const external = Object.values(os.networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === 'IPv4').map((i) => i.address);
    for (const addr of external) {
      const reachable = await new Promise((res) => { const c = net.connect({ port: FRONT_PORT, host: addr, timeout: 2000 });
        c.on('connect', () => { c.destroy(); res(true); }); c.on('error', () => res(false)); c.on('timeout', () => { c.destroy(); res(false); }); });
      if (reachable) throw new Error('the frontend development server is reachable on a non-loopback address');
    }
    log(`frontend development server ready on loopback only (not reachable on ${external.length} non-loopback address(es))`);
    phase('frontend');

    const manifest = JSON.parse(fs.readFileSync(path.join(CI_DIR, 'test-manifest.json'), 'utf8'));
    const files = manifest.browser.ci.files.map((f) => path.join(ROOT, f));
    const jsonl = path.join(REPORT_DIR, 'browser-results.jsonl');
    log(`running ${files.length} browser suites`);
    const evidence = path.join(REPORT_DIR, 'evidence');
    const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=300000',
      '--test-reporter=spec', '--test-reporter-destination=stdout',
      `--test-reporter=${require('node:url').pathToFileURL(path.join(CI_DIR, 'node-test-json-reporter.mjs')).href}`, `--test-reporter-destination=${jsonl}`, ...files],
    { cwd: path.join(ROOT, 'e2e'), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
      env: { ...childEnvBase(), PRICING_EDGE_SECRET: s.edge, E2E_PROFILE: 'e2e', E2E_EXPECT_COMMIT: COMMIT, DATABASE_URL: e2eUrl, E2E_EVIDENCE_DIR: evidence, CHITRAKALA_ARTIFACT_ROOT: path.join(REPORT_DIR, 'artifacts') } });
    fs.writeFileSync(path.join(REPORT_DIR, 'browser-tests.log'), scrub(`${r.stdout || ''}${r.stderr || ''}`));
    log(`node --test exited ${r.status}`);
    phase('browser suites');

    // The development server's package.json proxy points at :5000, outside this environment. The browser sends the
    // frontend's /api/ and /uploads/ requests straight to the backend under test (e2e/lib/env.js), so the proxy must never
    // have been used; when it is, CRA logs "Proxy error" (nothing listens there) and the run fails here.
    const frontendLog = fs.existsSync(path.join(REPORT_DIR, 'frontend.log')) ? fs.readFileSync(path.join(REPORT_DIR, 'frontend.log'), 'utf8') : '';
    const proxyUsed = /Proxy error/i.test(frontendLog);
    if (proxyUsed) fail('the frontend development server proxied a request outside the environment under test (see frontend.log)');
    if (r.status !== 0) {
      // the backend's own account of server errors (scrubbed), so a CI log shows the cause without the log files
      const backendLog = fs.existsSync(path.join(REPORT_DIR, 'backend.log')) ? fs.readFileSync(path.join(REPORT_DIR, 'backend.log'), 'utf8') : '';
      const errorLines = backendLog.split('\n').filter((l) => /error|exception|fail/i.test(l)).slice(-40);
      if (errorLines.length) { log('backend error lines (last 40, scrubbed):'); for (const l of errorLines) log(`  ${scrub(l).slice(0, 300)}`); }
      const proxyLines = frontendLog.split('\n').filter((l) => /Proxy error/i.test(l)).slice(0, 10);
      for (const l of proxyLines) log(`  frontend: ${scrub(l).slice(0, 300)}`);
    }

    const g = spawnSync(process.execPath, [path.join(CI_DIR, 'check-test-results.cjs'), '--browser', jsonl], { cwd: ROOT, encoding: 'utf8' });
    process.stdout.write(scrub(`${g.stdout || ''}${g.stderr || ''}`));
    result = writeReport({ jsonl, gate: g.status || (proxyUsed ? 1 : 0), phases, startedAt });
    if (result !== 'PASS') fail('browser acceptance tests did not all pass');
  } catch (e) {
    fail(scrub(e.message));
    try { writeReport({ jsonl: path.join(REPORT_DIR, 'browser-results.jsonl'), gate: 1, phases, startedAt }); } catch { /* best effort */ }
  } finally {
    stopAll();
    await sleep(1500);
    if (!flag('keep')) {
      if (stateDir) { fs.rmSync(stateDir, { recursive: true, force: true }); log('removed the throwaway credentials of this run'); }
      try { builder(['--drop']); } catch (e) { fail(`could not drop ${DB_NAME}: ${scrub(e.message)}`); }
    } else log(`--keep: ${DB_NAME} left in place`);
    for (const f of fs.readdirSync(REPORT_DIR)) {
      const p = path.join(REPORT_DIR, f);
      if (fs.statSync(p).isFile() && secretsToHide.some((s) => fs.readFileSync(p, 'utf8').includes(s))) fail(`${f} contains a credential`);
    }
  }
  process.exit(process.exitCode || 0);
})();
