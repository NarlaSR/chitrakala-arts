'use strict';
// ARCH-POS-14 (decision D-11): the visitor's address is not read, logged or sent anywhere to work out a country.
// No country signal from the hosting platform has been verified end to end, so none is trusted: the visitor chooses the
// pricing country on the site. The route stays so that an older copy of the website still gets an answer; "fallback"
// tells that copy not to remember a country from it.

/** The handler for GET /api/user/location. It reads nothing from the request. */
function locationRoute() {
  return (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ country_code: null, source: 'fallback' });
  };
}

module.exports = { locationRoute };
