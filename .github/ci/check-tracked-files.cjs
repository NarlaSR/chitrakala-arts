'use strict';
// ARCH-CICD-01 Phase 1: fail if Git tracks a file that must never be committed: environment files, database dumps and
// backups, private keys and certificates, or credential files. Exceptions are in security-allowlist.json ("trackedFiles"),
// pinned to the exact blob (or, for an env file, to its allowed keys). Only paths and rule names are printed, never contents.
//
//   node .github/ci/check-tracked-files.cjs
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = process.env.CI_SCAN_ROOT ? path.resolve(process.env.CI_SCAN_ROOT) : path.resolve(__dirname, '..', '..'); // CI_SCAN_ROOT: self-test only
const allow = JSON.parse(fs.readFileSync(path.join(__dirname, 'security-allowlist.json'), 'utf8')).trackedFiles || [];
const git = (a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const BY_NAME = [
  { rule: 'env-file', test: (b) => /^\.env(\..+)?$/i.test(b) && !/^\.env\.(example|sample|template)$/i.test(b) },
  { rule: 'env-file', test: (b) => /\.env$/i.test(b) && b.toLowerCase() !== '.env' && !/\.(example|sample|template)\.env$/i.test(b) },
  { rule: 'database-dump', test: (b) => /\.(backup|dump|pgdump|bak|sql\.gz|sql\.bz2|sql\.xz|sql\.zip|backup\.json)$/i.test(b) },
  { rule: 'database-file', test: (b) => /\.(sqlite3?|db|mdb|accdb)$/i.test(b) },
  { rule: 'private-key-or-certificate', test: (b) => /\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|asc|gpg)$/i.test(b) || /^id_(rsa|dsa|ecdsa|ed25519)$/i.test(b) },
  { rule: 'credentials-file', test: (b) => /^(credentials?|secrets?|service[-_]?account[^/]*)\.(json|ya?ml|txt|csv|ini)$/i.test(b) || /^\.(npmrc|pgpass|netrc|git-credentials)$/i.test(b) },
];
// By content (text and binary): PostgreSQL custom-format archives, plain-text pg_dump output, and data loads.
const BY_CONTENT = [
  { rule: 'database-dump', test: (buf) => buf.subarray(0, 5).toString('latin1') === 'PGDMP' },
  { rule: 'database-dump', test: (buf, f) => /\.sql$/i.test(f) && /-- PostgreSQL database dump|^COPY [\w."]+ \([^)]*\) FROM stdin;/m.test(buf.toString('utf8')) },
];

const problems = [];
const lines = git(['ls-files', '-s', '-z']).split('\0').filter(Boolean);
let checked = 0; let allowed = 0;
for (const l of lines) {
  const [meta, file] = l.split('\t');
  const blob = meta.split(' ')[1];
  const base = path.posix.basename(file);
  const abs = path.join(ROOT, file);
  const hits = new Set(BY_NAME.filter((r) => r.test(base)).map((r) => r.rule));
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    const buf = fs.readFileSync(abs);
    for (const r of BY_CONTENT) if (r.test(buf, file)) hits.add(r.rule);
  }
  checked++;
  for (const rule of hits) {
    const a = allow.find((x) => x.path === file && x.rule === rule);
    if (!a) { problems.push(`${file}: ${rule} must not be committed`); continue; }
    if (a.blob && a.blob !== blob) { problems.push(`${file}: ${rule} exception is pinned to another version of the file; the change needs review`); continue; }
    if (a.allowedKeys) {
      const keys = fs.readFileSync(abs, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#')).map((x) => x.replace(/^export\s+/, '').split('=')[0].trim());
      const extra = keys.filter((k) => !a.allowedKeys.includes(k));
      if (extra.length) { problems.push(`${file}: ${rule} exception allows only ${a.allowedKeys.join(', ')}; it now also sets ${extra.length} other key(s): ${extra.join(', ')}`); continue; }
    }
    allowed++;
  }
}
for (const a of allow) if (!lines.some((l) => l.split('\t')[1] === a.path)) console.log(`note: exception for ${a.path} is no longer needed (the file is not tracked)`);

console.log(`${checked} tracked files checked; ${allowed} reviewed exception(s) in use.`);
if (problems.length) {
  console.error(`\nTRACKED-FILE CHECK FAILED (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  console.error('Remove the file from the commit (git rm --cached <file>) and add it to .gitignore. Rotate any credential it contained.');
  process.exit(1);
}
console.log('TRACKED-FILE CHECK PASS: no environment files, database dumps, keys or credential files outside the reviewed exceptions.');
