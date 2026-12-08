'use strict';
// Runs the whole browser acceptance suite from a FRESH disposable environment:
//   node e2e/run-all.js            reset the e2e environment (database chitrakala_scratch_e2e, ports 5100/3100), then run every test file
//   node e2e/run-all.js --no-reset run against the environment as it is (only read-only files are repeatable)
// The manual retest environment (database chitrakala_scratch_retest, ports 5000/3000) is never touched.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ORDER = ['a0_deployment_smoke', 'f_customer_pages', 'h_responsive', 'admin_screens', 'f2_currency_journeys', 'p0_mto_and_compat', 'p0_shipment_to_sale', 'p0_b1_historical_arrival', 'c_orders', 'inv11_invoicing', 'inv11_corrections', 'z_login_limit'];   // read-only first, order-changing last
const env = { ...process.env, RETEST_PROFILE: 'e2e', E2E_PROFILE: 'e2e' };

if (!process.argv.includes('--no-reset')) {
  console.log('Resetting the disposable e2e environment (this takes a few minutes)...');
  const r = spawnSync(process.execPath, ['scripts/retest/retest-env.js', 'reset'], { cwd: path.join(ROOT, 'server'), env, stdio: 'inherit' });
  if (r.status !== 0) { console.error('reset failed'); process.exit(1); }
}
fs.rmSync(path.join(os.homedir(), '.chitrakala-gate3a-e2e', 'e2e-token.json'), { force: true });

const results = [];
for (const name of ORDER) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', '--test-timeout=300000', `tests/${name}.test.js`], { cwd: __dirname, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const out = (r.stdout || '') + (r.stderr || '');
  const n = (k) => Number((new RegExp(`^# ${k} (\\d+)`, 'm').exec(out) || [0, 0])[1]);
  results.push({ file: name, tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), seconds: Math.round((Date.now() - t0) / 1000) });
  fs.writeFileSync(path.join(require('../server/scripts/lib/artifactPaths').artifactDir('Logs'), `e2e-${name}.log`), out);
  console.log(`${name}: ${n('pass')}/${n('tests')} passed, ${n('fail')} failed (${results[results.length - 1].seconds}s)`);
}
const total = results.reduce((a, r) => ({ tests: a.tests + r.tests, pass: a.pass + r.pass, fail: a.fail + r.fail }), { tests: 0, pass: 0, fail: 0 });
console.log(`TOTAL: ${total.pass}/${total.tests} passed, ${total.fail} failed`);
fs.writeFileSync(path.join(__dirname, 'last-run.json'), JSON.stringify({ at: new Date().toISOString(), results, total }, null, 1));
process.exit(total.fail === 0 ? 0 : 1);
