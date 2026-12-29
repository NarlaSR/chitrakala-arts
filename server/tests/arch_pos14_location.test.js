'use strict';
// ARCH-POS-14 F-15 and decision D-11: no visitor address is read, logged or sent anywhere to work out a country. The
// visitor chooses the pricing country on the site.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { locationRoute } = require('../geoCountry');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const sourceFiles = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
  if (['node_modules', 'tests', '__tests__'].includes(e.name)) return [];
  const file = `${dir}/${e.name}`;
  return e.isDirectory() ? sourceFiles(file) : /\.js$/.test(e.name) ? [file] : [];
});

describe('F-15 / D-11: visitor location', () => {
  it('answers without reading anything from the request, logging anything or calling out', () => {
    // Any look at the request (its headers, its connection) fails the test.
    const req = new Proxy({}, { get: (_, key) => { throw new Error(`the request was read: ${String(key)}`); } });
    const written = [];
    const realLog = console.log; const realError = console.error; const realFetch = global.fetch;
    const response = { headers: {}, body: null, set(k, v) { this.headers[k] = v; }, json(b) { this.body = b; return this; } };
    try {
      console.log = (...a) => written.push(a); console.error = (...a) => written.push(a);
      global.fetch = () => { throw new Error('an outside call was made'); };
      locationRoute()(req, response);
    } finally {
      console.log = realLog; console.error = realError; global.fetch = realFetch;
    }
    assert.deepStrictEqual(response.body, { country_code: null, source: 'fallback' });
    assert.strictEqual(response.headers['Cache-Control'], 'no-store');
    assert.deepStrictEqual(written, []);
  });

  it('the server answers this address with this handler and no other code', () => {
    const source = read('server/server.js');
    assert.ok(source.includes("app.get('/api/user/location', locationRoute());"));
    assert.ok(!/Location Detection|x-forwarded-for|cf-connecting-ip|x-real-ip/i.test(source));
  });

  it('neither the server nor the website names a location service, and the website does not ask for the country', () => {
    const services = /\bcountry\.is\b|\bip-api\b|\bipapi\b|\bipinfo\b|\bgeojs\b|\bipdata\b|GEO_LOOKUP|cf-ipcountry|x-vercel-ip/i;
    const named = [...sourceFiles('server'), ...sourceFiles('src')].filter((f) => services.test(read(f)));
    assert.deepStrictEqual(named, []);
    assert.deepStrictEqual(sourceFiles('src').filter((f) => read(f).includes('api/user/location')), []);
  });
});
