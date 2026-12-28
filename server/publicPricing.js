// Owner decision 2026-12-27: public pricing by access location. What a PUBLIC response may carry about prices.
//
//   access from India, or a location that is not known  -> no amount at all
//   access from any other confirmed country              -> the stored USD base price (the international markup is applied
//                                                           to it once, for display by the website and for the saved quote
//                                                           by quotePricing.js)
//   rupee amounts                                        -> never, for anyone
//
// The country is the one of the request's network, as reported through our relay (accessLocation.js). Nothing a browser
// states about a country is used. It is not proof of where a person is: a VPN changes it.
// PUBLIC_PRICING_INQUIRY_ONLY=true is the emergency setting: no public amount for anyone.
// RECOVERY BUILD: inquiry only for every visitor, whatever the settings say.
const inquiryOnlyEverywhere = () => true;

// Stored on a request from a location that is not known, so that staff still see that no price was quoted. "ZZ" is the
// code reserved for an unknown region.
const UNKNOWN_COUNTRY = 'ZZ';

/** One line for the server log at start-up, so that a mistyped setting cannot silently leave prices public. */
function pricingModeNote(env = process.env) {
  if (inquiryOnlyEverywhere(env)) return 'Public pricing: inquiry only for every visitor (recovery build or PUBLIC_PRICING_INQUIRY_ONLY=true).';
  const other = env.PUBLIC_PRICING_INQUIRY_ONLY;
  if (other !== undefined && !['', 'false'].includes(other)) {
    return 'WARNING: PUBLIC_PRICING_INQUIRY_ONLY is set but is not exactly "true", so prices are SHOWN to confirmed locations outside India.';
  }
  return 'Public pricing: inquiry only for India and unknown locations; US dollar prices for other confirmed countries.';
}

/**
 * @param {string|null} country the country of the request's access location (accessLocation.accessOf), or null if unknown
 * @returns {{ country: string|null, mode: 'shown'|'inquiry' }}
 */
function pricingAudience(country, env = process.env) {
  const known = country && country !== UNKNOWN_COUNTRY ? country : null;
  const shown = known !== null && known !== 'IN' && !inquiryOnlyEverywhere(env);
  return { country: known, mode: shown ? 'shown' : 'inquiry' };
}

// Prices also get typed into artwork text ("18 inch - Rs 6200"). Rupee amounts are removed from the public artwork
// responses, and every other currency's amounts from inquiry-only ones. Only the response changes; the stored text does
// not. This is a safety net for the usual ways of typing a price, not a guarantee: a bare number with no currency sign,
// currency word or "/-" is not recognised, nor is an amount split across lines, written in words, or inside a picture.
// <typed-amounts>
// The same text in server/publicPricing.js and src/utils/typedAmounts.js (a test compares them). No look-behind: older
// phone browsers cannot read it, and the whole site would fail to start on them.
const SPACES = String.raw` \t\u00a0\u2000-\u200a\u202f`; // never a line break
const GAP = `[${SPACES}]*`;
const SEP = `${GAP}(?:[:.=\\-\u2013\u2014]${GAP}){0,2}`;
const SCALE = String.raw`(?:k|lakhs?|lacs?|l|crores?|cr|thousand)(?![A-Za-z])`;
const TAIL = `(?:\\.\\d+)?(?:${GAP}${SCALE})?(?:${GAP}\\/-)?`;
const TWO_UP = String.raw`\d[\d,]*\d`; // two characters or more
const SPACED = String.raw`\d{1,3}(?:[ \u00a0\u2009\u202f]\d{3}){1,4}(?![\d,])`; // "6 200"
const NUMBER = `(?:${SPACED}|${TWO_UP})`;
// What shows that the number after a price is a size or a count: "Rs 1200, 24-inch", "$40, 12 by 18".
const UNITS = String.raw`(?:["'\u2033\u2032\u201d%x\u00d7]|(?:inch(?:es)?|in|cm|mm|ft|feet|pcs|pieces?|cent(?:imet(?:re|er)s?)?|days?|weeks?|months?|years?|colou?rs?)(?![A-Za-z])|by(?=[ \t]*\d))`;
const NOT_A_MEASURE = `(?!\\d|,\\d)(?!${GAP}-?${GAP}${UNITS})`;
// Between a currency word and its number: "MRP (incl. of all taxes): 6200", "INR price - 6200".
const LEAD = `(?:${GAP}\\([^()\\n]{0,40}\\))?(?:${GAP}(?:price|rate|cost|amount)(?![A-Za-z]))?${SEP}`;
const RANGE_BEFORE = `(?:\\d[\\d,]*\\d(?:${GAP}(?:to|or)(?![A-Za-z])${GAP}|[-\u2013])){0,4}`; // "40 to 55 USD"

/** A number, with or without brackets around it. */
const bracketed = (number) => `(?:\\(${GAP}${number}${GAP}\\)|${number})`;

