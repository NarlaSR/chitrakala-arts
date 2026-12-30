import axios from 'axios';

// ARCH-POS-14 (owner decision 2026-12-27): the public calls whose answer depends on where the visitor is go through the
// website's own relay (/api/store/*, see edge/relay.js), which is the only way the backend learns a location. If the
// relay does not answer, the same call goes to the backend directly: the backend then knows no location and sends no
// price, so the site stays usable as inquiry only. Nothing here states a country.
const RELAY = '/api/store';
const DIRECT = `${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api`;
const CONTACT_PATH = 'contact/send-message';
const READ_TIMEOUT_MS = 12000;
const SEND_TIMEOUT_MS = 20000;
const anyStatus = () => true;

// Three things can be wrong with the relay.
//   skipRelayOnce   the last send's fate is unknown: the visitor's next unpriced attempt goes directly
//   accessUnrelayed the access check is not answered through the relay (an older server, or a relay that is not working):
//                   no price is shown, and a request goes to the backend directly, so that its limit counts each visitor
//   relayCannotSend the relay cannot pass requests on (it says so, its function is missing, or it has twice answered with
//                   a server error page): no price is shown, so that a request can still be sent. Kept until the page is
//                   reloaded: showing prices again would only lead to the same dead end
let skipRelayOnce = false;
let accessUnrelayed = false;
let relayCannotSend = false;
let hostErrors = 0;
export const resetRelayState = () => { skipRelayOnce = false; accessUnrelayed = false; relayCannotSend = false; hostErrors = 0; };

// A request that may have arrived. It is never described as failed.
export const UNCONFIRMED_REQUEST = 'We could not confirm that your request was received. If you do not hear from us, please send it again later.';
const unconfirmed = (error) => Object.assign(error, { unconfirmed: true });

const failure = (response) => Object.assign(new Error(`Request failed with status code ${response.status}`), { response });

// The relay and the backend always answer in JSON. A page or plain text means the relay is not there.
const isJson = (response) => Boolean(response) && typeof response.data === 'object' && response.data !== null;

async function read(relayPath, directPath) {
  // Reading is always tried through the relay first: a failed send never takes prices away for the rest of the visit.
  try {
    const response = await axios.get(`${RELAY}${relayPath}`, { timeout: READ_TIMEOUT_MS, validateStatus: anyStatus });
    // A 404 is the backend's own answer about that artwork; any other error is retried directly.
    if (isJson(response) && (response.status === 200 || (response.status === 404 && response.data.error === 'Artwork not found'))) {
      if (response.status === 404) throw failure(response);
      return { data: response.data, relayed: true };
    }
  } catch (error) {
    if (error.response?.status === 404) throw error;
  }
  const response = await axios.get(`${DIRECT}${directPath}`, { timeout: READ_TIMEOUT_MS });
  return { data: response.data, relayed: false };
}

/** What this visitor's access location may be shown. Never fails: anything unclear is inquiry only. */
export async function fetchAccess() {
  try {
    const { data, relayed } = await read('/access', '/config/public-pricing');
    accessUnrelayed = !relayed;
    if (relayed && !relayCannotSend && data.mode === 'shown' && data.country) return { mode: 'shown', country: data.country };
    return { mode: 'inquiry', country: (relayed && data.country) || null };
  } catch {
    accessUnrelayed = true;
    return { mode: 'inquiry', country: null };
  }
}

export const fetchArtworks = async () => (await read('/artworks', '/artworks')).data;

export const fetchArtwork = async (id) =>
  (await read(`/artworks?id=${encodeURIComponent(id)}`, `/artworks/${encodeURIComponent(id)}`)).data;

/**
 * Sends a contact message once, through the relay so that the business can see the sender's country. It goes to the
 * backend directly only when the relay says it did not pass it on. Resolves to { status, data } for any answer; rejects
 * when there is none, and then it is not sent again by itself.
 */
export async function sendContactMessage(payload) {
  const options = { timeout: SEND_TIMEOUT_MS, validateStatus: anyStatus };
  const relayed = await axios.post(`${RELAY}/contact-messages`, payload, options);
  const code = relayed.data?.code;
  const notForwarded = code === 'USE_DIRECT' || code === 'RELAY_REFUSED' || (!isJson(relayed) && [200, 404, 405].includes(relayed.status));
  return notForwarded ? axios.post(`${DIRECT}/${CONTACT_PATH}`, payload, options) : relayed;
}

/**
 * Sends an artwork request once. It is sent a second way only when the relay says it did not pass the first one on.
 * A request whose fate is unknown is never resent by itself.
 * @param {object} payload
 * @param {{ showsAmounts: boolean }} options whether the visitor was looking at prices
 */
export async function submitRequest(payload, { showsAmounts = false } = {}) {
  // Sent directly the backend knows no location, so a list that shows prices always goes through the relay.
  const direct = !showsAmounts && (skipRelayOnce || accessUnrelayed || relayCannotSend);
  skipRelayOnce = false;
  const reviewFirst = () => Object.assign(new Error('Prices are not available'), { priceNotShown: true });
  // Sent directly it could not be priced: the visitor reviews the list without amounts first.
  if (relayCannotSend && showsAmounts) throw reviewFirst();
  if (!direct) {
    let response;
    try {
      response = await axios.post(`${RELAY}/order-requests`, payload, { timeout: SEND_TIMEOUT_MS, validateStatus: anyStatus });
    } catch (error) {
      skipRelayOnce = true;
      throw unconfirmed(error);
    }
    const code = response.data?.code;
    // A page where an answer belongs means there is no function at that address. Any other refusal by the host (a
    // firewall, a size limit) is reported as a failure and changes nothing.
    const notForwarded = code === 'USE_DIRECT' || code === 'RELAY_REFUSED' || (!isJson(response) && [200, 404, 405].includes(response.status));
    if (!notForwarded) {
      if (code === 'UPSTREAM' || (!isJson(response) && response.status >= 500)) {
        skipRelayOnce = true;
        if (!isJson(response)) {
          hostErrors += 1;
          if (hostErrors >= 2) relayCannotSend = true;
        }
        throw unconfirmed(failure(response));
      }
      if (!isJson(response) || response.status >= 400) throw failure(response);
      hostErrors = 0;
      return response.data;
    }
    relayCannotSend = true;
    if (showsAmounts) throw reviewFirst();
  }
  try {
    return (await axios.post(`${DIRECT}/order-requests`, payload, { timeout: SEND_TIMEOUT_MS })).data;
  } catch (error) {
    throw error.response ? error : unconfirmed(error);
  }
}
