'use strict';
// ARCH-POS-14: Point of Sale records United States sales only, so a sales location or a delivery is in a US state,
// the District of Columbia or a territory. Any other two letters are refused.
const { invalid } = require('../invoicing/validate');

const US_STATES = new Set(('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA '
  + 'RI SC SD TN TX UT VT VA WA WV WI WY DC PR GU VI AS MP').split(' '));

function usState(code, label, field) {
  if (!US_STATES.has(code)) throw invalid(`${label} must be the two-letter code of a United States state or territory.`, field);
  return code;
}

module.exports = { US_STATES, usState };
