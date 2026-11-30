'use strict';
// W11.6 — the login limiter (5 attempts per 15 minutes). Runs LAST: it deliberately exhausts the limiter of the DISPOSABLE
// backend, so it is only ever pointed at the automated environment (never the manual retest environment).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { BACK } = require('../lib/env');
const { requireDisposable } = require('../lib/db');

describe('Login limiter', () => {
  it('after the allowed attempts, further logins are refused with 429 and a clear message, and nothing leaks', async () => {
    requireDisposable();
    let last;
    for (let i = 0; i < 8; i++) {
      last = await fetch(`${BACK}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: `wrong-${i}` }) });
      if (last.status === 429) break;
      assert.equal(last.status, 401, `attempt ${i + 1} is a plain refusal`);
    }
    assert.equal(last.status, 429);
    const body = await last.json();
    assert.match(body.error, /Too many login attempts/);
    assert.ok(!('token' in body));
  });
});
