'use strict';
// Test Group H — responsive visual acceptance. 390 / 768 / 900 / 1440 px, public and admin screens, synthetic data only.
// A screenshot is captured for every page/width, but a page only passes when its LAYOUT is healthy: no horizontal
// page scroll, no content hidden under the fixed header, no broken images, no console errors, the page's own heading present.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { adminLogin, api } = require('../lib/env');

const WIDTHS = [390, 768, 900, 1440];
const NARROW_DESKTOP = [820, 1024, 1100]; // the header is checked at these widths too (FIX-09)
const PUBLIC = [
  ['home', '/?geo=US'], ['category-dot-mandala', '/category/dot-mandala?geo=US'], ['category-lippan', '/category/lippan-art?geo=US'],
  ['category-textile', '/category/textile-design?geo=US'], ['art-sized-G3R-01', '/art/G3R-01?geo=GB'], ['art-sold-out-G3R-03', '/art/G3R-03?geo=US'],
  ['art-mto-G3R-10', '/art/G3R-10?geo=US'], ['art-no-image-G3R-18', '/art/G3R-18?geo=US'], ['art-not-found', '/art/DOES-NOT-EXIST?geo=US'],
  ['art-hidden-G3R-06', '/art/G3R-06?geo=US'], ['about', '/about?geo=US'], ['contact', '/contact?geo=US'],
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
  for (const width of [820, 900, 1024, 1100, 1440]) {
    it(`public header stays on one row and clears the content @${width}px (FIX-09)`, async () => {
      const { page, context } = await newPage(browser, { width, height: 900 });
      try {
        await goto(page, '/about?geo=US');
        const m = await page.evaluate(() => {
          const items = [...document.querySelectorAll('.nav > a, .nav > .request-cart-btn')].map((e) => e.getBoundingClientRect());
          const header = document.querySelector('header').getBoundingClientRect();
          const first = document.querySelector('.main-content > *').getBoundingClientRect();
          return { rows: (() => { const c = items.map((r) => r.top + r.height / 2); return Math.max(...c) - Math.min(...c) > 20 ? 2 : 1; })(), count: items.length, headerBottom: Math.round(header.bottom), contentTop: Math.round(first.top),
                   navRight: Math.round(Math.max(...items.map((r) => r.right))), vw: document.documentElement.clientWidth };
        });
        await shot(page, 'H-responsive/header', `header-${width}`);
        assert.equal(m.rows, 1, `nav links and cart are on ${m.rows} rows`);
        assert.ok(m.navRight <= m.vw, 'nav reaches past the right edge');
        assert.ok(m.contentTop >= m.headerBottom - 1, `content starts at ${m.contentTop} under a header ending at ${m.headerBottom}`);
      } finally { await context.close(); }
    });
  }
  for (const width of [390, 768]) {
    it(`request cart modal scrolls and its Submit button is reachable @${width}px (FIX-09)`, async () => {
      const { page, context } = await newPage(browser, { width, height: 640 });
      try {
        await goto(page, '/art/G3R-04?geo=US');
        await page.click('[data-testid=request-button]');
        await page.locator('.request-cart-btn:visible').first().click();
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
