'use strict';
// ARCH-POS-14: what a later release, above all a Point of Sale release, must not bring back. No database.
//
// The public website fixes released as 344536b have their own tests, which check how each one behaves. This suite keeps
// those tests in the CI list, and checks the few facts that would be true again only if an older copy of a file came back
// with a merge: an India price, a diagnostic page, a built-in address, a location lookup at an outside service.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { computeUnitQuote } = require('../quotePricing');
const { pricingAudience, publicPriceFields, publicText, withoutAmounts } = require('../publicPricing');

const ROOT = path.resolve(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const exists = (file) => fs.existsSync(path.join(ROOT, file));
const sources = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
  const relative = `${dir}/${entry.name}`;
  if (entry.isDirectory()) return ['node_modules', 'tests', '__tests__', 'uploads', 'scripts', 'data'].includes(entry.name) ? [] : sources(relative);
  return /\.(js|jsx)$/.test(entry.name) ? [relative] : [];
});
const PRODUCT = ['server', 'src', 'edge', 'api'].flatMap(sources);

describe('release guard: the tests of the public website fixes stay in CI', () => {
  const manifest = JSON.parse(read('.github/ci/test-manifest.json'));
  const listed = new Set([...manifest.backend.ci, ...manifest.backend.db.files, ...manifest.frontend.ci]);
  const REQUIRED = {
    'F-07 no public diagnostic page': 'src/__tests__/publicDiagnosticRoute.test.js',
    'F-08 contact recipient, F-30 nothing of a bad request logged': 'server/tests/arch_pos14_contact.test.js',
    'F-12 one price on card, page, list and quote': 'src/__tests__/listingPrice.test.js',
    'F-15 and no outside location lookup': 'server/tests/arch_pos14_location.test.js',
    'India pricing, F-28 and F-32 on the server': 'server/tests/arch_pos14_access_pricing.test.js',
    'India pricing in the browser': 'src/__tests__/accessPricing.test.js',
    'recording switch': 'server/tests/arch_pos14_recording_switch.test.js',
    'India inquiry never becomes a sale by itself': 'server/tests/arch_pos01_requests.test.js',
  };
  for (const [what, file] of Object.entries(REQUIRED)) {
    it(`${what}: ${file}`, () => {
      assert.ok(exists(file), `${file} is missing`);
      assert.ok(listed.has(file), `${file} is not in .github/ci/test-manifest.json`);
    });
  }
});

describe('release guard: India and unknown locations are given no price', () => {
  it('the server shows no amount and makes no quote there, in any currency', () => {
    for (const country of ['IN', null, 'ZZ']) {
      assert.equal(pricingAudience(country, {}).mode, 'inquiry', String(country));
      assert.deepEqual(publicPriceFields({ price: 6200, price_inr: 6200, price_usd: 80 }, pricingAudience(country, {})), {});
    }
    // A request is quoted only for a location that is shown prices; India is refused by the quote itself as well.
    assert.match(read('server/server.js'), /const quoteCountry = audience\.mode === 'shown' \? audience\.country : null;/);
    assert.match(read('server/server.js'), /computeUnitQuote\(quoteCountry, \{ priceUsd \}\)/);
    for (const country of ['IN', null]) assert.equal(computeUnitQuote(country, { priceUsd: 80, priceInr: 6200 }), null, String(country));
    assert.equal(computeUnitQuote('US', { priceUsd: 80 }).currency, 'USD');
  });

  it('no rupee amount is published to anyone, in a field or typed into text (F-32)', () => {
    const shown = pricingAudience('US', {});
    assert.deepEqual(publicPriceFields({ price: 6200, price_inr: 6200, price_usd: 80 }, shown), { price_usd: 80 });
    assert.ok(!/6200/.test(publicText('18 inch - Rs 6200', shown)));
    assert.ok(!/6200|80/.test(JSON.stringify(withoutAmounts({ about: 'From Rs 6200 or $80' }))));
  });

  it('the visitor chooses no country: the chooser and the address override stay removed', () => {
    for (const file of ['src/components/PricingCountry.js', 'src/styles/PricingCountry.css', 'src/utils/geoOverride.js']) {
      assert.ok(!exists(file), `${file} is back`);
    }
    // A country stated by a browser is never read to decide a price.
    assert.ok(!/req\.(query|body)\??\.(country|country_code)\b/.test(read('server/server.js')));
  });
});

describe('release guard: the resolved public website findings', () => {
  it('F-07: no diagnostic page or route', () => {
    const found = PRODUCT.filter((file) => /['"`/]debug-env['"`/]/.test(read(file)) && /<Route|app\.(get|use)\(/.test(read(file)));
    assert.deepEqual(found, []);
    assert.ok(!exists('src/pages/DebugEnv.js'));
  });

  it('F-08: the server has no built-in personal e-mail address', () => {
    for (const file of ['server/server.js', 'server/contactDelivery.js']) {
      assert.deepEqual(read(file).match(/[\w.+-]+@(gmail|yahoo|hotmail|outlook|icloud)\.com/gi) || [], [], file);
    }
  });

  it('F-15: no address or country is looked up at an outside service', () => {
    const found = PRODUCT.filter((file) => /ipapi|ip-api|ipinfo|ipgeolocation|freegeoip|geojs|ipwho|db-ip\.com/i.test(read(file)));
    assert.deepEqual(found, []);
  });

  it('F-28: a price the visitor was not shown is still refused', () => {
    assert.match(read('server/server.js'), /const saidWhatWasShown = quoteCountry && shown !== undefined;/);
    assert.match(read('server/server.js'), /reason: 'PRICE_NOT_SHOWN'/);
  });

  it('F-30: the general error handler says what kind of request failed, never what was in it', () => {
    const server = read('server/server.js');
    const handler = server.slice(server.indexOf('app.use((err, req, res, next) => {'));
    assert.match(handler, /console\.error\(`Request body refused \(\$\{err\.type\}\) on \$\{req\.method\} \$\{req\.path\}`\);/);
    assert.ok(handler.indexOf('err.type') < handler.indexOf("console.error('Global error handler:'"), 'a refused body is answered first');
  });

  it('F-12: the listing card takes its price from the same rule as the artwork page', () => {
    assert.match(read('src/components/ArtCard.js'), /priceUtils/);
  });
});

describe('release guard: nothing under sales or accounts is public', () => {
  it('every sales and accounts route is registered behind a sign-in', () => {
    const open = [];
    const app = {};
    const owner = () => {}; const account = () => {};
    for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
      app[method] = (url, first) => { if (first !== owner && first !== account) open.push(`${method} ${url}`); };
    }
    const deps = { authenticateToken: owner, authenticateAccount: account, pool: { query() {}, connect() {} }, db: {}, sendEmail() {} };
    require('../sales/routes').registerSalesRoutes(app, deps);
    require('../finance/routes').registerFinanceRoutes(app, deps);
    assert.deepEqual(open, []);
  });

  it('the server hands both modules the app with the recording switch, never the app itself', () => {
    const server = read('server/server.js');
    assert.match(server, /const posApp = recordingGuard\(app\);/);
    assert.match(server, /registerSalesRoutes\(posApp, /);
    assert.match(server, /registerFinanceRoutes\(posApp, /);
    assert.equal((server.match(/register(Sales|Finance)Routes\(/g) || []).length, 2);
  });
});
