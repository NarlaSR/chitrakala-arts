'use strict';
// ARCH-CICD-01 Phase 3 — deployment smoke (READ-ONLY). Runs first. Proves that the environment under test is the release
// it claims to be and that the browser cannot reach anything but loopback.
//   * backend: GET /api/version reports a commit (E2E_EXPECT_COMMIT, when given, exactly); GET /api/health/ready is 200;
//   * frontend: <html data-release> carries the same commit (when E2E_EXPECT_COMMIT is given);
//   * home page renders with no console error and no failed request;
//   * a request to any non-loopback address is aborted inside the browser before it leaves the machine.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto } = require('../lib/browser');
const { api } = require('../lib/env');

const EXPECT = process.env.E2E_EXPECT_COMMIT || null;

describe('A0 — deployment smoke (read-only)', () => {
  let browser;
  before(async () => { browser = await launch(); });
  after(async () => { if (browser) await browser.close(); });

  it('A0.1 the backend reports its release and is ready', async () => {
    const v = await api('GET', '/api/version');
    assert.equal(v.status, 200);
    assert.equal(v.body.service, 'chitrakala-arts-api');
    if (EXPECT) assert.equal(v.body.commit, EXPECT, 'backend commit');
    else assert.ok(v.body.commit === null || /^[0-9a-f]{40}$/.test(v.body.commit));
    const r = await api('GET', '/api/health/ready');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { status: 'ready', database: 'ok' });
  });

  it('A0.2 the frontend carries its release and the home page renders cleanly', async () => {
    const ctx = await newPage(browser, { width: 1440 });
    try {
      await goto(ctx.page, '/?geo=US');
      const release = await ctx.page.getAttribute('html', 'data-release');
      if (EXPECT) assert.equal(release, EXPECT, 'frontend commit');
      else assert.ok(release === 'unknown' || /^[0-9a-f]{40}$/.test(release), `data-release ${release}`);
      assert.ok(await ctx.page.locator('header').count() > 0, 'header rendered');
      assert.deepEqual(ctx.consoleErrors, [], 'console errors');
      assert.deepEqual(ctx.failedRequests, [], 'failed requests');
      assert.deepEqual(ctx.blockedRequests, [], 'the page itself requested nothing outside loopback');
    } finally { await ctx.context.close(); }
  });

  it('A0.3 a request to a non-loopback address is blocked inside the browser', async () => {
    const ctx = await newPage(browser, { width: 1024 });
    try {
      await goto(ctx.page, '/?geo=US');
      // a reserved .invalid host: the request is aborted by the browser policy before any DNS lookup or connection
      const outcome = await ctx.page.evaluate(async () => {
        try { await fetch('https://production-endpoint.invalid/api/health', { mode: 'no-cors' }); return 'reached'; } catch { return 'blocked'; }
      });
      assert.equal(outcome, 'blocked');
      assert.ok(ctx.blockedRequests.some((u) => u.startsWith('https://production-endpoint.invalid/')), 'recorded as blocked');
    } finally { await ctx.context.close(); }
  });
});
