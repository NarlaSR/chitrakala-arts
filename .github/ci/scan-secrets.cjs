'use strict';
// ARCH-CICD-01 Phase 1: secret scan. Dependency-free and offline. It NEVER prints a matched value, only the rule, the location
// and a short fingerprint (first 8 hex characters of the SHA-256 of the match) so that a finding can be identified and
// allowlisted without exposing it.
//
//   node .github/ci/scan-secrets.cjs --tree                 every tracked text file as it is now
//   node .github/ci/scan-secrets.cjs --range <a>..<b>       every line added by every commit in the range (a secret added and
//                                                           removed again inside the range is still found)
//   node .github/ci/scan-secrets.cjs --ci-range             the range of the current GitHub event (pull request or push),
//                                                           read from GITHUB_EVENT_PATH; never from interpolated workflow text
//
// Known false positives are listed by rule, path and fingerprint in security-allowlist.json ("secretFindings").
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = process.env.CI_SCAN_ROOT ? path.resolve(process.env.CI_SCAN_ROOT) : path.resolve(__dirname, '..', '..'); // CI_SCAN_ROOT: self-test only
const allow = JSON.parse(fs.readFileSync(path.join(__dirname, 'security-allowlist.json'), 'utf8')).secretFindings || [];
const git = (a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
const fp = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 8);

const PLACEHOLDER = /^(\*+|x+|\.+|…|password|passwd|pass|pwd|secret|changeme|change_me|example|sample|test|postgres|user|username|your[_-]?\w*|my[_-]?\w*|<.*>|\[.*\]|\{.*\}|\$\{?.*\}?|%.*%|redacted|hidden|placeholder|\w*_here)$/i;
// whole host names that are documentation placeholders (a real host such as db.provider.net is never excluded)
const PLACEHOLDER_HOST = /^(host|hostname|server|db|database|dbhost|your[\w.-]*|example(\.\w+)?|<.*>|\$\{?\w+\}?)$/i;
const isLoopback =(h) => /^(localhost|127\.0\.0\.1|::1|\[::1\])$/i.test(h);
const mixed = (s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
const entropy = (s) => { const n = {}; for (const ch of s) n[ch] = (n[ch] || 0) + 1; return Object.values(n).reduce((e, c) => e - (c / s.length) * Math.log2(c / s.length), 0); };

// Each rule returns the matched secret text (never printed) or null.
const RULES = [
  { id: 'private-key-block', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'resend-api-key', re: /\bre_[A-Za-z0-9_]{20,}/g, ok: mixed },
  { id: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: 'stripe-live-key', re: /\b[rs]k_live_[A-Za-z0-9]{16,}/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'sendgrid-api-key', re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { id: 'llm-api-key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/g, ok: mixed },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/g },
  { // connection string with an inline password for a non-loopback host
    id: 'database-url-with-password',
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/([^\s:@/'"`]+):([^\s@'"`]+)@([^\s/'"`:?]+)/g,
    ok: (_s, m) => !PLACEHOLDER.test(decodeURIComponent(safe(m[2]))) && !isLoopback(m[3]) && !PLACEHOLDER_HOST.test(m[3]),
  },
  { // NAME=value or "name": "value" for secret-looking names, high-entropy values only, in configuration-like files
    id: 'secret-assignment',
    files: /(^|\/)(\.env[^/]*|[^/]*\.(json|ya?ml|toml|ini|properties|cfg|conf|npmrc))$/i,
    re: /["']?\b([A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|AUTH)[A-Z0-9_]*)\b["']?\s*[:=]\s*["']?([^\s"'#,}]{16,})/gi,
    ok: (_s, m) => !PLACEHOLDER.test(m[2]) && !/^\$|process\.env|secrets\./.test(m[2]) && entropy(m[2]) >= 3.5,
    value: (m) => m[2],
  },
];
function safe(s) { try { decodeURIComponent(s); return s; } catch { return ''; } }

function scanLine(file, lineNo, line, where, out) {
  if (line.length > 20000) line = line.slice(0, 20000);
  for (const r of RULES) {
    if (r.files && !r.files.test(file)) continue;
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(line))) {
      const secret = r.value ? r.value(m) : m[0];
      if (r.ok && !r.ok(secret, m)) continue;
      const f = { rule: r.id, path: file, line: lineNo, fingerprint: fp(secret), where };
      if (allow.some((a) => a.rule === f.rule && a.path === f.path && a.fingerprint === f.fingerprint)) continue;
      out.push(f);
    }
  }
}

const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

function scanTree() {
  const out = [];
  const files = git(['ls-files', '-z']).split('\0').filter(Boolean);
  let scanned = 0;
  for (const f of files) {
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs) || fs.statSync(abs).size > 5 * 1024 * 1024) continue;
    const buf = fs.readFileSync(abs);
    if (isBinary(buf)) continue;
    scanned++;
    buf.toString('utf8').split(/\r?\n/).forEach((l, i) => scanLine(f, i + 1, l, 'tree', out));
  }
  return { out, summary: `${scanned} tracked text files scanned (${files.length} tracked files)` };
}

function scanRange(range) {
  const out = [];
  const commits = git(['rev-list', '--no-merges', range]).split('\n').filter(Boolean);
  for (const c of commits) {
    const diff = git(['show', '--format=', '--unified=0', '--no-color', '--no-ext-diff', '--diff-filter=ACMR', c]);
    let file = null; let n = 0;
    for (const l of diff.split('\n')) {
      if (l.startsWith('+++ ')) { file = l === '+++ /dev/null' ? null : l.slice(6); continue; }
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l);
      if (h) { n = Number(h[1]); continue; }
      if (file && l.startsWith('+')) { scanLine(file, n, l.slice(1), `commit ${c.slice(0, 7)}`, out); n++; }
    }
  }
  return { out, summary: `${commits.length} commits in ${range} scanned (added lines)` };
}

function ciRange() {
  const ev = process.env.GITHUB_EVENT_PATH ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const exists = (sha) => { try { git(['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };
  const name = process.env.GITHUB_EVENT_NAME;
  if (name === 'pull_request' && ev.pull_request) return `${ev.pull_request.base.sha}..${ev.pull_request.head.sha}`;
  if (name === 'push' && ev.before && !/^0+$/.test(ev.before) && exists(ev.before)) return `${ev.before}..${ev.after}`;
  // new branch, force push or manual run: everything not yet on main
  return exists('origin/main') ? 'origin/main..HEAD' : 'HEAD~1..HEAD';
}

const args = process.argv.slice(2);
const results = [];
if (args.includes('--tree')) results.push(scanTree());
const ri = args.indexOf('--range');
if (ri >= 0) results.push(scanRange(args[ri + 1]));
if (args.includes('--ci-range')) results.push(scanRange(ciRange()));
if (!results.length) { console.error('usage: --tree | --range <a>..<b> | --ci-range'); process.exit(2); }

const findings = results.flatMap((r) => r.out);
for (const r of results) console.log(r.summary);
if (findings.length) {
  console.error(`\nSECRET SCAN FAILED: ${findings.length} possible secret(s). Values are not shown.`);
  for (const f of findings) console.error(`  - ${f.rule} at ${f.path}:${f.line} (${f.where}) fingerprint ${f.fingerprint}`);
  console.error('Remove the value and rotate it if it is real. If it is a false positive, add its rule, path and fingerprint to .github/ci/security-allowlist.json.');
  process.exit(1);
}
console.log(`SECRET SCAN PASS: no possible secrets found (${RULES.length} rules; ${allow.length} allowlisted fingerprint(s)).`);
