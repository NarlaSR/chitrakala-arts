'use strict';
// ARCH-INV-11: the structured country-of-origin values accepted on an invoice for customs use: an ISO 3166-1 country, given
// by its English name or its two-letter code. Names come from the runtime's locale data; a few common spellings are added.

const CODES = ('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT '
  + 'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ '
  + 'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' ');

const ALIASES = [
  'United States of America', 'USA', 'UK', 'Great Britain', 'Turkey', 'Myanmar', 'Burma', 'Hong Kong', 'Macao', 'Macau',
  'Czech Republic', 'Czechia', 'Russian Federation', 'Korea, Republic of', 'Republic of Korea', 'Viet Nam', 'Vietnam',
  'Ivory Coast', 'Cape Verde', 'East Timor', 'Swaziland', 'Eswatini', 'North Macedonia', 'Palestine',
];

const display = new Intl.DisplayNames(['en'], { type: 'region' });
const NAMES = CODES.map((code) => display.of(code)).sort((a, b) => a.localeCompare(b, 'en'));

const key = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/[’‘]/g, "'").replace(/&/g, ' and ')
  .replace(/\./g, '').toLowerCase().replace(/\bsaint\b/g, 'st').replace(/\s+/g, ' ').trim();

const KNOWN = new Set([...NAMES, ...ALIASES].map(key));
const CODE_SET = new Set(CODES);

// A two-letter value is accepted only as an upper-case ISO code, so "in" or "us" typed in lower case is not guessed at. The
// one short alias is "UK" (the ISO code for the United Kingdom is GB), written with or without dots.
const SHORT_ALIASES = new Set(['uk']);
const isCountry = (value) => {
  const s = String(value || '').trim();
  if (CODE_SET.has(s)) return true;
  const k = key(s);
  return s.length > 2 ? KNOWN.has(k) : SHORT_ALIASES.has(k) && s === s.toUpperCase();
};

module.exports = { isCountry, COUNTRY_NAMES: NAMES, COUNTRY_CODES: CODES };
