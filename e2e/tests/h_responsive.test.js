'use strict';
// Test Group H — responsive visual acceptance. 390 / 768 / 900 / 1440 px, public and admin screens, synthetic data only.
// A screenshot is captured for every page/width, but a page only passes when its LAYOUT is healthy: no horizontal
// page scroll, no content hidden under the fixed header, no broken images, no console errors, the page's own heading present.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth, openRequestList } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');

const WIDTHS = [390, 768, 900, 1440];
const PUBLIC = [
  ['home', '/'], ['category-dot-mandala', '/category/dot-mandala'], ['category-lippan', '/category/lippan-art'],
  ['category-textile', '/category/textile-design'], ['art-sized-G3R-01', '/art/G3R-01'], ['art-sold-out-G3R-03', '/art/G3R-03'],
  ['art-mto-G3R-10', '/art/G3R-10'], ['art-no-image-G3R-18', '/art/G3R-18'], ['art-not-found', '/art/DOES-NOT-EXIST'],
  ['art-hidden-G3R-06', '/art/G3R-06'], ['about', '/about'], ['contact', '/contact'],
];
const ADMIN = [
  ['admin-dashboard', '/ckk-secure-admin/dashboard'], ['admin-physical-inventory', '/ckk-secure-admin/physical-inventory'],
  ['admin-shipments', '/ckk-secure-admin/shipments'], ['admin-shipment-detail', null], ['admin-movements', '/ckk-secure-admin/inventory-movements'],
  ['admin-orders', '/ckk-secure-admin/order-requests'], ['admin-review-queue', '/ckk-secure-admin/review-queue'],
  ['admin-about', '/ckk-secure-admin/about'], ['admin-contact', '/ckk-secure-admin/contact'], ['admin-settings', '/ckk-secure-admin/settings'],
];

