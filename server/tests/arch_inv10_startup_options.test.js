'use strict';
// ARCH-INV-10 Gate 3 Step 1 - SKIP_DB_INIT opt-in startup switch.
// Run: node --test --test-concurrency=1 server/tests/arch_inv10_startup_options.test.js
// DATABASE-FREE: loads only server/startupOptions.js (pure) and reads server.js as TEXT. It never requires
// server.js, db.js or pg, opens no connection and starts no server.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { evaluateSkipDbInit } = require('../startupOptions');
const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

describe('evaluateSkipDbInit (pure parsing)', () => {
  const skip = (v) => evaluateSkipDbInit({ SKIP_DB_INIT: v });

  it('absent, null, empty or whitespace-only -> normal startup (no skip, no error)', () => {
    for (const env of [{}, undefined, null, { SKIP_DB_INIT: undefined }, { SKIP_DB_INIT: null }, { SKIP_DB_INIT: '' }, { SKIP_DB_INIT: '   ' }, { SKIP_DB_INIT: '\t\n' }]) {
      assert.deepEqual(evaluateSkipDbInit(env), { skip: false });
    }
  });
  it('"true" (any case, surrounding whitespace ignored) -> skip', () => {
    for (const v of ['true', 'TRUE', 'True', ' true ', 'true\n', '\tTrUe  ']) {
      assert.deepEqual(skip(v), { skip: true }, JSON.stringify(v));
    }
  });
  it('"false" (any case, whitespace ignored) -> normal startup', () => {
    for (const v of ['false', 'FALSE', ' False ', 'false\r\n']) assert.deepEqual(skip(v), { skip: false }, JSON.stringify(v));
  });
  it('any other non-empty value THROWS (fail closed), never skipping and never falling back', () => {
    for (const v of ['1', 'yes', 'on', 'y', 'enabled', 'tru', 'truee', 'true,false', 'skip', '0', 'null', 'undefined', 'ture', 'no', 'off', 'tru e', '"true"', "'true'"]) {
      assert.throws(() => skip(v), (e) => { assert.equal(e.code, 'INVALID_SKIP_DB_INIT', v); return true; }, v);
    }
  });
  it('the error is clear and never echoes the value (it could be a mis-pasted secret)', () => {
    const secretish = 'sup3r-s3cret-Token-abc123';
    assert.throws(() => skip(secretish), (e) => {
      assert.match(e.message, /Invalid SKIP_DB_INIT value/);
      assert.match(e.message, /Allowed values: unset\/empty, "false"/);
      assert.match(e.message, /Refusing to start/);
      assert.ok(!e.message.includes(secretish), 'value must not appear in the message');
      assert.ok(!e.message.includes('s3cret'));
      return true;
    });
  });
  it('is independent of NODE_ENV and of other variables', () => {
    for (const NODE_ENV of ['production', 'development', 'test', undefined]) {
      assert.deepEqual(evaluateSkipDbInit({ SKIP_DB_INIT: 'true', NODE_ENV }), { skip: true });
      assert.deepEqual(evaluateSkipDbInit({ SKIP_DB_INIT: 'false', NODE_ENV }), { skip: false });
      assert.deepEqual(evaluateSkipDbInit({ NODE_ENV }), { skip: false });
      assert.throws(() => evaluateSkipDbInit({ SKIP_DB_INIT: 'yes', NODE_ENV }));
    }
  });
  it('does not read process.env itself (takes the env as an argument)', () => {
    const before = process.env.SKIP_DB_INIT; process.env.SKIP_DB_INIT = 'true';
    try { assert.equal(evaluateSkipDbInit({}).skip, false); } finally { if (before === undefined) delete process.env.SKIP_DB_INIT; else process.env.SKIP_DB_INIT = before; }
  });
});

