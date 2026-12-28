'use strict';
// ARCH-POS-14 (2026-12-27): the server takes the visitor's country only from the website's relay. These helpers send what
// the relay sends, so that a test can say which network a request comes from. The secret is made for each test run.
const crypto = require('node:crypto');

const RELAY_SECRET = crypto.randomBytes(24).toString('hex');

/** The headers of a relayed request from this country (no country: the relay could not tell). */
const fromNetwork = (country) => ({ 'x-ck-edge-secret': RELAY_SECRET, ...(country ? { 'x-ck-access-country': country } : {}) });

/** For cases that state a country in the query or body: the same country is made the network's. */
function networkStatedBy(url, body) {
  const inQuery = /[?&]country=([A-Za-z]{2})\b/.exec(url);
  const country = inQuery ? inQuery[1] : body?.country_code;
  return typeof country === 'string' && country ? fromNetwork(country) : {};
}

module.exports = { RELAY_SECRET, fromNetwork, networkStatedBy };
