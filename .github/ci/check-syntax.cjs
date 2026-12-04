'use strict';
// ARCH-CICD-01 Phase 1: syntax validation (node --check) of every tracked Node.js file outside the React app: the server,
// its scripts and tests, the browser test harness and these CI scripts. The React app (src/) is checked by its own build.
// Nothing is executed and no module is loaded.
//
//   node .github/ci/check-syntax.cjs
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const files = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.cjs', '*.mjs'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter(Boolean).filter((f) => !f.startsWith('src/') && !f.startsWith('public/'));
const failed = [];
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) failed.push(`${f}\n${(r.stderr || '').split('\n').slice(0, 6).join('\n')}`);
}
const byArea = files.reduce((m, f) => { const k = f.split('/')[0]; m[k] = (m[k] || 0) + 1; return m; }, {});
console.log(`${files.length} files checked: ${Object.entries(byArea).map(([k, v]) => `${k} ${v}`).join(', ')}`);
if (!files.some((f) => f === 'server/server.js')) { console.error('SYNTAX CHECK FAILED: server/server.js was not found among the checked files.'); process.exit(1); }
if (failed.length) { console.error(`\nSYNTAX CHECK FAILED (${failed.length}):\n` + failed.join('\n\n')); process.exit(1); }
console.log('SYNTAX CHECK PASS');
