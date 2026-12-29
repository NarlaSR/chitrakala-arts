'use strict';
// Test Group F — customer-facing pages (synthetic fixtures). Every assertion compares what the PAGE shows with what the API/database
// says, and every page gets a full-page screenshot. Runs against the automated environment (E2E_PROFILE=e2e).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { adminLogin, api, FRONT } = require('../lib/env');

// The country buttons as they look: name, pressed state and background.
const SELECTED = 'rgb(139, 90, 43)';
const PLAIN = 'rgb(255, 255, 255)';
const choiceLooks = (page, within) => page.$$eval(`${within} .pricing-choice`, (all) => all.map((b) => [b.textContent, b.getAttribute('aria-pressed'), getComputedStyle(b).backgroundColor]));
const settled = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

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
        await goto(page, `/category/${cat}?geo=US`);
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
      await goto(page, '/category/dot-mandala?geo=US');
      const h = await layoutHealth(page);
      assert.deepEqual(h.brokenImages, [], 'no broken image');
      const imgs = await page.$$eval('.art-card-image img', (is) => is.map((i) => ({ w: i.naturalWidth, h: i.naturalHeight, fit: getComputedStyle(i).objectFit, src: i.currentSrc.slice(-40) })));
      assert.ok(imgs.length > 0 && imgs.every((i) => i.w > 0 && i.h > 0));
      assert.ok(imgs.every((i) => i.fit !== 'fill'), 'images are not stretched');
    });
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/art/G3R-02?geo=US');          // landscape synthetic image
      await shot(page, 'F-customer', 'art-landscape-G3R-02');
      await goto(page, '/art/G3R-10?geo=US');          // no image -> placeholder
      const src = await page.$eval('.art-details-image img', (i) => ({ w: i.naturalWidth, src: i.currentSrc }));
      assert.ok(src.w > 0, 'the placeholder graphic loaded');
      await shot(page, 'F-customer', 'art-placeholder-G3R-10');
    });
  });

  it('F3 sized artwork: size selection updates the label, price and button per size (GB pricing)', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/art/G3R-01?geo=GB');
      const art = (await api('GET', '/api/artworks/G3R-01')).body;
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
      await goto(page, '/art/G3R-03?geo=US');
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /Unavailable/i);
      assert.ok(await page.isVisible('[data-testid=artwork-unavailable-note]'));
      await goto(page, '/art/G3R-10?geo=US');
      assert.match(await page.textContent('[data-testid=artwork-availability]'), /Made to Order/i);
      for (const id of ['DOES-NOT-EXIST', 'G3R-06', 'G3R-08']) {
        await goto(page, `/art/${id}?geo=US`);
        const text = await page.innerText('body');
        assert.match(text, /not found/i, id);
        assert.ok(!/Hidden Piece|Review Piece|synthetic fixture/i.test(text), `${id}: no data about the artwork is shown`);
      }
      await shot(page, 'F-customer', 'art-not-found-hidden');
    });
  });

  it('F5 request flow: add to request, cart shows the quote, submit, confirmation, and the stored quote matches what the customer saw', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/art/G3R-04?geo=GB');
      const art = (await api('GET', '/api/artworks/G3R-04')).body;
      const expected = `$${(Math.round(Number(art.price_usd) * 100 * 115 / 100) / 100).toFixed(2)}`;
      await page.click('[data-testid=request-button]');
      await page.locator('.request-cart-btn:visible').first().click();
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
      await page.waitForURL(/request-confirmation/, { timeout: 15000 });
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

  it('F5b a first-time visitor chooses a country before any price is shown or a request is sent (D-11, phone and desktop)', async () => {
    const art = (await api('GET', '/api/artworks/G3R-04')).body;
    const usd = `$${Number(art.price_usd).toFixed(2)}`;
    for (const width of [390, 1440]) {
      await withPage({ width, pricingCountry: null }, async ({ page, failedRequests }) => {
        const lookups = [];
        page.on('request', (r) => { if (/api\/user\/location|country\.is|ip-api|ipapi|ipinfo/.test(r.url())) lookups.push(r.url()); });
        await goto(page, '/art/G3R-04');
        assert.match(await page.innerText('main'), /Where are you buying from\? Choose your country to see prices\./);
        assert.ok(!/[$₹]\s?\d/.test(await page.innerText('.art-details')), 'no price before a country is chosen');
        // The request list can be filled, but nothing can be sent until the country is chosen.
        await page.click('[data-testid=request-button]');
        await page.getByRole('button', { name: /^Request list, 1 artwork/ }).click();
        assert.equal(await page.textContent('.request-cart-item-price'), 'Choose your country to see the price');
        assert.equal(await page.locator('[data-testid=request-total]').count(), 0);
        const before = (await api('GET', '/api/admin/order-requests', undefined, token)).body.length;
        await page.fill('.request-details-form input[type=text]', 'E2E Visitor');
        await page.fill('.request-details-form input[type=email]', 'e2e-visitor@example.invalid');
        await page.click('.request-details-form button[type=submit]');
        await page.getByText('Please choose your country above, so that your request is priced for it.').waitFor();
        assert.equal((await api('GET', '/api/admin/order-requests', undefined, token)).body.length, before);
        await shot(page, 'F-customer', `request-list-country-not-chosen-${width}`);
        await page.locator('.request-cart-country').getByRole('button', { name: 'United States' }).click();
        assert.ok((await page.textContent('[data-testid=request-total]')).includes(usd), `the chosen country prices the list: ${usd}`);
        await page.click('.request-details-form button[type=submit]');
        await page.waitForURL(/request-confirmation/, { timeout: 15000 });
        const orders = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
        const detail = (await api('GET', `/api/admin/order-requests/${orders[0].id}`, undefined, token)).body;
        assert.deepEqual([detail.items[0].quote_country_code, detail.items[0].quoted_currency, `$${Number(detail.items[0].quoted_unit_price).toFixed(2)}`], ['US', 'USD', usd]);
        // Remembered on the next page; changing it re-prices and nothing is looked up anywhere.
        await goto(page, '/art/G3R-04');
        assert.match(await page.innerText('main'), /Prices are for United States, in US dollars \(\$\)\. Shipping and taxes are not included\./);
        await page.getByRole('button', { name: 'Change country' }).click();
        await page.getByRole('button', { name: 'India', exact: true }).click();
        await page.getByText('Prices are for India, in Indian rupees (₹).', { exact: false }).waitFor();
        assert.match(await page.innerText('.art-details'), /₹\s?[\d,]+/);
        // The buttons fade between selected and not selected: wait for that before looking, or capturing, the screen.
        await settled(page);
        assert.deepEqual(await choiceLooks(page, '.pricing-bar'), [['India', 'true', SELECTED], ['United States', 'false', PLAIN]]);
        await shot(page, 'F-customer', `art-country-india-${width}`);
        assert.deepEqual((await layoutHealth(page)).brokenImages, []);
        assert.deepEqual(lookups, []);
        assert.deepEqual(failedRequests.filter((f) => !/ERR_ABORTED/.test(f)), []);
      });
    }
  });

  it('F5c changing country moves the visible selection, currency, remembered choice, request list and saved quote together (phone and desktop)', async () => {
    const art = (await api('GET', '/api/artworks/G3R-04')).body;
    const money = { US: `$${Number(art.price_usd).toFixed(2)}`, GB: `$${(Math.round(Number(art.price_usd) * 100 * 115 / 100) / 100).toFixed(2)}` };
    for (const width of [390, 1440]) {
      // A normal visitor: no country chosen and no ?geo= test override anywhere.
      await withPage({ width, pricingCountry: null }, async ({ page }) => {
        const remembered = () => page.evaluate(() => window.localStorage.getItem('pricingCountry'));
        const openChoices = async () => {
          const change = page.getByRole('button', { name: 'Change country' });
          if (await change.getAttribute('aria-expanded') !== 'true') await change.click();
        };
        const look = async (code, india, us, other) => {
          await settled(page);
          assert.deepEqual(await choiceLooks(page, '.pricing-bar'), [['India', String(india), india ? SELECTED : PLAIN], ['United States', String(us), us ? SELECTED : PLAIN]], `${code} at ${width}`);
          assert.equal(await page.inputValue('#bar-country'), other, `the list of other countries for ${code}`);
          assert.equal(await remembered(), code);
          const bar = await page.innerText('.pricing-bar');
          assert.ok(bar.includes(code === 'IN' ? 'in Indian rupees (₹)' : 'in US dollars ($)'), bar);
          const details = await page.innerText('.art-details');
          if (code === 'IN') assert.ok(/₹\s?[\d,]+/.test(details) && !/\$\s?\d/.test(details), 'rupees only');
          else assert.ok(details.includes(money[code]) && !/₹/.test(details), `${money[code]} only`);
        };

        await goto(page, '/art/G3R-04');
        await page.locator('.pricing-bar').getByRole('button', { name: 'United States' }).click();
        await openChoices();
        await look('US', false, true, '');
        for (const [name, code] of [['India', 'IN'], ['United States', 'US'], ['India', 'IN']]) {
          await page.locator('.pricing-bar').getByRole('button', { name, exact: true }).click();
          await look(code, code === 'IN', code === 'US', ''); // the pointer is still on the button just pressed
        }
        await page.locator('.pricing-bar').getByRole('button', { name: 'United States' }).hover();
        await look('IN', true, false, ''); // pointing at the other button does not make it look chosen
        await shot(page, 'F-customer', `country-switched-india-${width}`);
        await page.selectOption('#bar-country', 'GB');
        await look('GB', false, false, 'GB');
        await shot(page, 'F-customer', `country-third-${width}`);

        // The keyboard: Tab from "Change country" to India and press it; the focused button shows an outline.
        await page.mouse.move(0, 0);
        await page.getByRole('button', { name: 'Change country' }).focus();
        await page.keyboard.press('Tab');
        await page.keyboard.press('Enter');
        await look('IN', true, false, '');
        const focused = await page.evaluate(() => { const e = document.activeElement; const c = getComputedStyle(e); return [e.textContent, c.outlineStyle, c.outlineWidth]; });
        assert.deepEqual(focused, ['India', 'solid', '3px']);
        await shot(page, 'F-customer', `country-keyboard-${width}`);
        await page.keyboard.press('Tab');
        await page.keyboard.press('Space');
        await look('US', false, true, '');

        // Remembered after a reload, then carried into the request list and the saved quote.
        await goto(page, '/art/G3R-04');
        assert.equal(await remembered(), 'US');
        await page.click('[data-testid=request-button]');
        await page.locator('.request-cart-btn:visible').first().click();
        const list = page.locator('.request-cart-country');
        const listShows = async (code, amount) => {
          await settled(page);
          assert.deepEqual(await choiceLooks(page, '.request-cart-country'),
            [['India', String(code === 'IN'), code === 'IN' ? SELECTED : PLAIN], ['United States', String(code === 'US'), code === 'US' ? SELECTED : PLAIN]], `request list ${code}`);
          assert.equal(await page.inputValue('#request-country'), ['IN', 'US'].includes(code) ? '' : code);
          assert.equal(await remembered(), code);
          // The line and the total show the same amount, and it is this country's.
          const line = await page.textContent('.request-cart-item-price');
          assert.ok(code === 'IN' ? /^₹[\d,.]+$/.test(line) : line === amount, `${code} line: ${line}`);
          assert.ok((await page.textContent('[data-testid=request-total]')).includes(line), `${code} total`);
        };
        await listShows('US', money.US);
        await page.selectOption('#request-country', 'GB');
        await listShows('GB', money.GB);
        await list.getByRole('button', { name: 'United States' }).click();
        await listShows('US', money.US);
        await list.getByRole('button', { name: 'India', exact: true }).click();
        await listShows('IN');
        const total = /₹[\d,.]+/.exec(await page.textContent('[data-testid=request-total]'))[0];
        await shot(page, 'F-customer', `request-list-india-${width}`);
        await page.fill('.request-details-form input[type=text]', 'E2E Visitor');
        await page.fill('.request-details-form input[type=email]', 'e2e-visitor@example.invalid');
        await page.click('.request-details-form button[type=submit]');
        await page.waitForURL(/request-confirmation/, { timeout: 15000 });
        await settled(page);
        const confirmation = await page.innerText('body');
        assert.ok(confirmation.includes(total) && !/Test mode/i.test(confirmation), 'the normal visitor sees the rupee total and no test banner');
        await shot(page, 'F-customer', `request-confirmation-visitor-${width}`);
        const orders = (await api('GET', '/api/admin/order-requests', undefined, token)).body;
        const item = (await api('GET', `/api/admin/order-requests/${orders[0].id}`, undefined, token)).body.items[0];
        assert.deepEqual([item.quote_country_code, item.quoted_currency, Number(item.quoted_unit_price)], ['IN', 'INR', Number(total.replace(/[₹,]/g, ''))]);
      });
    }
  });

  it('F6 About page shows the saved content (synthetic or real) completely, below the header', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/about?geo=US');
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
      await goto(page, '/about?geo=US');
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
      await goto(page, '/about?geo=US');
      assert.match(await page.innerText('.about-page'), /Only a title/, 'partial content renders instead of a blank page');
    });
  });

  it('F8 Contact page and footer show the configured details; empty optional fields leave no empty headings', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/contact?geo=US');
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
      await goto(page, '/contact?geo=US');
      assert.ok(await page.isVisible('[data-testid=contact-details-empty]'));
      assert.equal(await page.locator('[data-testid=contact-social], [data-testid=contact-address]').count(), 0);
      assert.equal(await page.locator('footer [data-testid=footer-connect]').count(), 0, 'no empty Connect column');
    });
  });

  it('F9 contact form: required fields and the 20-character minimum are enforced; a valid message is accepted in dry-run mode', async () => {
    await withPage({ width: 768 }, async ({ page }) => {
      await goto(page, '/contact?geo=US');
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
      await shot(page, 'F-customer', 'contact-form-submitted');
    });
    // a server-side failure shows an understandable message
    await withPage({ width: 768 }, async ({ page, context }) => {
      await context.route('**/api/contact/send-message', (r) => r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Message must be between 20 and 5000 characters"}' }));
      await goto(page, '/contact?geo=US');
      await page.fill('#name', 'E2E Tester'); await page.fill('#email', 'e2e@example.invalid'); await page.fill('#subject', 'Synthetic subject');
      await page.fill('#message', 'A synthetic message that is long enough to submit.');
      await page.click('.contact-form .submit-btn');
      await page.waitForSelector('.submit-status.error');
      assert.match(await page.innerText('.submit-status.error'), /Message must be between 20 and 5000/);
    });
  });

  it('F10 in-app footer links keep the single-page app (no full reload) and start the new page at the top', async () => {
    await withPage({ width: 1440 }, async ({ page }) => {
      await goto(page, '/?geo=GB');
      await page.evaluate(() => { window.__marker = 'same-document'; window.scrollTo(0, document.body.scrollHeight); });
      await page.click('footer a[href="/about"]');
      await page.waitForURL(/\/about/);
      assert.equal(await page.evaluate(() => window.__marker), 'same-document', 'no full page reload');
      assert.ok(await page.isVisible('[data-testid=geo-test-pill]'), 'the ?geo test mode survives in-app navigation');
      assert.ok((await page.evaluate(() => window.scrollY)) < 50, 'new page starts at the top');
    });
  });
});
