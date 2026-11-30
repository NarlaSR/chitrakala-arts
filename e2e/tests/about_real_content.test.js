'use strict';
// FIX-03 — the owner's real About content (imported read-only from the local development database into the MANUAL retest
// environment with `node scripts/retest/retest-env.js import-about`) must render completely and legibly.
// Read-only: run with E2E_PROFILE=retest. Skipped (not failed) when that environment does not hold the real content.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { CFG, api } = require('../lib/env');

describe('About page with the real content (manual retest environment)', { skip: CFG.name !== 'retest' ? 'set E2E_PROFILE=retest' : false }, () => {
  let browser; let about;
  before(async () => { browser = await launch(); about = (await api('GET', '/api/about')).body; });
  after(async () => { if (browser) await browser.close(); });

  for (const width of [390, 768, 1440]) {
    it(`renders every story paragraph, art form, process, commitment and the story image @${width}px`, async () => {
      assert.ok(about && about.story.paragraphs.length >= 3, 'the real About content is present in this environment');
      const { page, context, consoleErrors } = await newPage(browser, { width });
      try {
        await goto(page, '/about?geo=US');
        await page.waitForLoadState('networkidle');
        const text = await page.innerText('.about-page');
        for (const p of about.story.paragraphs) assert.ok(text.includes(p.slice(0, 50)), `paragraph shown: ${p.slice(0, 40)}`);
        for (const f of about.artForms) assert.ok(text.includes(f.title));
        assert.ok(text.includes(about.process.title) && text.includes(about.commitment.title));
        const img = await page.$eval('.story-image img', (i) => ({ w: i.naturalWidth, h: i.naturalHeight, src: i.currentSrc }));
        assert.ok(img.w > 0 && img.h > 0, 'story image loaded');
        assert.ok(img.src.startsWith('http://localhost:5000/'), 'the image comes from the local backend, not from production: ' + img.src);
        const h = await layoutHealth(page);
        assert.equal(h.horizontalOverflow, false);
        const top = await page.$eval('.about-page', (e) => e.getBoundingClientRect().top);
        const hb = await page.$eval('header', (e) => e.getBoundingClientRect().bottom);
        assert.ok(top >= hb - 1, 'content starts below the header');
        assert.deepEqual(consoleErrors.filter((e) => !/favicon/.test(e)), []);
        await shot(page, 'F-customer', `about-REAL-CONTENT-${width}`);
      } finally { await context.close(); }
    });
  }
});
