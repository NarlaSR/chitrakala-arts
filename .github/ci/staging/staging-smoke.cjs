'use strict';
// ARCH-CICD-01 Phase 3: READ-ONLY smoke checks of a deployed backend (hosted staging after a promotion).
//
//   node .github/ci/staging/staging-smoke.cjs --commit <sha> [--base-url <url>] [--wait-seconds 900] [--report-dir <dir>]
//   (local validation only: --base-url http://127.0.0.1:5100 --allow-loopback)
//
// Only GET requests, no credentials, no admin token. The target must be the staging API host from promotion-policy.json
// (https), never a production host. It waits until /api/version reports the expected commit (the deployment finished),
// then checks:
//   health, readiness, release, maintenance flag (reported), public catalogue shape, one artwork, its image, About,
//   Contact and settings answer, an admin endpoint refuses an anonymous request, security headers are present, and no
//   public response carries an obviously private field (password, hash, token, e-mail of a customer).
// Writes staging-smoke.json / .md (counts, release, failures; no response bodies) and the job summary.
const fs = require('node:fs');
const path = require('node:path');

const POLICY = JSON.parse(fs.readFileSync(path.join(__dirname, 'promotion-policy.json'), 'utf8'));
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const COMMIT = String(arg('commit', '')).trim().toLowerCase();
const BASE = new URL(arg('base-url', POLICY.staging.apiBaseUrl));
const WAIT = Number(arg('wait-seconds', '900'));
const REPORT_DIR = path.resolve(arg('report-dir', process.env.RUNNER_TEMP || '.'));
const ALLOW_LOOPBACK = args.includes('--allow-loopback');
const PRIVATE_KEYS = /^(password|password_hash|hash|token|jwt|secret|api_key|customer_email|email_address|admin_.*|.*_password)$/i;

