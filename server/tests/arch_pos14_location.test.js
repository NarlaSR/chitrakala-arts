'use strict';
// ARCH-POS-14 F-15 and decision D-11: no visitor address is read, logged or sent to any outside service to work out a
// country. Since 2026-12-27 public prices follow the access location, which the website host's own network reports to our
// relay (edge/relay.js); the server does not read any hosting header itself.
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
    const services = /\bcountry\.is\b|\bip-api\b|\bipapi\b|\bipinfo\b|\bgeojs\b|\bipdata\b|GEO_LOOKUP|cf-ipcountry/i;
    const all = [...sourceFiles('server'), ...sourceFiles('src'), ...sourceFiles('edge'), ...sourceFiles('api')];
    assert.deepStrictEqual(all.filter((f) => services.test(read(f))), []);
    // The host's country header is read by the relay alone (setupProxy.js simulates it on the development server).
    assert.deepStrictEqual(all.filter((f) => /x-vercel-ip/i.test(read(f))).sort(), ['edge/relay.js', 'src/setupProxy.js']);
    assert.deepStrictEqual(sourceFiles('src').filter((f) => read(f).includes('api/user/location')), []);
  });
});
