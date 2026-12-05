'use strict';
// ARCH-CICD-01: fail closed on incomplete or skipped test execution.
//
//   node .github/ci/check-test-results.cjs --classification
//   node .github/ci/check-test-results.cjs --backend <node-test.jsonl>
//   node .github/ci/check-test-results.cjs --backend-db <node-test.jsonl> --profile <schema profile>      (Phase 2)
//   node .github/ci/check-test-results.cjs --frontend <jest-results.json> [--zone <IANA time zone>]
//   node .github/ci/check-test-results.cjs --browser <node-test.jsonl>                                    (Phase 3)
//
// --backend-db: the same rules as --backend, for the database suites (backend.db.files) run on one schema profile
//   (backend.db.profiles). Suites in backend.dbExcluded are reported as NOT covered.
//
// --browser: the same rules as --backend, for the browser suites (browser.ci.files). Suites in browser.excluded are
//   reported as NOT covered.
//
// --zone: the run is one of several in different time zones. The check first proves that its OWN process (started with the
//   same TZ environment as the test run) really is in that zone, by comparing local wall-clock time with Intl for the zone
//   at several instants, and labels the report with the zone.
//
// --classification: every test file tracked in Git must be listed exactly once in test-manifest.json (run in CI, or not in
//   Phase 1 with a reason), and every listed file must exist. A new test file therefore cannot be silently left out.
// --backend / --frontend: every suite in the manifest's "ci" list ran, contains at least one test, and every test passed.
//   Any skipped, todo, pending or failed test, any suite that did not run, or any suite not in the manifest is a failure.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'test-manifest.json'), 'utf8'));
const rel = (p) => path.relative(ROOT, path.resolve(ROOT, p)).split(path.sep).join('/');
const args = process.argv.slice(2);
const arg = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
const problems = [];
const report = [];

function classification() {
  const listed = [
    ...manifest.backend.ci, ...manifest.backend.db.files, ...manifest.backend.dbExcluded.files,
    ...manifest.frontend.ci, ...manifest.browser.ci.files, ...manifest.browser.excluded.files,
  ];
  const seen = new Set();
  for (const f of listed) {
    if (seen.has(f)) problems.push(`test-manifest.json lists ${f} more than once`);
    seen.add(f);
    if (!fs.existsSync(path.join(ROOT, f))) problems.push(`test-manifest.json lists ${f}, which does not exist`);
  }
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const testFiles = tracked.filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) || /(^|\/)__tests__\/.+\.[cm]?[jt]sx?$/.test(f));
  for (const f of testFiles) if (!seen.has(f)) problems.push(`${f} is a test file but is not classified in .github/ci/test-manifest.json`);
  report.push(`classification: ${testFiles.length} tracked test files, ${seen.size} classified ` +
    `(backend CI ${manifest.backend.ci.length}, backend database ${manifest.backend.db.files.length}, ` +
    `backend database excluded ${manifest.backend.dbExcluded.files.length}, ` +
    `frontend CI ${manifest.frontend.ci.length}, browser CI ${manifest.browser.ci.files.length}, browser excluded ${manifest.browser.excluded.files.length})`);
}

function backend(file, list = manifest.backend.ci, label = 'backend', listName = 'backend CI list') {
  if (!fs.existsSync(file)) { problems.push(`${label} results file ${file} is missing (the test run did not complete)`); return; }
  const events = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const perFile = new Map(list.map((f) => [f, { tests: 0, pass: 0 }]));
  for (const e of events) {
    const f = e.file ? rel(e.file) : '(no file)';
    if (!perFile.has(f)) { problems.push(`${label}: a result came from ${f}, which is not in the ${listName}`); continue; }
    if (e.skip) problems.push(`${label}: ${e.kind} "${e.name}" in ${f} was SKIPPED`);
    if (e.todo) problems.push(`${label}: ${e.kind} "${e.name}" in ${f} is TODO`);
    if (e.outcome !== 'pass') problems.push(`${label}: ${e.kind} "${e.name}" in ${f} FAILED${e.error ? ': ' + e.error : ''}`);
    if (e.kind === 'test') { perFile.get(f).tests++; if (e.outcome === 'pass' && !e.skip && !e.todo) perFile.get(f).pass++; }
  }
  let total = 0; let passed = 0;
  for (const [f, c] of perFile) {
    if (!c.tests) problems.push(`${label}: ${f} reported no tests (did not run or did not load)`);
    total += c.tests; passed += c.pass;
    report.push(`${label}  ${f}: ${c.pass}/${c.tests} passed`);
  }
  report.push(`${label} total: ${passed}/${total} tests passed in ${perFile.size} suites; skipped/todo/failed: ${total - passed}`);
}

