'use strict';
// Where a website contact message (or an artwork request notice) goes, and what the sender is told.
// ARCH-POS-14 (D-5): the only recipient is INQUIRY_EMAIL, the approved business inbox set for each environment. There is
// no built-in address, no other source (the admin Contact page is for public display only) and no second address.
// A missing, blank or unusable setting sends nothing. Each submission makes at most one send, never a retry: a lost
// reply or a time-out may already have delivered the message.

const SENT_MESSAGE = 'Message sent successfully!';
const NOT_SENT_MESSAGE = 'We could not send your message. Please try again later.';
const UNCONFIRMED_MESSAGE = 'We could not confirm that your message was sent. If you do not hear from us, please try again later.';

const sent = () => ({ status: 200, body: { message: SENT_MESSAGE } });
const notSent = (status, error = NOT_SENT_MESSAGE) => ({ status, body: { error } });
// Provider and database error texts can quote an address (the sender's or a recipient's); the log never carries one.
const redact = (text) => String(text ?? '').replace(/\S*@\S*/g, '[address]');
const describeError = (error) => redact([error?.name, error?.statusCode, error?.message].filter(Boolean).join(' '));

// One recipient only: a bare address or "Display name <address>". Anything that could name a second one is refused.
const usable = (value, isValidEmail) => {
  if (/[,;\r\n]/.test(value)) return false;
  const named = /^[^<>@]*<([^<>]*)>$/.exec(value);
  if (!named && /[<>]/.test(value)) return false;
  return isValidEmail(named ? named[1] : value);
};

/** The configured recipient, or the reason there is none. */
function resolveRecipient({ env, isValidEmail }) {
  const configured = String(env.INQUIRY_EMAIL ?? '').trim();
  if (!configured) return { problem: 'INQUIRY_EMAIL is not set' };
  return usable(configured, isValidEmail) ? { recipient: configured } : { problem: 'INQUIRY_EMAIL is not one valid email address' };
}

/** What the server says at startup, so the setting can be checked without sending mail. Never includes the address. */
function mailSetupNotes({ env, isValidEmail }) {
  const { problem } = resolveRecipient({ env, isValidEmail });
  const missing = [problem, env.RESEND_API_KEY ? null : 'RESEND_API_KEY is not set'].filter(Boolean);
  const notes = [missing.length
    ? { level: 'warn', text: `Website inquiry email is OFF (${missing.join('; ')}). Contact messages are not sent and artwork requests are saved without an email notice.` }
    : { level: 'log', text: 'Website inquiry email: INQUIRY_EMAIL is set (address not shown).' }];
  if (String(env.INQUIRY_EMAIL_FALLBACK ?? '').trim()) notes.push({ level: 'warn', text: 'INQUIRY_EMAIL_FALLBACK is no longer used. Remove it from this environment.' });
  return notes;
}

// The e-mail service gives no time limit of its own, so the visitor would otherwise wait as long as it takes.
const SEND_TIMEOUT_MS = 15000;
function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the email service did not answer in time')), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * One send. `accepted`: the service answered with a message id and no error. `refused`: it answered that it will not
 * take the message (a 4xx), so nothing was sent. Neither: whether the message was sent is unknown.
 */
async function sendOnce(send, mail, timeoutMs = SEND_TIMEOUT_MS) {
  try {
    const result = await within(send(mail), timeoutMs);
    const id = result?.data?.id;
    if (!result?.error && id) return { accepted: true, id };
    const status = Number(result?.error?.statusCode);
    return { accepted: false, refused: status >= 400 && status < 500, detail: describeError(result?.error) || 'the service gave no message id' };
  } catch (error) {
    return { accepted: false, refused: false, detail: describeError(error) };
  }
}

/**
 * Sends a validated contact message. Resolves to the HTTP status and body for the visitor; never throws.
 * `message` holds from, replyTo, subject and html. `send` is the e-mail service's send call.
 */
async function deliverContactMessage({ env, isValidEmail, send, message, log = console, timeoutMs = SEND_TIMEOUT_MS }) {
  try {
    if (!env.RESEND_API_KEY) {
      log.error('Contact message not sent: RESEND_API_KEY is not configured.');
      return notSent(503);
    }
    const { recipient, problem } = resolveRecipient({ env, isValidEmail });
    if (problem) {
      log.error(`Contact message not sent: ${problem}.`);
      return notSent(503);
    }
    const outcome = await sendOnce(send, { ...message, to: [recipient] }, timeoutMs);
    if (outcome.accepted) {
      log.log(`Contact message accepted by the email service (id ${outcome.id}).`);
      return sent();
    }
    log.error(`Contact message ${outcome.refused ? 'refused by the email service' : 'not confirmed by the email service'}: ${outcome.detail}`);
    return notSent(500, outcome.refused ? NOT_SENT_MESSAGE : UNCONFIRMED_MESSAGE);
  } catch (error) {
    log.error(`Contact message not sent: ${describeError(error)}`);
    return notSent(500);
  }
}

module.exports = {
  deliverContactMessage, resolveRecipient, mailSetupNotes, sendOnce, describeError,
  SENT_MESSAGE, NOT_SENT_MESSAGE, UNCONFIRMED_MESSAGE, SEND_TIMEOUT_MS,
};
