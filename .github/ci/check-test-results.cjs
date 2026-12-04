'use strict';
// ARCH-CICD-01 Phase 1: fail closed on incomplete or skipped test execution.
//
//   node .github/ci/check-test-results.cjs --classification
//   node .github/ci/check-test-results.cjs --backend <node-test.jsonl>
//   node .github/ci/check-test-results.cjs --frontend <jest-results.json>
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
    ...manifest.backend.ci, ...manifest.backend.notInPhase1.files,
    ...manifest.frontend.ci, ...manifest.browser.notInPhase1.files,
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
    `(backend CI ${manifest.backend.ci.length}, backend not in Phase 1 ${manifest.backend.notInPhase1.files.length}, ` +
    `frontend CI ${manifest.frontend.ci.length}, browser not in Phase 1 ${manifest.browser.notInPhase1.files.length})`);
}

function backend(file) {
  if (!fs.existsSync(file)) { problems.push(`backend results file ${file} is missing (the test run did not complete)`); return; }
  const events = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const perFile = new Map(manifest.backend.ci.map((f) => [f, { tests: 0, pass: 0 }]));
  for (const e of events) {
    const f = e.file ? rel(e.file) : '(no file)';
    if (!perFile.has(f)) { problems.push(`backend: a result came from ${f}, which is not in the backend CI list`); continue; }
    if (e.skip) problems.push(`backend: ${e.kind} "${e.name}" in ${f} was SKIPPED`);
    if (e.todo) problems.push(`backend: ${e.kind} "${e.name}" in ${f} is TODO`);
    if (e.outcome !== 'pass') problems.push(`backend: ${e.kind} "${e.name}" in ${f} FAILED${e.error ? ': ' + e.error : ''}`);
    if (e.kind === 'test') { perFile.get(f).tests++; if (e.outcome === 'pass' && !e.skip && !e.todo) perFile.get(f).pass++; }
  }
  let total = 0; let passed = 0;
  for (const [f, c] of perFile) {
    if (!c.tests) problems.push(`backend: ${f} reported no tests (did not run or did not load)`);
    total += c.tests; passed += c.pass;
    report.push(`backend  ${f}: ${c.pass}/${c.tests} passed`);
  }
  report.push(`backend total: ${passed}/${total} tests passed in ${perFile.size} suites; skipped/todo/failed: ${total - passed}`);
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
  report.push(`frontend total: ${passed}/${total} tests passed in ${ran.size} suites (Jest: ${r.numPassedTests} passed, ${r.numPendingTests} pending, ${r.numTodoTests} todo, ${r.numFailedTests} failed)`);
}

if (args.includes('--classification')) classification();
if (arg('backend')) backend(path.resolve(arg('backend')));
if (arg('frontend')) frontend(path.resolve(arg('frontend')));
if (!report.length && !problems.length) { console.error('usage: --classification | --backend <jsonl> | --frontend <json>'); process.exit(2); }

for (const l of report) console.log(l);
if (problems.length) {
  console.error(`\nTEST EXECUTION CHECK FAILED (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('\nTEST EXECUTION CHECK PASS: every expected suite ran, no test was skipped, todo or failed.');
