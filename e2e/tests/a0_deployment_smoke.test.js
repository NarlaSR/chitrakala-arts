'use strict';
// ARCH-CICD-01 Phase 3 — deployment smoke (READ-ONLY). Runs first. Proves that the environment under test is the release
// it claims to be and that the browser cannot reach anything outside the environment under test.
//   * backend: GET /api/version reports a commit (E2E_EXPECT_COMMIT, when given, exactly); GET /api/health/ready is 200;
//   * frontend: <html data-release> carries the same commit (when E2E_EXPECT_COMMIT is given);
//   * home page renders with no console error and no failed request;
//   * a request to a non-loopback address, or to a local port that is not this environment's, is aborted inside the browser.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto } = require('../lib/browser');
const { api, CFG, BACK, backendAddressFor } = require('../lib/env');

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

  it('A0.3 a request outside the environment under test (another host, or another local port) is blocked inside the browser', async () => {
    const ctx = await newPage(browser, { width: 1024 });
    try {
      await goto(ctx.page, '/?geo=US');
      const attempt = (url) => ctx.page.evaluate(async (u) => {
        try { await fetch(u, { mode: 'no-cors' }); return 'reached'; } catch { return 'blocked'; }
      }, url);
      // a reserved .invalid host: the request is aborted by the browser policy before any DNS lookup or connection
      assert.equal(await attempt('https://production-endpoint.invalid/api/health'), 'blocked');
      assert.ok(ctx.blockedRequests.some((u) => u.startsWith('https://production-endpoint.invalid/')), 'recorded as blocked');
      // a loopback port that is not this environment's (for example another local environment's backend)
      const other = [5000, 5999].find((p) => p !== CFG.front && p !== CFG.back);
      assert.equal(await attempt(`http://localhost:${other}/api/health`), 'blocked');
      assert.ok(ctx.blockedRequests.some((u) => u.startsWith(`http://localhost:${other}/`)), 'other local port recorded as blocked');
      // the frontend's own /api/ requests go straight to the backend under test (never through the development server's proxy)
      assert.equal(backendAddressFor(`http://localhost:${CFG.front}/api/images/artworks/X1?t=1`), `${BACK}/api/images/artworks/X1?t=1`);
      assert.equal(backendAddressFor(`http://localhost:${CFG.front}/static/js/main.js`), null);
    } finally { await ctx.context.close(); }
  });
});
