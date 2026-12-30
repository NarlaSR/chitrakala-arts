'use strict';
// A COMMIT that is sent and never answered may or may not have been saved, so it must not be reported as "nothing was
// saved". It was certainly not saved only when the database itself answered with a refusal; an answer about the
// connection or the server shutting down (classes 08, 57, 58), or no answer at all, leaves the outcome unknown.
const refusedByDatabase = (error) => !!error.severity && !/^(08|57|58)/.test(error.code || '');

async function commit(client) {
  try {
    await client.query('COMMIT');
  } catch (error) {
    if (!refusedByDatabase(error)) error.outcomeUnknown = true;
    throw error;
  }
}

module.exports = { commit };
