// ARCH-POS-14 (W-03): a stored status code in the words a person reads. Messages only: codes and records are unchanged.
const statusWords = (code) => String(code).toLowerCase().replace(/_/g, ' ');
const statusLabel = (code) => statusWords(code).replace(/^./, (c) => c.toUpperCase());

// What the owner's notices say in place of stored codes.
const listingWords = (code) => ({ IN_STOCK: 'sold from stock', MADE_TO_ORDER: 'made to order' })[code] || statusWords(code || 'not recorded');
const quoteBasisWords = (basis) => ({
  USD_BASE: 'US dollar price',
  USD_INTL_15: 'US dollar price plus 15% for outside the United States',
  INR_BASE: 'India rupee price',
})[basis] || 'price basis not recorded';
/** The country of the sender's connection. "ZZ" or nothing: it was not confirmed. */
const countryName = (code) => {
  if (!code || code === 'ZZ') return 'not confirmed';
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code); } catch { return code; }
};
// The business keeps United States Eastern time, and says so beside every time it states.
const easternTime = (date = new Date()) => new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York', year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
}).format(date);

module.exports = { statusWords, statusLabel, listingWords, quoteBasisWords, countryName, easternTime };
