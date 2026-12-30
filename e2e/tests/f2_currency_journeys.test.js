'use strict';
// SUP-CUR-1..3 / W9 / W10.2 — the same price everywhere in the customer journey for India, the United States and another country.
// For each country: artwork page list, size selector, request cart, confirmation page and the stored quote must show one amount.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, openRequestList, waitForConfirmation } = require('../lib/browser');
const { adminLogin, api, publicApi } = require('../lib/env');
const { connect, requireDisposable } = require('../lib/db');

describe('Currency journeys (US / IN / GB / Puerto Rico)', () => {
  let browser; let token; let pool; let art;
  before(async () => { requireDisposable(); browser = await launch(); token = (await adminLogin()).token; pool = connect(); art = (await publicApi('/api/artworks/G3R-02')).body;
    art.price_inr = (await api('GET', '/api/admin/artworks', undefined, token)).body.find((a) => a.id === 'G3R-02').price_inr; });
  after(async () => { if (browser) await browser.close(); if (pool) await pool.end(); });

  const gb = (usd) => (Math.round(Math.round(Number(usd) * 100) * 115 / 100) / 100).toFixed(2);
  const cases = [
    { from: 'US', want: () => `$${Number(art.price_usd).toFixed(2)}`, forbid: /₹/, currency: 'USD' },
    { from: 'IN', want: () => 'Contact us for pricing', forbid: /[$₹]\s?\d/, currency: null }, // inquiry-only since 2026-12-27
    { from: 'GB', want: () => `$${gb(art.price_usd)}`, forbid: /₹/, currency: 'USD' },
    // D1-TERRITORY: a US territory is given the United States price, with no international markup.
    { from: 'PR', want: () => `$${Number(art.price_usd).toFixed(2)}`, forbid: /₹/, currency: 'USD' },
  ];
  for (const c of cases) {
    it(`${c.from}: page, cart, confirmation and stored quote agree`, async () => {
      const ctx = await newPage(browser, { width: 1280, country: c.from });
      const { page } = ctx;
      try {
        await goto(page, '/art/G3R-02');
        const want = c.want();
        const info = await page.innerText('.art-details-content');
        assert.ok(info.includes(want), `page shows ${want}`);
        assert.ok(!c.forbid.test(await page.innerText('.art-details-content')), `no wrong-currency symbol on the page (${c.from})`);
        await page.click('[data-testid=request-button]');
        await openRequestList(page);
        const cart = await page.innerText('.request-cart-modal');
        assert.ok(cart.includes(want), `cart shows ${want}`);
        assert.ok(!c.forbid.test(cart), 'no wrong-currency symbol in the cart');
        await page.fill('.request-details-form input[type=text]', 'E2E Currency');
        await page.fill('.request-details-form input[type=email]', `e2e-${c.from.toLowerCase()}@example.invalid`);
        await page.click('.request-details-form button[type=submit]');
        await waitForConfirmation(page);
        const conf = await page.innerText('body');
        assert.ok(conf.includes(want), `confirmation shows ${want}`);
        assert.ok(!c.forbid.test(await page.innerText('main')), 'no wrong-currency symbol on the confirmation');
        await shot(page, 'F-customer', `journey-${c.from}-confirmation`);
        const order = (await api('GET', '/api/admin/order-requests', undefined, token)).body.find((o) => o.customer_email === `e2e-${c.from.toLowerCase()}@example.invalid`);
        const d = (await api('GET', `/api/admin/order-requests/${order.id}`, undefined, token)).body;
        assert.equal(d.items[0].quoted_currency, c.currency);
        assert.equal(d.items[0].quote_country_code, c.from);
        assert.equal(Number(d.items[0].snapshot_price_inr), Number(art.price_inr), 'the INR snapshot is unchanged');
        assert.equal(Number(d.items[0].snapshot_price_usd), Number(art.price_usd), 'the base USD snapshot is unmarked');
        if (c.currency) assert.equal(`$${Number(d.items[0].quoted_unit_price).toFixed(2)}`, want, 'the stored quote is exactly what the customer saw');
        else assert.equal(d.items[0].quoted_unit_price, null, 'nothing is quoted to an India inquiry');
        // admin screen shows the same quote
        const adminCtx = await newPage(browser, { width: 1280, admin: true });
        try {
          await goto(adminCtx.page, '/ckk-secure-admin/order-requests');
          await adminCtx.page.locator('tr', { hasText: `#${order.id}` }).first().locator('.or-btn-view').click();
          await adminCtx.page.waitForSelector('[data-testid=line-quote]');
          assert.ok((await adminCtx.page.innerText('[data-testid=line-quote]')).includes(c.currency ? want : 'India inquiry: no price was quoted to the customer.'), 'admin order line shows the stored quote, or that none was given');
        } finally { await adminCtx.context.close(); }
      } finally { await ctx.context.close(); }
    });
  }

  it('W10.2 a legacy single-price artwork opens with its single price and free-text dimensions (US)', async () => {
    const g14 = (await publicApi('/api/artworks/G3R-14')).body;
    const ctx = await newPage(browser, { width: 1280 });
    try {
      await goto(ctx.page, '/art/G3R-14');
      const text = await ctx.page.innerText('.art-specifications');
      assert.ok(text.includes(`$${Number(g14.price_usd).toFixed(2)}`) && text.includes(g14.dimensions));
      assert.equal(await ctx.page.locator('#request-size-select').count(), 0, 'no size selector for an unsized artwork');
    } finally { await ctx.context.close(); }
  });

  it('W1.4 the dashboard offers every navigation button', async () => {
    const ctx = await newPage(browser, { width: 1440, admin: true });
    try {
      await goto(ctx.page, '/ckk-secure-admin/dashboard');
      const text = await ctx.page.innerText('.admin-actions');
      for (const label of ['Inventory Sync', 'Review Queue', 'Order Requests', 'Shipments', 'Physical Inventory', 'Inventory Movements', 'Manage Categories', 'About', 'Contact', 'Settings', 'View Site']) {
        assert.ok(new RegExp(label.replace(/\s+/g, '\\s+'), 'i').test(text), `button "${label}"`);
      }
    } finally { await ctx.context.close(); }
  });
});