describe('startServer wiring (static, server.js as text)', () => {
  const s = src.indexOf('const startServer = async () => {');
  const e = src.indexOf('startServer();', s);
  const block = src.slice(s, e);

  it('startServer block found and the helper is imported from ./startupOptions', () => {
    assert.ok(s > 0 && e > s);
    assert.match(src, /const \{ evaluateSkipDbInit \} = require\('\.\/startupOptions'\);/);
  });
  it('the decision comes from evaluateSkipDbInit(process.env) only, with no NODE_ENV involvement', () => {
    assert.match(block, /const dbInit = evaluateSkipDbInit\(process\.env\);/);
    assert.doesNotMatch(block, /NODE_ENV/);
  });
  it('initializeDatabase and initializeDefaultAdmin are each called exactly once, only in the else branch', () => {
    assert.equal((block.match(/await initializeDatabase\(\)/g) || []).length, 1);
    assert.equal((block.match(/await initializeDefaultAdmin\(\)/g) || []).length, 1);
    const ifSkip = block.indexOf('if (dbInit.skip) {');
    const elseAt = block.indexOf('} else {', ifSkip);
    const listen = block.indexOf('app.listen(');
    assert.ok(ifSkip > 0 && elseAt > ifSkip && listen > elseAt);
    const skipBranch = block.slice(ifSkip, elseAt);
    const elseBranch = block.slice(elseAt, listen);
    assert.doesNotMatch(skipBranch, /initializeDatabase|initializeDefaultAdmin/);
    assert.match(elseBranch, /await initializeDatabase\(\)/);
    assert.match(elseBranch, /await initializeDefaultAdmin\(\)/);
  });
  it('normal path is unchanged: same log lines and the same order (database, then admin)', () => {
    const a = block.indexOf("console.log('Initializing database...')");
    const b = block.indexOf('await initializeDatabase()');
    const c = block.indexOf("console.log('Running data migration...')");
    const d = block.indexOf('await initializeDefaultAdmin()');
    assert.ok(a > 0 && a < b && b < c && c < d);
  });
  it('the skip branch logs a clear warning and says it does not make the connection read-only', () => {
    assert.match(block, /SKIP_DB_INIT=true: database initialization and default admin setup are INTENTIONALLY SKIPPED/);
    assert.match(block, /does not make it read-only/);
  });
  it('an invalid value aborts startup before ANY database work or listening (evaluated first, inside the try)', () => {
    const tryAt = block.indexOf('try {');
    const evalAt = block.indexOf('evaluateSkipDbInit(process.env)');
    assert.ok(tryAt >= 0 && evalAt > tryAt, 'evaluation is inside the try so the error handler catches it');
    for (const later of ["console.log('Initializing database...')", 'await initializeDatabase()', 'await initializeDefaultAdmin()', 'app.listen(PORT']) {
      assert.ok(block.indexOf(later) > evalAt, `${later} must come after the evaluation`);
    }
    assert.ok(block.indexOf('} catch (error) {') > block.indexOf('app.listen(PORT'));
  });
  it('there is no fallback path: the old "ambiguous -> warn and run normally" branch is gone', () => {
    assert.doesNotMatch(block, /ambiguous/);
    assert.doesNotMatch(block, /Running normal database initialization/);
  });
  it('app.listen is reached on both paths and the error handler (exit 1) is unchanged', () => {
    const listen = block.indexOf('app.listen(PORT');
    const elseClose = block.indexOf('}', block.indexOf('await initializeDefaultAdmin()'));
    assert.ok(listen > elseClose, 'listen is after the if/else, so both paths start the server');
    assert.match(block, /console\.error\('Failed to start server:', error\);\s*process\.exit\(1\);/);
  });
  it('db.js initialization SQL and the default-admin routine are untouched by this switch', () => {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'db.js'), 'utf8'), /SKIP_DB_INIT/);
    const admin = src.slice(src.indexOf('const initializeDefaultAdmin = async () => {'), src.indexOf('// Input validation helpers'));
    assert.doesNotMatch(admin, /SKIP_DB_INIT|evaluateSkipDbInit/);
  });
});
