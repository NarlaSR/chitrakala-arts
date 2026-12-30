'use strict';
// Test Group F — customer-facing pages (synthetic fixtures). Every assertion compares what the PAGE shows with what the API/database
// says, and every page gets a full-page screenshot. Runs against the automated environment (E2E_PROFILE=e2e).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, setNetwork, goto, shot, layoutHealth, openRequestList, waitForConfirmation } = require('../lib/browser');
const { adminLogin, api, publicApi, FRONT } = require('../lib/env');

const AMOUNT = /[$₹]\s?\d/;
// Amounts in the raw data a visitor's browser received, whatever the page then shows.
const AMOUNT_IN_DATA = /"(price|price_inr|price_usd|quoted_unit_price|quoted_line_total|quote_total)"\s*:\s*"?\d|₹|\$\s?\d/;
const watchData = (page) => {
  const bodies = [];
  page.on('response', (r) => { if (/\/api\/(store|artworks|categories|settings|about|contact|order-requests)/.test(r.url())) bodies.push(r.text().then((t) => [r.url(), t], () => [r.url(), ''])); });
  return { withAmounts: async () => (await Promise.all(bodies)).filter(([, t]) => AMOUNT_IN_DATA.test(t)).map(([u]) => u), count: () => bodies.length };
};

describe('Group F — customer-facing pages', () => {
  let browser; let token; let publicArts; let aboutApi; let contactApi;
  before(async () => {
    browser = await launch();
    token = (await adminLogin()).token;
    publicArts = (await api('GET', '/api/artworks')).body;
    aboutApi = (await api('GET', '/api/about')).body;
    contactApi = (await api('GET', '/api/contact')).body;
  });
  after(async () => { if (browser) await browser.close(); });

  const withPage = async (opts, fn) => {
    const ctx = await newPage(browser, opts);
    try { return await fn(ctx); } finally { await ctx.context.close(); }
  };

  it('F1 home and every public category show exactly the public artworks, none of the hidden / review-pending ones', async () => {
    const all = (await api('GET', '/api/admin/artworks', undefined, token)).body;
    const hiddenIds = all.filter((a) => !publicArts.some((p) => p.id === a.id)).map((a) => a.id);
    assert.ok(hiddenIds.length >= 7, 'fixtures include hidden and review-pending artworks');
    for (const cat of ['dot-mandala', 'lippan-art', 'textile-design']) {
      await withPage({ width: 1440 }, async ({ page }) => {
        await goto(page, `/category/${cat}`);
        await shot(page, 'F-customer', `category-${cat}`);
        const shown = await page.$$eval('.art-card-link', (as) => as.map((a) => a.getAttribute('href').replace('/art/', '')));
        const expected = publicArts.filter((a) => a.category === cat).map((a) => a.id).sort();
        assert.deepEqual([...shown].sort(), expected, `category ${cat}`);
        for (const id of hiddenIds) assert.ok(!shown.includes(id), `${id} must not be listed`);
      });
    }
  });

  it('F2 real image, portrait, landscape and missing-image cards: whole picture or the placeholder, never a broken image', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/category/dot-mandala');
      const h = await layoutHealth(page);
      assert.deepEqual(h.brokenImages, [], 'no broken image');
      const imgs = await page.$$eval('.art-card-image img', (is) => is.map((i) => ({ w: i.naturalWidth, h: i.naturalHeight, fit: getComputedStyle(i).objectFit, src: i.currentSrc.slice(-40) })));
      assert.ok(imgs.length > 0 && imgs.every((i) => i.w > 0 && i.h > 0));
      assert.ok(imgs.every((i) => i.fit !== 'fill'), 'images are not stretched');
    });
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/art/G3R-02');          // landscape synthetic image
      await shot(page, 'F-customer', 'art-landscape-G3R-02');
      await goto(page, '/art/G3R-10');          // no image -> placeholder
      const src = await page.$eval('.art-details-image img', (i) => ({ w: i.naturalWidth, src: i.currentSrc }));
      assert.ok(src.w > 0, 'the placeholder graphic loaded');
      await shot(page, 'F-customer', 'art-placeholder-G3R-10');
    });
  });

  it('F3 sized artwork: size selection updates the label, price and button per size (GB pricing)', async () => {
    await withPage({ width: 1440, country: 'GB' }, async ({ page }) => {
      await goto(page, '/art/G3R-01');
      const art = (await publicApi('/api/artworks/G3R-01')).body;
      const expectGb = (usd) => `$${(Math.round(usd * 100 * 115 / 100) / 100).toFixed(2)}`;
      const list = (await page.$$eval('.art-specifications li', (ls) => ls.map((l) => l.innerText))).join('\n');
      for (const s of art.sizes) assert.ok(list.includes(expectGb(Number(s.price_usd))), `${s.size_label} shows ${expectGb(Number(s.price_usd))}`);
      assert.ok(!/15%|markup/i.test(list), 'D-4: the percentage is not stated to customers');
      const options = await page.$$eval('#request-size-select option', (os) => os.map((o) => o.textContent));
      assert.equal(options.length, art.sizes.length);
      const byLabel = Object.fromEntries(art.sizes.map((s, i) => [s.size_label, { s, i }]));
      // Small: In Stock -> "Add to request list"; Large: unavailable -> "Request Availability"
      await page.selectOption('#request-size-select', String(byLabel.Small.i));
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /In Stock — Small/);
      assert.match(await page.textContent('[data-testid=request-button]'), /Add to/i);
      await page.selectOption('#request-size-select', String(byLabel.Large.i));
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /Unavailable — Large/i);
      assert.match(await page.textContent('[data-testid=request-button]'), /Request Availability/i);
      await shot(page, 'F-customer', 'art-sized-G3R-01-large-unavailable');
    });
  });

  it('F4 sold-out, made-to-order, not-found and hidden pages', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/art/G3R-03');
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /Unavailable/i);
      assert.ok(await page.isVisible('[data-testid=artwork-unavailable-note]'));
      await goto(page, '/art/G3R-10');
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /Made to Order/i);
      for (const id of ['DOES-NOT-EXIST', 'G3R-06', 'G3R-08']) {
        await goto(page, `/art/${id}`);
        const text = await page.innerText('body');
        assert.match(text, /not found/i, id);
        assert.ok(!/Hidden Piece|Review Piece|synthetic fixture/i.test(text), `${id}: no data about the artwork is shown`);
      }
      await shot(page, 'F-customer', 'art-not-found-hidden');
    });
  });

  it('F5 request flow: add to request, cart shows the quote, submit, confirmation, and the stored quote matches what the customer saw', async () => {
    await withPage({ width: 1440, country: 'GB' }, async ({ page }) => {
      await goto(page, '/art/G3R-04');
      const art = (await publicApi('/api/artworks/G3R-04')).body;
      const expected = `$${(Math.round(Number(art.price_usd) * 100 * 115 / 100) / 100).toFixed(2)}`;
      await page.click('[data-testid=request-button]');
      await openRequestList(page);
      const total = await page.textContent('[data-testid=request-total]');
      assert.ok(total.includes(expected), `cart total ${total} should include ${expected}`);
      // invalid email / empty name are stopped before anything is created
      const before = (await api('GET', '/api/admin/order-requests', undefined, token)).body.length;
      await page.fill('.request-details-form input[type=text]', '');
      await page.fill('.request-details-form input[type=email]', 'not-an-email');
      await page.click('.request-details-form button[type=submit]');
      assert.equal((await api('GET', '/api/admin/order-requests', undefined, token)).body.length, before, 'no order from invalid input');
      // valid submission
      await page.fill('.request-details-form input[type=text]', 'E2E Customer');
      await page.fill('.request-details-form input[type=email]', 'e2e-customer@example.invalid');
      await page.click('.request-details-form button[type=submit]');
      await waitForConfirmation(page);
      await shot(page, 'F-customer', 'request-confirmation');
      assert.ok((await page.innerText('body')).includes(expected));
      const orders = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
      assert.equal(orders.length, before + 1);
      const detail = (await api('GET', `/api/admin/order-requests/${orders[0].id}`, undefined, token)).body;
      assert.equal(detail.items[0].quoted_currency, 'USD');
      assert.equal(`$${Number(detail.items[0].quoted_unit_price).toFixed(2)}`, expected);
      assert.equal(detail.items[0].quote_country_code, 'GB');
      assert.equal(detail.status, 'NEW');
      assert.equal(detail.items[0].physical_inventory_id, null, 'a request never reserves inventory');
    });
  });

  it('F5b from India: no amount on the page or in the data, whatever the visitor saved or added to the address (phone and desktop)', async () => {
    for (const width of [390, 1440]) {
      await withPage({ width, country: 'IN' }, async ({ page, context, failedRequests }) => {
        const data = watchData(page);
        const lookups = [];
        page.on('request', (r) => { if (/api\/user\/location|country\.is|ip-api|ipapi|ipinfo/.test(r.url())) lookups.push(r.url()); });
        // what an earlier version of the site, or a curious visitor, may have left in the browser
        await context.addInitScript(() => {
          localStorage.setItem('pricingCountry', 'US');
          if (!sessionStorage.getItem('ck_seeded')) {
            sessionStorage.setItem('ck_seeded', '1');
            sessionStorage.setItem('orderRequestCart', JSON.stringify([{ artwork_id: 'G3R-04', artwork_size_id: null, title: 'Saved earlier', price_usd: 99, price_inr: 4000, priced: true }]));
          }
          // any amount that ever appears, even for one frame
          window.__amountSeen = false;
          new MutationObserver(() => { if (/[$₹]\s?\d/.test(document.body ? document.body.textContent : '')) window.__amountSeen = true; })
            .observe(document, { subtree: true, childList: true, characterData: true });
        });
        await goto(page, '/art/G3R-04?geo=US&country=US');
        await page.waitForSelector('[data-testid=pricing-prompt]');
        const details = await page.innerText('.art-details');
        assert.ok(!AMOUNT.test(details) && !/Shipping and taxes|Change country/i.test(await page.innerText('main')), `no amount, chooser or price notice: ${details}`);
        assert.equal((details.match(/Contact us for pricing/g) || []).length, 1, 'the pricing prompt appears once');
        assert.equal(await page.locator('[data-testid=pricing-note]').count(), 0);
        await shot(page, 'F-customer', `art-from-india-${width}`);
        assert.ok(await page.isDisabled('[data-testid=request-button]'), 'the piece saved earlier is already in the list');
        await openRequestList(page);
        const list = await page.innerText('.request-cart-modal');
        assert.ok(list.includes('Contact us for pricing') && !AMOUNT.test(list), `request list: ${list}`);
        assert.equal(await page.locator('[data-testid=request-total]').count(), 0, 'no total');
        await shot(page, 'F-customer', `request-list-from-india-${width}`);
        await page.fill('.request-details-form input[type=text]', 'E2E Visitor');
        await page.fill('.request-details-form input[type=email]', `e2e-in-${width}@example.invalid`);
        await page.click('.request-details-form button[type=submit]');
        await waitForConfirmation(page);
        await page.waitForFunction(() => document.querySelector('main').innerText.includes('Contact us for pricing'));
        assert.ok(!AMOUNT.test(await page.innerText('main')));
        await shot(page, 'F-customer', `request-confirmation-from-india-${width}`);
        const orders = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
        const item = (await api('GET', `/api/admin/order-requests/${orders.find((o) => o.customer_email === `e2e-in-${width}@example.invalid`).id}`, undefined, token)).body.items[0];
        assert.deepEqual([item.quote_country_code, item.quoted_currency, item.quoted_unit_price], ['IN', null, null], 'saved without a quote');
        assert.equal(await page.evaluate(() => window.__amountSeen), false, 'no amount was drawn at any moment');
        assert.ok(data.count() > 0, 'the responses were inspected');
        assert.deepEqual(await data.withAmounts(), [], 'no amount in any response');
        assert.deepEqual(lookups, []);
        assert.deepEqual((await layoutHealth(page)).brokenImages, []);
        assert.deepEqual(failedRequests.filter((x) => !/ERR_ABORTED/.test(x)), []);
      });
    }
  });

  it('F5c the connection changes while the site is open: prices follow it, the list is kept, and nothing stale is sent (phone and desktop)', async () => {
    const art = (await publicApi('/api/artworks/G3R-04')).body;
    const usd = `$${Number(art.price_usd).toFixed(2)}`;
    for (const width of [390, 1440]) {
      await withPage({ width }, async ({ page, context }) => {
        const prompt = () => page.waitForSelector('[data-testid=pricing-prompt]');
        const priced = () => page.waitForFunction((want) => document.querySelector('.art-details')?.innerText.includes(want), usd);
        const orderCount = async () => (await api('GET', '/api/admin/order-requests', undefined, token)).body.length;
        await goto(page, '/art/G3R-04');
        await priced();
        assert.match(await page.innerText('.art-details'), /Price excludes shipping and applicable taxes\./);
        assert.match(await page.innerText('[data-testid=pricing-note]'), /Prices are in US dollars \(\$\)\. Shipping and taxes are not included\./);
        await page.click('[data-testid=request-button]');

        // history navigation after the network changed: the earlier page does not bring its price back
        await goto(page, '/about');
        await setNetwork(context, 'IN');
        await page.goBack({ waitUntil: 'networkidle' });
        await prompt();
        assert.ok(!AMOUNT.test(await page.innerText('.art-details')), 'no price after going back');
        await setNetwork(context, 'US');
        await page.reload({ waitUntil: 'networkidle' });
        await priced();

        // an old tab: the list is open and priced, the network becomes India, and the visitor presses Send
        await openRequestList(page);
        await page.waitForFunction((want) => document.querySelector('[data-testid=request-total]')?.textContent.includes(want), usd);
        await page.fill('.request-details-form input[type=text]', 'E2E Traveller');
        await page.fill('.request-details-form input[type=email]', `e2e-travel-${width}@example.invalid`);
        await setNetwork(context, 'IN');
        const before = await orderCount();
        await page.click('.request-details-form button[type=submit]');
        await page.getByText('Prices are not shown for your current connection.', { exact: false }).waitFor();
        assert.equal(await orderCount(), before, 'nothing was saved with the stale price');
        await page.waitForFunction(() => document.querySelector('.request-cart-item-price')?.textContent === 'Contact us for pricing');
        assert.ok(!AMOUNT.test(await page.innerText('.request-cart-modal')), 'the stale amounts are gone');
        assert.equal(await page.inputValue('.request-details-form input[type=email]'), `e2e-travel-${width}@example.invalid`, 'the draft is kept');
        await shot(page, 'F-customer', `request-list-network-changed-${width}`);

        // back on the earlier network: a focus check restores the current price before anything is sent
        await setNetwork(context, 'US');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForFunction((want) => document.querySelector('[data-testid=request-total]')?.textContent.includes(want), usd);
        await setNetwork(context, 'IN');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => document.querySelector('.request-cart-item-price')?.textContent === 'Contact us for pricing');
        await page.click('.request-details-form button[type=submit]');
        await waitForConfirmation(page);
        assert.equal(await orderCount(), before + 1);
      });
    }
  });

  it('F5d the website relay is missing or the location is unknown: no prices, and an inquiry still goes through', async () => {
    for (const relay of ['missing', 'unknown location']) {
      await withPage({ width: 390, country: relay === 'missing' ? 'US' : null }, async ({ page, context }) => {
        if (relay === 'missing') await context.route('**/api/store/**', (r) => r.fulfill({ status: 404, contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }));
        await goto(page, '/art/G3R-04');
        await page.waitForSelector('[data-testid=pricing-prompt]');
        assert.ok(!AMOUNT.test(await page.innerText('.art-details')), relay);
        await page.click('[data-testid=request-button]');
        await openRequestList(page);
        const email = `e2e-${relay.replace(' ', '-')}@example.invalid`;
        await page.fill('.request-details-form input[type=text]', 'E2E Visitor');
        await page.fill('.request-details-form input[type=email]', email);
        await page.click('.request-details-form button[type=submit]');
        await waitForConfirmation(page);
        const orders = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
        const item = (await api('GET', `/api/admin/order-requests/${orders.find((o) => o.customer_email === email).id}`, undefined, token)).body.items[0];
        assert.deepEqual([item.quote_country_code, item.quoted_unit_price], ['ZZ', null], relay);
      });
    }
  });

  it('F6 About page shows the saved content (synthetic or real) completely, below the header', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/about');
      await shot(page, 'F-customer', 'about');
      const text = await page.innerText('.about-page');
      for (const p of aboutApi.story.paragraphs) assert.ok(text.includes(p.slice(0, 60)), `paragraph shown: ${p.slice(0, 30)}`);
      for (const f of aboutApi.artForms) assert.ok(text.includes(f.title), `art form ${f.title}`);
      assert.ok(text.includes(aboutApi.process.title) && text.includes(aboutApi.commitment.title));
      assert.ok(!/being prepared|could not load/i.test(text));
      const top = await page.$eval('.about-page', (e) => e.getBoundingClientRect().top);
      const header = await page.$eval('header', (e) => e.getBoundingClientRect().bottom);
      assert.ok(top >= header - 1, 'the page starts below the fixed header');
      assert.deepEqual((await layoutHealth(page)).brokenImages, []);
    });
  });

  it('F7 About page with NO content: a friendly message below the header, a Contact link, no raw error', async () => {
    await withPage({ width: 390 }, async ({ page, context }) => {
      await context.route('**/api/about', (r) => r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"About page content not found"}' }));
      await goto(page, '/about');
      const text = await page.innerText('.about-page');
      assert.match(text, /story page is being prepared/i);
      assert.ok(await page.isVisible('.about-page a[href="/contact"]'));
      const top = await page.$eval('.about-unavailable h1', (e) => e.getBoundingClientRect().top);
      const header = await page.$eval('header', (e) => e.getBoundingClientRect().bottom);
      assert.ok(top >= header, `message starts at ${top}, header ends at ${header}`);
      await shot(page, 'F-customer', 'about-not-configured-390');
    });
    await withPage({ width: 390 }, async ({ page, context }) => {
      await context.route('**/api/about', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ story: { title: 'Only a title', paragraphs: null }, artForms: null, process: null, commitment: {} }) }));
      await goto(page, '/about');
      assert.match(await page.innerText('.about-page'), /Only a title/, 'partial content renders instead of a blank page');
    });
  });

  it('F8 Contact page and footer show the configured details; empty optional fields leave no empty headings', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/contact');
      await shot(page, 'F-customer', 'contact');
      const info = await page.innerText('.contact-info');
      for (const e of contactApi.emails) assert.ok(info.includes(e));
      if (contactApi.phone) assert.ok(info.includes(contactApi.phone));
      if (contactApi.showAddress) assert.ok(info.includes(contactApi.address.street));
      const footer = await page.innerText('footer');
      assert.ok(/Connect/.test(footer), 'footer Connect column is shown when links exist');
      const links = await page.$$eval('footer .social-links a', (as) => as.map((a) => a.textContent.trim()));
      assert.ok(links.includes('Instagram') && links.includes('Facebook'));
    });
    // nothing configured: no empty "Connect" heading, no "Follow Us", clear "being updated" message
    await withPage({ width: 1440 }, async ({ page, context }) => {
      await context.route('**/api/contact', (r) => r.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ emails: [], phone: '', address: { street: '', city: '', state: '', zip: '' }, hours: { weekdays: '', weekend: '' }, social: { instagram: '', facebook: '' }, showHours: true, showAddress: true, showSocial: true }) }));
      await context.route('**/api/settings', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ siteName: 'X', tagline: 'T', social: {}, developer: { showCredit: false }, showSocial: true }) }));
      await goto(page, '/contact');
      assert.ok(await page.isVisible('[data-testid=contact-details-empty]'));
      assert.equal(await page.locator('[data-testid=contact-social], [data-testid=contact-address]').count(), 0);
      assert.equal(await page.locator('footer [data-testid=footer-connect]').count(), 0, 'no empty Connect column');
    });
  });

  it('F9 contact form: required fields and the 20-character minimum are enforced; a valid message is accepted in dry-run mode', async () => {
    await withPage({ width: 768 }, async ({ page }) => {
      await goto(page, '/contact');
      const submit = page.locator('.contact-form .submit-btn');
      assert.ok(await submit.isDisabled(), 'cannot submit an empty form');
      await page.fill('#name', 'E2E Tester'); await page.fill('#email', 'e2e@example.invalid'); await page.fill('#subject', 'Synthetic subject');
      await page.fill('#message', 'too short');
      assert.ok(await submit.isDisabled(), 'message under 20 characters');
      assert.match(await page.innerText('.char-count'), /9 \/ 20/);
      await page.fill('#email', 'bad');
      await page.fill('#message', 'This synthetic message is comfortably longer than twenty characters.');
      await submit.click();
      assert.equal(await page.locator('.submit-status.success').count(), 0, 'an invalid email is stopped by the browser');
      await page.fill('#email', 'e2e@example.invalid');
      await page.waitForTimeout(3300);                          // the server rejects forms submitted in under 3 seconds
      await submit.click();
      await page.waitForSelector('.submit-status', { timeout: 10000 });
      assert.match(await page.innerText('.submit-status'), /Thank you for your message/);
      // W-18: the answer is in view, beside the button, and announced.
      assert.equal(await page.getAttribute('.submit-status', 'role'), 'status');
      const box = await page.locator('.submit-status').boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= page.viewportSize().height, `answer in view: ${JSON.stringify(box)}`);
      await shot(page, 'F-customer', 'contact-form-submitted');
    });
    // a server-side failure shows an understandable message
    await withPage({ width: 768 }, async ({ page, context }) => {
      await context.route(/\/api\/(store\/contact-messages|contact\/send-message)$/, (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Message must be between 20 and 5000 characters"}' }));
      await goto(page, '/contact');
      await page.fill('#name', 'E2E Tester'); await page.fill('#email', 'e2e@example.invalid'); await page.fill('#subject', 'Synthetic subject');
      await page.fill('#message', 'A synthetic message that is long enough to submit.');
      await page.click('.contact-form .submit-btn');
      await page.waitForSelector('.submit-status.error');
      assert.match(await page.innerText('.submit-status.error'), /Message must be between 20 and 5000/);
    });
  });

  it('F10 in-app footer links keep the single-page app (no full reload) and start the new page at the top', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/');
      await page.evaluate(() => { window.__marker = 'same-document'; window.scrollTo(0, document.body.scrollHeight); });
      await page.click('footer a[href="/about"]');
      await page.waitForURL(/\/about/);
      assert.equal(await page.evaluate(() => window.__marker), 'same-document', 'no full page reload');
      assert.ok((await page.evaluate(() => window.scrollY)) < 50, 'new page starts at the top');
    });
  });
});
