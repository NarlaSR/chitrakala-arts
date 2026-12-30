'use strict';
// ARCH-POS-14 (2026-12-29): the server-side switch for recording sales and accounts.
//
// Point of Sale activation does not stop anything from being recorded: it only decides that a US website request must be
// fulfilled through a sale. This switch is what keeps the sales, payment, refund and accounts routes from writing
// anything until the owner has decided to use them.
//
//   POS_RECORDING=on     the routes work
//   anything else        every route of theirs that writes answers 409 RECORDING_OFF (unset is off)
//
// It covers every non-GET route that the sales and accounts modules register, including ones added later. The two
// accounts records kept with a shipment (money recovered, and a cost added after a cancellation) ask for it themselves,
// because the rest of the shipment's costing screen was released before the point of sale and keeps working.
const { InvError } = require('./invoicing/validate');

const CODE = 'RECORDING_OFF';
const MESSAGE = 'Recording sales and accounts is switched off on this system. Nothing was saved.';
const WRITE_METHODS = ['post', 'put', 'patch', 'delete'];

const recordingOn = (env = process.env) => env.POS_RECORDING === 'on';

const refuseWhenOff = (env) => (req, res, next) => (recordingOn(env)
  ? next()
  : res.status(409).json({ error: MESSAGE, code: CODE }));

/**
 * The app as the sales and accounts modules see it. A write route gets the switch after its sign-in checks and before its
 * work. Only the route methods below exist on it, so a module that tried to register a route another way fails at start.
 */
function recordingGuard(app, env = process.env) {
  const gate = refuseWhenOff(env);
  const guarded = { get: (...args) => app.get(...args) };
  for (const method of WRITE_METHODS) {
    guarded[method] = (path, ...handlers) => app[method](path, ...handlers.slice(0, -1), gate, handlers[handlers.length - 1]);
  }
  return guarded;
}

/** For a record that is written outside the guarded modules: refuses with the same answer when the switch is off. */
function requireRecording(env = process.env) {
  if (!recordingOn(env)) throw new InvError(409, CODE, MESSAGE);
}

/** One line for the server log at start-up. */
const recordingNote = (env = process.env) => (recordingOn(env)
  ? 'Recording sales and accounts: ON (POS_RECORDING=on).'
  : 'Recording sales and accounts: OFF. Sales, payments, refunds and accounts cannot be saved until POS_RECORDING=on.');

module.exports = { recordingGuard, requireRecording, recordingOn, recordingNote, CODE, MESSAGE };