function amounts({ sign, word, wordFirst = word, code, bareSlash, qualifier }) {
  const unit = `(?:${sign}|${word})`;
  // the currency word or sign in brackets: "Price (in INR): 6200", "Price (US$): 40"
  const inBrackets = `[(\\[](?![^()\\[\\]\\n]{0,40}?\\d${GAP}(?:${wordFirst}|${sign}))(?:[^()\\[\\]\\n]{0,30}?[^A-Za-z()\\[\\]\\n])?(?:${wordFirst}|${sign})[^()\\[\\]0-9\\n]{0,30}[)\\]]`;
  // A two-figure number later in a list is taken only when no word follows it: "$40, 55, 70" but not "$40, 12 colours".
  const endsThere = `(?=${GAP}(?:$|[^A-Za-z0-9${SPACES}"'\\u2033\\u2032\\u201d%\\u00d7\\-\\u2013]`
    + `|[-\\u2013]${GAP}\\d+(?!\\d)(?!${GAP}-?${GAP}${UNITS})|(?:each|only|onwards|framed|unframed|with|without)(?![A-Za-z])`
    + `|(?:or|and|to)(?![A-Za-z])(?!${GAP}\\d[\\d,.]*${GAP}-?${GAP}${UNITS})|${unit}))`;
  const listed = `(?:${SPACED}|\\d[\\d,]*\\d\\d|\\d\\d${endsThere})`;
  // "40 US dollars", "40 Indian rupees"
  const called = `(?:(?:${qualifier})${GAP})?${word}`;
  // "Rs 6200 - 8500", "Rs 6200/8500/9900", "$40 to $55", "Rs 6200, 8500 or 9900"
  const range = `(?:-|\u2013|\u2014|\\/|to(?![A-Za-z]))${GAP}(?:${unit}${SEP})?${NUMBER}`;
  const list = `(?:,|;|&|or(?![A-Za-z])|and(?![A-Za-z]))${GAP}(?:${unit}${SEP})?${listed}`;
  const more = `(?:${GAP}(?:${range}|${list})${NOT_A_MEASURE}${TAIL})*`;
  const before = `\\d[\\d,]+\\d${GAP}`; // "6200 Rs. 18 inch": take the price before the unit too
  const after = `(?:${GAP}${word}(?!${SEP}\\d))?`; // "Rs 500 or 900 rupees": and the unit repeated at the end

  const signed = `${sign}${SEP}${bracketed(`(?:${SPACED}|\\d(?:[\\d,]*\\d)?)${TAIL}`)}${more}${after}`;
  const worded = (lead) => [
    `${lead}${LEAD}${bracketed(`${NUMBER}${TAIL}`)}${more}${after}`,
    `${lead}${LEAD}\\d(?:\\.\\d+)?${GAP}(?:${SCALE}|\\/-)`, // "Rs 5/-", "Rs 2 lakh"
  ];
  // may begin anywhere
  const free = [signed, ...worded(inBrackets)];
  // begins with a number: only at the start of one, which also keeps long runs of digits quick
  const numberFirst = [
    `${before}${signed}`,
    ...worded(`${before}(?:${inBrackets}|${wordFirst})`),
    `${RANGE_BEFORE}${TWO_UP}${TAIL}${GAP}${sign}(?!${SEP}\\d)`,
    `${RANGE_BEFORE}${NUMBER}${TAIL}${GAP}${called}(?!${SEP}\\d)`, // two or more: "1 rupee coin" is not a price
    `\\d+\\.\\d{1,2}${GAP}${called}(?!${SEP}\\d)`, // "5.50 euros"
    `\\d(?:\\.\\d+)?${GAP}${SCALE}${GAP}${word}`,
  ];
  if (code) numberFirst.push(`\\d+(?:\\.\\d+)?${GAP}${code}(?!${SEP}\\d)`); // "5 USD"
  if (bareSlash) numberFirst.push(`\\d[\\d,]+\\d(?:\\.\\d+)?${GAP}\\/-`);
  // begins with a currency word: only at the start of a word ("cars 500" holds no "rs 500")
  const wordStart = worded(wordFirst);
  // A number may follow a comma or full stop only when that does not belong to a longer number ("Small,40 USD").
  return new RegExp(`(?:${free.join('|')})|(^|(?:^|[^0-9])[.,]|[^0-9.,])(?:${numberFirst.join('|')})|(^|[^A-Za-z])(?:${wordStart.join('|')})`, 'gi');
}

const whole = (words) => `(?:${words})(?![A-Za-z])`;
const RUPEE_AMOUNTS = amounts({
  sign: '[\u20b9\u20a8]', word: `${whole('Rs|INR|MRP|rupees?')}\\.?`, code: whole('INR'), bareSlash: true, qualifier: 'Indian',
});
const OTHER_AMOUNTS = amounts({
  sign: '(?:(?:US|AU|CA|A|C|S)?\\$|\u20ac|\u00a3)',
  word: whole('USD|EUR|GBP|AUD|CAD|SGD|AED|dollars?|euros?|pounds? sterling(?!\\s+silver)'),
  // "the Dollar 2019 series" is not a price: only a currency code is read before its number
  wordFirst: whole('USD|EUR|GBP|AUD|CAD|SGD|AED|US dollars'), code: whole('USD|EUR|GBP'),
  qualifier: 'US|U\\.S\\.|Australian|Canadian|Singapore',
});