describe('Group H — responsive acceptance', () => {
  let browser; let shipmentId;
  before(async () => {
    browser = await launch();
    const { token } = await adminLogin();
    const ships = (await api('GET', '/api/admin/shipments', undefined, token)).body;
    shipmentId = (ships.find((s) => s.status === 'READY_TO_SHIP') || ships[0]).id;
  });
  after(async () => { if (browser) await browser.close(); });

  const run = (group, name, route, admin) => {
    for (const width of WIDTHS) {
      it(`${name} @${width}px`, async () => {
        const { page, context, consoleErrors } = await newPage(browser, { width, height: 900, admin });
        try {
          await goto(page, route);
          const health = await layoutHealth(page);
          await shot(page, `H-responsive/${width}`, `${name}`);
          const problems = [];
          if (health.horizontalOverflow) problems.push(`page scrolls horizontally (scrollWidth ${health.scrollWidth} > ${health.viewport})`);
          if (health.headerOverlap > 4) problems.push(`fixed header covers ${health.headerOverlap}px of the page start`);
          if (health.brokenImages.length) problems.push(`broken images: ${health.brokenImages.join(', ')}`);
          if (health.overflowingElements.length) problems.push(`elements beyond the viewport: ${health.overflowingElements.join('; ')}`);
          // a not-found page legitimately logs the 404 it received
          const notFound = /not-found|hidden/.test(name);
          const errs = consoleErrors.filter((e) => !/favicon/.test(e) && !(notFound && /status code 404|404 [(]Not Found[)]/.test(e)));
          if (errs.length) problems.push(`console errors: ${errs.slice(0, 3).join(' | ')}`);
          const hasHeading = await page.locator('h1, h2').first().isVisible().catch(() => false);
          if (!hasHeading) problems.push('no visible heading');
          assert.deepEqual(problems, [], `${name} @${width}px: ${problems.join(' ; ')}`);
        } finally { await context.close(); }
      });
    }
  };
  // The studio's name and the links shared one row and the links ran over the name at 1024px. Up to 1100px they are in
  // the menu now; on wider screens they are beside the name. Nothing in the header may lie over anything else.
  const headerState = () => {
    const box = (e) => e.getBoundingClientRect();
    const shown = (e) => e.offsetParent && getComputedStyle(e).visibility !== 'hidden';
    const logo = box(document.querySelector('header .logo'));
    const items = [...document.querySelectorAll('header .nav > a, header .nav > .request-cart-btn, header .request-cart-btn--mobile, header .mobile-menu-toggle')].filter(shown).map(box);
    const header = box(document.querySelector('header'));
    return { over: items.filter((r) => r.left < logo.right - 0.5 && r.right > logo.left && r.top < logo.bottom && r.bottom > logo.top).length,
      count: items.length, headerBottom: Math.round(header.bottom), contentTop: Math.round(box(document.querySelector('.main-content > *')).top),
      right: Math.round(Math.max(...items.map((r) => r.right))), vw: document.documentElement.clientWidth };
  };
  for (const width of [320, 768, 820, 1024, 1100, 1101, 1200, 1280, 1366, 1439, 1440]) {
    it(`public header: nothing over the studio's name, links reachable, content clear @${width}px`, async () => {
      const { page, context } = await newPage(browser, { width, height: 900 });
      try {
        await goto(page, '/about');
        const m = await page.evaluate(headerState);
        await shot(page, 'H-responsive/header', `header-${width}`);
        assert.equal(m.over, 0, 'something lies over the name or logo');
        assert.ok(m.right <= m.vw, 'the header reaches past the right edge');
        assert.ok(m.contentTop >= m.headerBottom - 1, `content starts at ${m.contentTop} under a header ending at ${m.headerBottom}`);
        const menu = page.locator('header .mobile-menu-toggle');
        assert.equal(await menu.isVisible(), width <= 1100, 'the menu button is there up to 1100px');
        if (width <= 1100) {
          assert.equal(m.count, 2, 'the request list and the menu button');
          await menu.click();
          await page.locator('header .nav.active a[href="/contact"]').waitFor({ state: 'visible' });
          // The menu slides in: wait until it has arrived, then every link is on screen, under the header, and can be pressed.
          await page.waitForFunction(() => { const s = getComputedStyle(document.querySelector('header .nav.active')); return s.opacity === '1' && /^(none|matrix\(1, 0, 0, 1, 0, 0\))$/.test(s.transform); });
          const links = await page.evaluate(() => {
            const under = document.querySelector('header').getBoundingClientRect().bottom;
            return [...document.querySelectorAll('header .nav.active > a')].map((a) => { const r = a.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return { name: a.textContent.trim(), ok: r.top >= under - 1 && r.bottom <= window.innerHeight && !!hit && a.contains(hit) }; });
          });
          assert.equal(links[0].name, 'Home');
          assert.deepEqual(links.filter((l) => !l.ok).map((l) => l.name), [], 'menu links hidden or covered');
          await shot(page, 'H-responsive/header', `header-${width}-menu`);
        } else {
          assert.ok(m.count > 3, 'the links are beside the name');
          const rows = await page.evaluate(() => {
            const c = [...document.querySelectorAll('header .nav > a, header .nav > .request-cart-btn')].map((e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; });
            return Math.max(...c) - Math.min(...c) > 20 ? 2 : 1;
          });
          assert.equal(rows, 1, 'the links are on one row');
        }
      } finally { await context.close(); }
    });
  }
  for (const width of [390, 768]) {
    it(`request cart modal scrolls and its Submit button is reachable @${width}px (FIX-09)`, async () => {
      const { page, context } = await newPage(browser, { width, height: 640 });
      try {
        await goto(page, '/art/G3R-04');
        await page.click('[data-testid=request-button]');
        await openRequestList(page);
        await page.waitForSelector('.request-cart-modal');
        const m = await page.evaluate(() => {
          const modal = document.querySelector('.request-cart-modal');
          const r = modal.getBoundingClientRect();
          return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, scrollable: modal.scrollHeight > modal.clientHeight, overflowY: getComputedStyle(modal).overflowY };
        });
        assert.ok(m.top >= 0 && m.bottom <= m.vh + 1, `modal (${m.top}-${m.bottom}) fits the ${m.vh}px viewport`);
        if (m.scrollable) assert.ok(/auto|scroll/.test(m.overflowY), 'a modal taller than the screen must scroll');
        await page.locator('.request-details-form button[type=submit]').scrollIntoViewIfNeeded();
        const btn = await page.locator('.request-details-form button[type=submit]').boundingBox();
        assert.ok(btn && btn.y + btn.height <= 640 + 1, 'the submit button can be brought fully into view');
        await shot(page, 'H-responsive/' + width, 'request-cart-modal');
      } finally { await context.close(); }
    });
  }
  for (const [name, route] of PUBLIC) run('public', name, route, false);
  for (const [name, route] of ADMIN) {
    for (const width of WIDTHS) {
      it(`${name} @${width}px`, async () => {
        const { page, context, consoleErrors } = await newPage(browser, { width, height: 900, admin: true });
        try {
          await goto(page, route || `/ckk-secure-admin/shipments/${shipmentId}`);
          const health = await layoutHealth(page);
          await shot(page, `H-responsive/${width}`, name);
          const problems = [];
          if (health.horizontalOverflow) problems.push(`page scrolls horizontally (scrollWidth ${health.scrollWidth} > ${health.viewport})`);
          if (health.brokenImages.length) problems.push(`broken images: ${health.brokenImages.join(', ')}`);
          if (health.overflowingElements.length) problems.push(`elements beyond the viewport: ${health.overflowingElements.join('; ')}`);
          // the page title in the coloured admin bar must be readable (WCAG AA for large text is 3:1; we require 4.5:1)
          const contrast = await page.evaluate(() => {
            const h = document.querySelector('div.admin-header h1'); if (!h) return null;
            const lum = (rgb) => { const [r, g, b] = rgb.match(/[\d.]+/g).slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
            const a = lum(getComputedStyle(h).color); const b = lum(getComputedStyle(h.parentElement).backgroundColor);
            return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 10) / 10;
          });
          if (contrast !== null && contrast < 4.5) problems.push(`admin title contrast ${contrast}:1`);
          const errs = consoleErrors.filter((e) => !/favicon/.test(e));
          if (errs.length) problems.push(`console errors: ${errs.slice(0, 3).join(' | ')}`);
          assert.deepEqual(problems, [], `${name} @${width}px: ${problems.join(' ; ')}`);
        } finally { await context.close(); }
      });
    }
  }
});