function frontend(file) {
  if (!fs.existsSync(file)) { problems.push(`frontend results file ${file} is missing (the test run did not complete)`); return; }
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  const expected = new Set(manifest.frontend.ci);
  const ran = new Set();
  let total = 0; let passed = 0;
  for (const s of r.testResults || []) {
    const f = rel(s.name);
    ran.add(f);
    if (!expected.has(f)) problems.push(`frontend: ${f} ran but is not in the frontend CI list`);
    if (s.status !== 'passed') problems.push(`frontend: suite ${f} status is ${s.status}${s.message ? ': ' + String(s.message).split('\n')[0].slice(0, 300) : ''}`);
    const a = s.assertionResults || [];
    if (!a.length) problems.push(`frontend: ${f} reported no tests`);
    let p = 0;
    for (const t of a) {
      if (t.status === 'passed') p++;
      else problems.push(`frontend: "${t.fullName || t.title}" in ${f} is ${String(t.status).toUpperCase()}`);
    }
    total += a.length; passed += p;
    report.push(`frontend ${f}: ${p}/${a.length} passed`);
  }
  for (const f of expected) if (!ran.has(f)) problems.push(`frontend: ${f} is in the CI list but did not run`);
  for (const k of ['numPendingTests', 'numTodoTests', 'numFailedTests', 'numRuntimeErrorTestSuites', 'numFailedTestSuites']) {
    if (r[k]) problems.push(`frontend: Jest reports ${k}=${r[k]}`);
  }
  if (r.success !== true) problems.push('frontend: Jest reports success=false');
  report.push(`frontend total${arg('zone') ? ` [${arg('zone')}]` : ''}: ${passed}/${total} tests passed in ${ran.size} suites (Jest: ${r.numPassedTests} passed, ${r.numPendingTests} pending, ${r.numTodoTests} todo, ${r.numFailedTests} failed)`);
}

function checkZone(zone) {
  const instants = [Date.UTC(2026, 0, 15, 12), Date.UTC(2026, 6, 15, 12), Date.UTC(2026, 10, 9, 0), Date.UTC(2026, 11, 31, 23, 30)];
  const local = (t) => { const d = new Date(t); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].join('-'); };
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }); }
  catch { problems.push(`--zone ${zone} is not a valid time zone`); return; }
  const inZone = (t) => { const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value])); return [p.year, p.month, p.day, p.hour, p.minute].map(Number).join('-'); };
  const differs = instants.filter((t) => local(t) !== inZone(t));
  if (differs.length) problems.push(`time zone: this process is not running in ${zone} (process zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, offset ${new Date(instants[2]).getTimezoneOffset()} min); the TZ setting did not apply`);
  else report.push(`time zone: process verified in ${zone} (offset ${new Date(instants[2]).getTimezoneOffset()} min on 2026-11-09)`);
}

if (arg('zone')) checkZone(arg('zone'));
if (args.includes('--classification')) classification();
if (arg('backend')) backend(path.resolve(arg('backend')));
if (arg('backend-db')) {
  const profile = arg('profile');
  if (!profile || !manifest.backend.db.profiles.includes(profile)) problems.push(`--backend-db needs --profile with one of: ${manifest.backend.db.profiles.join(', ')}`);
  else backend(path.resolve(arg('backend-db')), manifest.backend.db.files, `database[${profile}]`, 'backend database list');
  if (manifest.backend.dbExcluded.files.length) report.push(`NOT COVERED (excluded database suites): ${manifest.backend.dbExcluded.files.join(', ')}`);
}
if (arg('frontend')) frontend(path.resolve(arg('frontend')));
if (arg('browser')) {
  backend(path.resolve(arg('browser')), manifest.browser.ci.files, 'browser', 'browser CI list');
  if (manifest.browser.excluded.files.length) report.push(`NOT COVERED (excluded browser suites): ${manifest.browser.excluded.files.join(', ')}`);
}
if (!report.length && !problems.length) { console.error('usage: --classification | --backend <jsonl> | --backend-db <jsonl> --profile <name> | --frontend <json> | --browser <jsonl>'); process.exit(2); }

for (const l of report) console.log(l);
if (problems.length) {
  console.error(`\nTEST EXECUTION CHECK FAILED (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('\nTEST EXECUTION CHECK PASS: every expected suite ran, no test was skipped, todo or failed.');
