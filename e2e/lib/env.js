'use strict';
// Test-environment access for the browser acceptance tests. SYNTHETIC DATA ONLY, scratch database only.
//
//   E2E_PROFILE=e2e (default)  -> independent automated environment: frontend :3100, backend :5100, database chitrakala_scratch_e2e
//   E2E_PROFILE=retest         -> the manual retest environment: frontend :3000, backend :5000 (read-only tests only!)
//
// The throwaway admin password is read from the state folder (never printed, never logged) and exchanged for a token ONCE
// per run; the token is cached for a short time so the login limiter (5 per 15 minutes) is never a problem.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROFILE = process.env.E2E_PROFILE || 'e2e';
const CFG = PROFILE === 'staging'
  ? { name: 'staging', front: 3200, back: 5200, state: path.join(os.homedir(), '.chitrakala-gate3b-staging'), db: 'railway' }
  : PROFILE === 'retest'
  ? { name: 'retest', front: 3000, back: 5000, state: path.join(os.homedir(), '.chitrakala-gate3a-retest'), db: 'chitrakala_scratch_retest' }
  : { name: 'e2e', front: 3100, back: 5100, state: path.join(os.homedir(), '.chitrakala-gate3a-e2e'), db: 'chitrakala_scratch_e2e' };

const FRONT = `http://localhost:${CFG.front}`;
const BACK = `http://127.0.0.1:${CFG.back}`;

// ARCH-CICD-01 Phase 3. In CI (CI or GITHUB_ACTIONS set) only the disposable e2e profile may run: the manual retest
// environment does not exist there, and the "staging" profile (a local backend on the hosted staging database, Gate 3B)
// must never run from a CI runner. Hosted environments are checked over HTTP by the staging verification workflow.
const IN_CI = !!(process.env.CI || process.env.GITHUB_ACTIONS);
if (IN_CI && CFG.name !== 'e2e') throw new Error(`E2E_PROFILE=${CFG.name} is not allowed in CI (only the disposable e2e profile is).`);

// Hosts the browser and the test process may reach. Local profiles: loopback only, so a test can never reach a
// production or staging endpoint, even through a URL baked into the frontend build. Requests to anything else are
// aborted and reported as failed requests.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
function isAllowedUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (['data:', 'blob:', 'about:'].includes(u.protocol)) return true;
  if (CFG.name === 'staging') return true; // Gate 3B tooling, never in CI (refused above)
  return ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) && LOOPBACK_HOSTS.has(u.hostname);
}
const EVIDENCE = process.env.E2E_EVIDENCE_DIR   // default: <artifact root>\ARCH-INV-10\Evidence\Gate3A_Automated_Evidence_<date>
  || require('path').join(require('../../server/scripts/lib/artifactPaths').artifactDir('Evidence'), `Gate3A_Automated_Evidence_${new Date().toISOString().slice(0, 10)}`);

function password() {
  const s = JSON.parse(fs.readFileSync(path.join(CFG.state, 'state.json'), 'utf8'));
  if (!s.adminPassword) throw new Error('no throwaway admin password in the state folder');
  return s.adminPassword;
}

async function adminLogin() {
  if (CFG.name === 'staging') {
    // the local test backend uses a throwaway JWT secret kept in the state folder: sign a short-lived admin token locally, so no real
    // staging admin password is ever needed or read
    const secret = JSON.parse(fs.readFileSync(path.join(CFG.state, 'state.json'), 'utf8')).jwt;
    const jwt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'jsonwebtoken'));
    const user = { id: 1, username: 'admin', role: 'admin' };
    return { token: jwt.sign(user, secret, { expiresIn: '2h' }), user, at: Date.now() };
  }
  const cache = path.join(CFG.state, 'e2e-token.json');
  try {
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    if (Date.now() - c.at < 20 * 60 * 1000) return c;
  } catch { /* no cache */ }
  const r = await fetch(`${BACK}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: password() }) });
  if (!r.ok) throw new Error(`admin login failed: HTTP ${r.status}`);
  const j = await r.json();
  const c = { token: j.token, user: j.user, at: Date.now() };
  fs.writeFileSync(cache, JSON.stringify(c));
  return c;
}

async function api(method, url, body, token) {
  if (!isAllowedUrl(BACK + url)) throw new Error('refusing: the API address is not a loopback address');
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(BACK + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: json };
}

module.exports = { CFG, FRONT, BACK, EVIDENCE, IN_CI, isAllowedUrl, adminLogin, api };
