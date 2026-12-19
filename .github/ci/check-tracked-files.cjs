'use strict';
// ARCH-CICD-01 Phase 1: fail if Git tracks a file that must never be committed: environment files, database dumps and
// backups, private keys and certificates, or credential files. Exceptions are in security-allowlist.json ("trackedFiles"),
// pinned to the exact blob (or, for an env file, to its allowed keys). Only paths and rule names are printed, never contents.
//
//   node .github/ci/check-tracked-files.cjs                    every tracked file as it is now
//   node .github/ci/check-tracked-files.cjs --range <a>..<b>   also every file added or changed by every commit in the range
//                                                             (a file added and removed again inside it is still found)
//   node .github/ci/check-tracked-files.cjs --ci-range         the range of the current GitHub event (pull request or push)
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = process.env.CI_SCAN_ROOT ? path.resolve(process.env.CI_SCAN_ROOT) : path.resolve(__dirname, '..', '..'); // CI_SCAN_ROOT: self-test only
const allow = JSON.parse(fs.readFileSync(path.join(__dirname, 'security-allowlist.json'), 'utf8')).trackedFiles || [];
const git = (a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

const BY_NAME = [
  { rule: 'env-file', test: (b) => /^\.env(\..+)?$/i.test(b) && !/^\.env\.(example|sample|template)$/i.test(b) },
  { rule: 'env-file', test: (b) => /\.env$/i.test(b) && b.toLowerCase() !== '.env' && !/\.(example|sample|template)\.env$/i.test(b) },
  { rule: 'database-dump', test: (b) => /\.(backup|dump|pgdump|bak|dmp|backup\.json)$/i.test(b) },
  { rule: 'database-dump', test: (b) => /\.(backup|dump|pgdump|bak|dmp|sql)\.(gz|bz2|xz|zip|7z|zst|tar)$/i.test(b) || /\.(backup|dump|pgdump)\.tar\.gz$/i.test(b) },
  { rule: 'database-dump', test: (b, f) => /^backup_\d{4}-\d{2}-\d{2}.*\.json$/i.test(b) || (/^server\/backups\//i.test(f) && b !== '.gitkeep') }, // server/backup.js output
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
let checked = 0; let allowed = 0;

// One version of one file. `read` returns its content, or null when there is none to inspect.
function inspect(file, blob, read, where) {
  const base = path.posix.basename(file);
  const hits = new Set(BY_NAME.filter((r) => r.test(base, file)).map((r) => r.rule));
  const buf = read();
  if (buf) for (const r of BY_CONTENT) if (r.test(buf, file)) hits.add(r.rule);
  for (const rule of hits) {
    const a = allow.find((x) => x.path === file && x.rule === rule);
    if (!a) { problems.push(`${file}: ${rule} must not be committed${where}`); continue; }
    if (a.blob && a.blob !== blob) { problems.push(`${file}: ${rule} exception is pinned to another version of the file; the change needs review${where}`); continue; }
    if (a.allowedKeys) {
      const keys = (buf ? buf.toString('utf8') : '').split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !x.startsWith('#')).map((x) => x.replace(/^export\s+/, '').split('=')[0].trim());
      const extra = keys.filter((k) => !a.allowedKeys.includes(k));
      if (extra.length) { problems.push(`${file}: ${rule} exception allows only ${a.allowedKeys.join(', ')}; it now also sets ${extra.length} other key(s): ${extra.join(', ')}${where}`); continue; }
    }
    if (!where) allowed++;
  }
}

const lines = git(['ls-files', '-s', '-z']).split('\0').filter(Boolean);
for (const l of lines) {
  const [meta, file] = l.split('\t');
  const abs = path.join(ROOT, file);
  inspect(file, meta.split(' ')[1], () => (fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null), '');
  checked++;
}

// Every commit in the range, merges compared with their first parent.
function ciRange() {
  const ev = process.env.GITHUB_EVENT_PATH ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const exists = (sha) => { try { git(['cat-file', '-e', `${sha}^{commit}`]); return true; } catch { return false; } };
  const name = process.env.GITHUB_EVENT_NAME;
  if (name === 'pull_request' && ev.pull_request) return `${ev.pull_request.base.sha}..${ev.pull_request.head.sha}`;
  if (name === 'push' && ev.before && !/^0+$/.test(ev.before) && exists(ev.before)) return `${ev.before}..${ev.after}`;
  return exists('origin/main') ? 'origin/main..HEAD' : 'HEAD~1..HEAD';
}

const args = process.argv.slice(2);
const at = args.indexOf('--range');
const range = at >= 0 ? args[at + 1] : args.includes('--ci-range') ? ciRange() : null;
if (at >= 0 && !range) { console.error('usage: [--range <a>..<b> | --ci-range]'); process.exit(2); }
if (range) {
  const commits = git(['rev-list', '--parents', range]).split('\n').filter(Boolean);
  const seen = new Set();
  for (const line of commits) {
    const [commit, parent] = line.split(' ');
    const out = git(['diff-tree', '-r', '-z', '--no-commit-id', '--no-renames', '--diff-filter=AMT', ...(parent ? [parent, commit] : ['--root', commit])]).split('\0');
    for (let i = 0; i + 1 < out.length; i += 2) {
      const [, mode, , blob] = out[i].split(' ');
      const file = out[i + 1];
      if (mode === '160000' || seen.has(`${blob} ${file}`)) continue;
      seen.add(`${blob} ${file}`);
      inspect(file, blob, () => execFileSync('git', ['cat-file', 'blob', blob], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 }), ` (commit ${commit.slice(0, 7)})`);
    }
  }
  console.log(`${commits.length} commits in ${range} checked (added and changed files).`);
}
for (const a of allow) if (!lines.some((l) => l.split('\t')[1] === a.path)) console.log(`note: exception for ${a.path} is no longer needed (the file is not tracked)`);

console.log(`${checked} tracked files checked; ${allowed} reviewed exception(s) in use.`);
if (problems.length) {
  console.error(`\nTRACKED-FILE CHECK FAILED (${problems.length}):`);
  for (const p of problems) console.error('  - ' + p);
  console.error('Remove the file from the commit (git rm --cached <file>) and add it to .gitignore. If an earlier commit is named, take it out of that commit too. Rotate any credential it contained.');
  process.exit(1);
}
console.log('TRACKED-FILE CHECK PASS: no environment files, database dumps, keys or credential files outside the reviewed exceptions.');
