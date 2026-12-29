'use strict';
// ARCH-POS-14 (owner decision 2026-12-27, public pricing by access location): where a request comes from, for deciding
// whether it may be given public amounts.
//
// The only evidence accepted is what our own relay on the website host adds to a request it forwards (edge/relay.js):
// the country the host's network worked out for the visitor, sent with a secret that only the two servers hold. A country
// stated by a browser (query, body or header) is never used. No address is looked up or written to a log here. A network
// country is not proof of where a person is: a VPN changes it.
const crypto = require('node:crypto');
const net = require('node:net');

const SECRET_HEADER = 'x-ck-edge-secret';
const COUNTRY_HEADER = 'x-ck-access-country';
const CLIENT_HEADER = 'x-ck-client-ip';
const MIN_SECRET_LENGTH = 32;

// Assigned ISO 3166-1 alpha-2 codes plus the existing XK exception. Unknown codes are inquiry-only.
const ACCESS_COUNTRIES = new Set([
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ',
  'BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR',
  'CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR',
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU',
  'ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ',
  'LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ',
  'MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF',
  'PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI',
  'SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR',
  'TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW',
].join(' ').split(' '));

function accessCountry(value) {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return ACCESS_COUNTRIES.has(code) ? code : null;
}

const relaySecret = (env) => {
  const secret = String(env.PRICING_EDGE_SECRET || '').trim();
  return secret.length >= MIN_SECRET_LENGTH ? secret : null;
};

const sameSecret = (sent, expected) => {
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(sent), digest(expected));
};

/**
 * @returns {{ trusted: boolean, rejected: boolean, country: string|null, clientIp: string|null }}
 *   trusted  the request came through the relay;
 *   rejected it claims to, but the secret is wrong or this server has none (a configuration fault or a forgery).
 */
function accessOf(req, env = process.env) {
  const none = { trusted: false, rejected: false, country: null, clientIp: null };
  const sent = req.headers[SECRET_HEADER];
  if (sent === undefined) return none;
  const expected = relaySecret(env);
  if (!expected || !sameSecret(sent, expected)) return { ...none, rejected: true };
  const ip = req.headers[CLIENT_HEADER];
  return {
    trusted: true,
    rejected: false,
    country: accessCountry(req.headers[COUNTRY_HEADER]),
    clientIp: typeof ip === 'string' && net.isIP(ip) ? ip : null,
  };
}

/** One line for the server log at start-up. It never contains the secret. */
const accessNote = (env = process.env) => (relaySecret(env)
  ? 'Visitor location: taken only from requests relayed by the website with PRICING_EDGE_SECRET.'
  : `WARNING: PRICING_EDGE_SECRET is not set or is shorter than ${MIN_SECRET_LENGTH} characters, so no public price is shown to anyone.`);

module.exports = { accessOf, accessCountry, accessNote, SECRET_HEADER, COUNTRY_HEADER, CLIENT_HEADER, MIN_SECRET_LENGTH };