const AMOUNT_WITHHELD = '(contact us for pricing)';
const MARK = '\u0000';
// A line that is only a measurement and its amount ("18 inch - Rs 6200") keeps the measurement: the page already says
// "Contact us for pricing" once, so it is not repeated on every line of a price list.
// Gaps are bounded here, and only short lines that held an amount are looked at, so that long text stays quick.
const SPACE = String.raw`[ \t\u00a0]{0,8}`;
const MEASURE = String.raw`\d{1,6}(?:\.\d{1,3})?${SPACE}(?:["'\u2033\u2032\u201d]|inch(?:es)?|in|cm|mm|ft)?`;
const PRICE_LIST_LINE = new RegExp(
  `^([ \\t]{0,8}${MEASURE}(?:${SPACE}[x\u00d7*]${SPACE}${MEASURE}){0,3})${SPACE}(?:[-:=|\u2013\u2014]${SPACE}){0,2}${MARK}[ \\t.,;]{0,8}(\\r?)$`, 'i');
const tidyLine = (line) => (line.length <= 200 && line.includes(MARK) ? line.replace(PRICE_LIST_LINE, '$1$2') : line);

/** Marks each amount, keeping the character that showed where it began. */
const mark = (text, pattern) => text.replace(pattern, (found, numberLead, wordLead) => (numberLead || wordLead || '') + MARK);

/** The text with typed rupee amounts replaced, and with everyCurrency the amounts of other currencies too. */
function withholdAmounts(text, everyCurrency) {
  let marked = mark(text, RUPEE_AMOUNTS);
  if (everyCurrency) marked = mark(marked, OTHER_AMOUNTS);
  return marked.split('\n').map(tidyLine).join('\n').split(MARK).join(AMOUNT_WITHHELD);
}
// </typed-amounts>

function publicText(text, audience) {
  return typeof text === 'string' ? withholdAmounts(text, audience.mode !== 'shown') : text;
}

// Other public content (categories, About, Contact, site settings) should hold no price at all. A typed amount there is
// withheld from everyone who is not signed in. Addresses of pages and images are left as they are.
const NO_AMOUNTS = Object.freeze({ country: null, mode: 'inquiry' });
function withoutAmounts(value) {
  if (typeof value === 'string') return /^(https?:\/\/|\/)\S*$/i.test(value) ? value : publicText(value, NO_AMOUNTS);
  if (Array.isArray(value)) return value.map(withoutAmounts);
  if (value && typeof value === 'object' && !(value instanceof Date) && !Buffer.isBuffer(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutAmounts(v)]));
  }
  return value;
}

/** The price fields of a public artwork or size for this audience. */
const publicPriceFields = (record, audience) => (audience.mode === 'shown' ? { price_usd: record.price_usd } : {});

// The visitor's own request as sent back to them. A list of what is included, not of what is removed: the stored row also
// holds the catalogue base prices and the pricing basis (which names the markup), and may gain columns later.
const REQUEST_FIELDS = ['id', 'customer_name', 'customer_email', 'customer_phone', 'customer_message', 'status',
  'created_at', 'updated_at', 'quote_country_code', 'quote_currency', 'quote_total'];
const ITEM_FIELDS = ['id', 'order_request_id', 'artwork_id', 'artwork_size_id', 'quantity', 'snapshot_sku',
  'snapshot_title', 'snapshot_category', 'snapshot_size_label', 'snapshot_image', 'snapshot_availability', 'inquiry_type',
  'quoted_currency', 'quoted_unit_price', 'quoted_line_total', 'quote_country_code'];
const pick = (row, fields) => Object.fromEntries(fields.filter((f) => row[f] !== undefined).map((f) => [f, row[f]]));
// Money fields are left out altogether unless amounts may be shown to this request.
const AMOUNT_FIELDS = ['quote_currency', 'quote_total', 'quoted_currency', 'quoted_unit_price', 'quoted_line_total'];
const visible = (fields, audience) => (audience.mode === 'shown' ? fields : fields.filter((f) => !AMOUNT_FIELDS.includes(f)));
const publicItem = (row, audience) => {
  const out = pick(row, visible(ITEM_FIELDS, audience));
  for (const field of ['snapshot_title', 'snapshot_size_label']) if (out[field] !== undefined) out[field] = publicText(out[field], audience);
  return out;
};
const publicOrderRequest = (orderRequest, audience = NO_AMOUNTS) => ({
  ...pick(orderRequest, visible(REQUEST_FIELDS, audience)),
  items: (orderRequest.items || []).map((item) => publicItem(item, audience)),
});

module.exports = { pricingAudience, publicPriceFields, publicOrderRequest, inquiryOnlyEverywhere, pricingModeNote, publicText, withoutAmounts, UNKNOWN_COUNTRY };
