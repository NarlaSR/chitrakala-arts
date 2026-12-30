'use strict';
// ARCH-POS-14 (owner decision 2026-12-27): the website host's relay for the public calls that depend on where the visitor
// is. It runs as a function on the website host (api/store/*), never in the browser.
//
// It builds the request to the backend from nothing: no header the visitor sent is passed on. To it are added only the
// country and address the host's own network reports, and the secret that lets the backend believe them
// (server/accessLocation.js). Nothing is looked up and nothing about the visitor is logged.
//
// Settings on the website host (server side only, never REACT_APP_*):
//   PRICING_EDGE_SECRET  the same value as on the backend, at least 32 characters
//   API_ORIGIN           the backend address; REACT_APP_API_URL is used when it is absent
// The host must also expose its system environment variables to the function (VERCEL=1).
// With any of these missing, or no visitor address from the host's network, prices are not shown and requests are sent
// directly by the browser.
const net = require('node:net');

const UPSTREAM_TIMEOUT_MS = 9000; // under the shortest function time limit of the host
const MAX_BODY_BYTES = 100 * 1024;
const MIN_SECRET_LENGTH = 32;
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

const header = (req, name) => (typeof req.headers[name] === 'string' ? req.headers[name].trim() : '');

function backend(env) {
  const value = String(env.API_ORIGIN || env.REACT_APP_API_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^\s?#]+$/i.test(value) ? value : null;
}

let warned = false;
/** Said once per function instance, so that a wrong setting can be found. Nothing about a visitor is written. */
function warnOnce(reason) {
  if (warned) return;
  warned = true;
  console.warn(`Pricing relay: ${reason}. No price is shown until this is put right.`);
}

/**
 * The headers that let the backend believe the access country, or null when this relay cannot vouch for the visitor:
 * it has no usable secret, it is not running on the website host, or the host's network gave no visitor address (the
 * backend could then not tell visitors apart for its request limit). Reading and sending use the same rule, so that a
 * visitor who is shown prices can always send through the relay.
 */
function proofHeaders(req, env, origin) {
  const secret = String(env.PRICING_EDGE_SECRET || '').trim();
  // The secret only travels encrypted (or to this machine, for local testing).
  if (secret.length < MIN_SECRET_LENGTH) return warnOnce('PRICING_EDGE_SECRET is missing or shorter than 32 characters'), null;
  if (!(/^https:\/\//i.test(origin) || LOOPBACK.test(origin))) return warnOnce('the backend address is not https'), null;
  // The country and address are written by the host's network. Anywhere else a browser could write them itself.
  if (env.VERCEL !== '1') return warnOnce('the host does not report VERCEL=1'), null;
  const address = header(req, 'x-real-ip') || header(req, 'x-forwarded-for').split(',')[0].trim();
  if (!net.isIP(address)) return warnOnce('the host gave no visitor address'), null;
  const headers = { 'x-ck-edge-secret': secret, 'x-ck-client-ip': address };
  const country = header(req, 'x-vercel-ip-country');
  if (/^[A-Za-z]{2}$/.test(country)) headers['x-ck-access-country'] = country.toUpperCase();
  return headers;
}

function send(res, status, body) {
  res.statusCode = status;
  // Answers differ by visitor: no browser or shared cache may keep or replay one.
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const FAILED_READ = 'The request could not be completed. Please try again.';
// A request that was passed on and not answered may have been saved: the visitor is not told that it failed.
const UNCONFIRMED_REQUEST = 'We could not confirm that your request was received. If you do not hear from us, please send it again later.';

async function forward(res, url, options, failureMessage = FAILED_READ) {
  let status; let text;
  try {
    const upstream = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    status = upstream.status;
    text = await upstream.text();
    JSON.parse(text);
  } catch {
    return send(res, 502, { error: failureMessage, code: 'UPSTREAM' });
  }
  return send(res, status, text);
}

const notAllowed = (res, allow) => {
  res.setHeader('Allow', allow);
  return send(res, 405, { error: 'Method not allowed' });
};
const unavailable = (res) => send(res, 503, { error: 'This route is not available.', code: 'USE_DIRECT' });
const query = (req) => new URL(req.url, 'http://relay.invalid').searchParams;

/** GET: a path on the backend chosen here from the query; only the listed values reach it. */
const reader = (pathFor) => (env = process.env) => async (req, res) => {
  if (req.method !== 'GET') return notAllowed(res, 'GET');
  const origin = backend(env);
  if (!origin) return unavailable(res);
  const path = pathFor(query(req));
  if (path === null) return send(res, 404, { error: 'Artwork not found' });
  return forward(res, `${origin}${path}`, { method: 'GET', headers: proofHeaders(req, env, origin) || {} });
};

const accessHandler = reader(() => '/api/config/public-pricing');

const artworksHandler = reader((params) => {
  const id = params.get('id');
  if (id !== null) return id && id.length <= 50 && id !== '.' && id !== '..' ? `/api/artworks/${encodeURIComponent(id)}` : null;
  const category = params.get('category');
  return category && category.length <= 100 ? `/api/artworks?category=${encodeURIComponent(category)}` : '/api/artworks';
});

/** The JSON object in the request body, as text; null when there is none or it is too large. */
async function jsonBody(req) {
  try {
    let value = req.body; // the host may have parsed it already
    if (value === undefined) {
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return null;
        chunks.push(chunk);
      }
      value = Buffer.concat(chunks).toString('utf8');
    }
    if (typeof value === 'string' || Buffer.isBuffer(value)) value = JSON.parse(value.toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const text = JSON.stringify(value);
    return Buffer.byteLength(text) > MAX_BODY_BYTES ? null : text;
  } catch {
    return null;
  }
}

/** POST: a visitor's JSON, passed on once to the one path given here, with the proof of where it came from. */
const passOn = (env, path, unconfirmed) => async (req, res) => {
  if (req.method !== 'POST') return notAllowed(res, 'POST');
  const origin = backend(env);
  const proof = origin && proofHeaders(req, env, origin);
  // Unable to prove itself, the relay does not forward: every visitor would share its address in the request limit.
  if (!proof) return unavailable(res);
  if (!/^application\/json\b/i.test(header(req, 'content-type'))) return send(res, 415, { error: 'Send the request as JSON' });
  const body = await jsonBody(req);
  if (body === null) return send(res, 400, { error: 'The request could not be read' });
  return forward(res, `${origin}${path}`, { method: 'POST', headers: { ...proof, 'Content-Type': 'application/json' }, body }, unconfirmed);
};

const orderRequestsHandler = (env = process.env) => passOn(env, '/api/order-requests', UNCONFIRMED_REQUEST);

// The contact form, relayed for one reason: so that the business can see which country a message came from. Without
// that proof the browser sends the message to the backend itself, as it did before.
const UNCONFIRMED_MESSAGE = 'We could not confirm that your message was sent. If you do not hear from us, please try again later.';
const contactMessagesHandler = (env = process.env) => passOn(env, '/api/contact/send-message', UNCONFIRMED_MESSAGE);

module.exports = { accessHandler, artworksHandler, orderRequestsHandler, contactMessagesHandler, proofHeaders, backend };
