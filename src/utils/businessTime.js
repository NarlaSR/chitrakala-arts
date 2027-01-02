// ARCH-POS-14 (L2, L3, L5): one way to show business dates and times. The business keeps United States Eastern time
// (America/New_York, daylight saving included), whatever time zone the device is set to.
export const BUSINESS_TIME_ZONE = 'America/New_York';

const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;
const clock = new Intl.DateTimeFormat('en-US', { timeZone: BUSINESS_TIME_ZONE, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });

const moment = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};
const dayIn = (date, timeZone) => date.toLocaleDateString('en-US', { dateStyle: 'medium', timeZone });

// A day typed without a time (a past sale, money dated earlier) is stored as exactly noon. That noon is not a time
// anyone saw, so it is never shown.
const isDayOnly = (date) => date.getUTCMilliseconds() === 0 && clock.format(date) === '12:00:00';

/** "Dec 23, 2026". A plain YYYY-MM-DD is that calendar day; anything with a time is the business day of that moment. */
export function businessDate(value) {
  const plain = typeof value === 'string' && PLAIN_DAY.test(value);
  const date = moment(plain ? `${value}T12:00:00Z` : value);
  return date ? dayIn(date, plain ? 'UTC' : BUSINESS_TIME_ZONE) : '';
}

/** "Dec 23, 2026, 3:40 PM ET". The date alone when no time of day was recorded. */
export function businessDateTime(value) {
  if (typeof value === 'string' && PLAIN_DAY.test(value)) return businessDate(value);
  const date = moment(value);
  if (!date) return '';
  if (isDayOnly(date)) return dayIn(date, BUSINESS_TIME_ZONE);
  return `${date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: BUSINESS_TIME_ZONE })} ET`;
}

// The server writes its own audit lines into a shipment's notes with a UTC time. Only those times are shown in business
// time; nothing else in the notes is changed, and the stored text stays as it is.
const AUDIT_TIME = /^((?:Cancelled|Marked Shipped) by .*? at )(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)(?=: )/gm;
export const auditNotes = (notes) => String(notes || '').replace(AUDIT_TIME, (all, lead, at) => `${lead}${businessDateTime(at)}`);

// L5: when the sale was made, in business time. The time shows only for a sale completed at the counter or from a
// request on its sale date: a past sale has a date, and the moment it was typed in is not when it was sold.
export function saleDates(sale) {
  const parts = [];
  if (sale.sale_date) {
    const at = sale.first_completed_at;
    parts.push(`${sale.status === 'CANCELLED' ? 'First completed' : 'Sold'} ${at && businessDate(at) === businessDate(sale.sale_date) ? businessDateTime(at) : businessDate(sale.sale_date)}`);
  } else if (sale.created_at) parts.push(`Started ${businessDateTime(sale.created_at)}`);
  if (sale.status === 'CANCELLED' && sale.cancelled_at) parts.push(`Cancelled ${businessDateTime(sale.cancelled_at)}`);
  return parts.join(' · ');
}