// Which hosts may be contacted. Refused before any request is made.
function targetProblem(u) {
  if (POLICY.productionHosts.includes(u.hostname)) return 'the target is a PRODUCTION host';
  if (ALLOW_LOOPBACK && ['127.0.0.1', 'localhost'].includes(u.hostname) && u.protocol === 'http:') return null;
  if (u.protocol !== 'https:') return 'the target must use https';
  if (!POLICY.staging.allowedHosts.includes(u.hostname)) return 'the target is not an allowed staging host';
  return null;
}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail: ok ? '' : String(detail).slice(0, 200) }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ' — ' + detail}`); };
async function get(p, { json = true } = {}) {
  const u = new URL(p, BASE);
  if (u.host !== BASE.host) throw new Error('refusing a request to another host');
  const r = await fetch(u, { method: 'GET', redirect: 'manual', headers: { Accept: json ? 'application/json' : '*/*' } });
  const body = json ? await r.json().catch(() => undefined) : Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, body };
}
function privateKeysIn(value, found = new Set(), depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return found;
  for (const [k, v] of Object.entries(value)) { if (PRIVATE_KEYS.test(k)) found.add(k); privateKeysIn(v, found, depth + 1); }
  return found;
}

async function main() {
  const problem = targetProblem(BASE);
  if (problem) { console.error(`STAGING SMOKE REFUSED: ${problem}.`); process.exit(2); }
  if (!/^[0-9a-f]{40}$/.test(COMMIT)) { console.error('STAGING SMOKE REFUSED: --commit must be a full 40-character SHA.'); process.exit(2); }
  const startedAt = new Date().toISOString();

  // 1. wait for the release
  let version = null; const end = Date.now() + WAIT * 1000;
  for (;;) {
    try { const v = await get('/api/version'); if (v.status === 200) version = v.body; } catch { /* deploying */ }
    if (version && version.commit === COMMIT) break;
    if (Date.now() > end) break;
    await new Promise((r) => setTimeout(r, 15000));
  }
  check('the deployed backend reports the promoted commit (/api/version)', version && version.commit === COMMIT,
    `reported ${version ? version.commit || 'no commit' : 'no answer'} after ${WAIT}s`);

  // 2. read-only checks (run even when the release check failed, so the report shows the whole picture)
  const safe = async (name, fn) => { try { await fn(); } catch (e) { check(name, false, e.message); } };
  await safe('liveness (/api/health)', async () => { const r = await get('/api/health'); check('liveness (/api/health)', r.status === 200 && r.body && r.body.status === 'ok', `HTTP ${r.status}`); });
  await safe('readiness (/api/health/ready)', async () => { const r = await get('/api/health/ready'); check('readiness: the database answers (/api/health/ready)', r.status === 200 && r.body && r.body.status === 'ready', `HTTP ${r.status}`); });
  let maintenance = null;
  await safe('maintenance flag', async () => { const r = await get('/api/config/maintenance-mode'); maintenance = r.body && r.body.maintenanceMode; check('maintenance flag answers (/api/config/maintenance-mode)', r.status === 200 && typeof maintenance === 'boolean', `HTTP ${r.status}`); });
  let artworks = [];
  await safe('public catalogue', async () => {
    const r = await get('/api/artworks');
    artworks = Array.isArray(r.body) ? r.body : [];
    check('public catalogue answers with artworks (/api/artworks)', r.status === 200 && artworks.length > 0 && artworks.every((a) => a && a.id && a.title), `HTTP ${r.status}, ${artworks.length} artworks`);
    const keys = privateKeysIn(r.body);
    check('the public catalogue carries no private field', keys.size === 0, [...keys].join(', '));
  });
  await safe('one artwork', async () => {
    if (!artworks.length) return check('one artwork answers (/api/artworks/:id)', false, 'no artwork to check');
    const a = artworks[0];
    const r = await get(`/api/artworks/${encodeURIComponent(a.id)}`);
    check('one artwork answers (/api/artworks/:id)', r.status === 200 && r.body && r.body.id === a.id, `HTTP ${r.status}`);
    const withImage = artworks.find((x) => x.image && /\/api\/images\/artworks\//.test(x.image));
    if (withImage) {
      const im = await get(`/api/images/artworks/${encodeURIComponent(withImage.id)}`, { json: false });
      check('an artwork image is served from staging (/api/images/artworks/:id)', im.status === 200 && /^image\//.test(im.headers.get('content-type') || '') && im.body.length > 100, `HTTP ${im.status}`);
      const imageHost = new URL(withImage.image, BASE).hostname;
      check('artwork image addresses do not point at production', !POLICY.productionHosts.includes(imageHost), 'an image address names a production host');
    }
  });
  for (const [label, p] of [['About', '/api/about'], ['Contact', '/api/contact'], ['site settings', '/api/settings']]) {
    await safe(label, async () => {
      const r = await get(p);
      check(`${label} answers (${p})`, r.status === 200 && r.body && typeof r.body === 'object', `HTTP ${r.status}`);
      const keys = privateKeysIn(r.body);
      check(`${label} carries no private field`, keys.size === 0, [...keys].join(', '));
    });
  }
  await safe('admin refuses anonymous', async () => {
    const r = await get('/api/admin/order-requests');
    check('an admin endpoint refuses an anonymous request (/api/admin/order-requests)', r.status === 401 || r.status === 403, `HTTP ${r.status}`);
  });
  await safe('security headers', async () => {
    const r = await get('/api/health');
    check('security headers are present', r.headers.get('x-frame-options') === 'DENY' && r.headers.get('x-content-type-options') === 'nosniff', 'missing X-Frame-Options or X-Content-Type-Options');
  });

  const passed = results.filter((r) => r.ok).length;
  const result = passed === results.length ? 'PASS' : 'FAIL';
  const report = { kind: 'staging-smoke (read-only)', result, target: BASE.origin, expectedCommit: COMMIT,
    reportedCommit: version ? version.commit : null, maintenanceMode: maintenance, publicArtworks: artworks.length,
    startedAt, finishedAt: new Date().toISOString(), passed, total: results.length, checks: results };
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  fs.writeFileSync(path.join(REPORT_DIR, 'staging-smoke.json'), JSON.stringify(report, null, 1));
  const md = [`## Staging smoke (read-only): ${result}`, '', `Target ${BASE.origin} · expected \`${COMMIT}\` · reported \`${report.reportedCommit || 'none'}\``,
    `Maintenance mode: ${maintenance === null ? 'unknown' : maintenance ? 'ON' : 'off'} · public artworks: ${artworks.length}`, '',
    '| Check | Result |', '|---|---|', ...results.map((r) => `| ${r.name} | ${r.ok ? 'pass' : 'FAIL: ' + r.detail.replace(/\|/g, '/')} |`), '',
    `**${passed}/${results.length} checks passed.**`].join('\n');
  fs.writeFileSync(path.join(REPORT_DIR, 'staging-smoke.md'), md + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(`\nSTAGING SMOKE ${result}: ${passed}/${results.length}`);
  process.exit(result === 'PASS' ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error(`STAGING SMOKE FAILED: ${e.message}`); process.exit(1); });
module.exports = { targetProblem, privateKeysIn };
