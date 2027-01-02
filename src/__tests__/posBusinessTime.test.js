// ARCH-POS-14 (L2, L3, L5): dates and times are the business's (New York), whatever zone the device is in. CI runs this
// file three times, in processes started in UTC, America/New_York and Asia/Kolkata: every expectation is the same in all.
import { businessDate, businessDateTime, saleDates } from '../utils/businessTime';
import { dayText } from '../pages/pos/posShared';

const plain = (text) => text.replace(/\u202f/g, ' ');
const at = (value) => plain(businessDateTime(value));

test('a moment is shown on the New York day, at month end and year end (L2)', () => {
  expect(businessDate('2027-01-01T04:59:59.000Z')).toBe('Dec 31, 2026');
  expect(businessDate('2027-01-01T05:00:00.000Z')).toBe('Jan 1, 2027');
  expect(businessDate('2027-04-01T03:59:00.000Z')).toBe('Mar 31, 2027'); // daylight time: four hours behind
  expect(dayText('2027-02-01T01:30:00.000Z')).toBe('Jan 31, 2027'); // an evening reversal or bank match
});

test('a calendar day stays the day written', () => {
  expect(businessDate('2026-12-23')).toBe('Dec 23, 2026');
  expect(businessDateTime('2027-01-01')).toBe('Jan 1, 2027');
  expect(dayText('2026-11-01')).toBe('Nov 1, 2026');
});

test('times follow daylight saving (L3)', () => {
  expect(at('2027-03-14T06:59:00.000Z')).toBe('Mar 14, 2027, 1:59 AM ET');
  expect(at('2027-03-14T07:00:00.000Z')).toBe('Mar 14, 2027, 3:00 AM ET');
  expect(at('2026-11-01T05:30:00.000Z')).toBe('Nov 1, 2026, 1:30 AM ET'); // before the clocks go back
  expect(at('2026-11-01T06:30:00.000Z')).toBe('Nov 1, 2026, 1:30 AM ET'); // and after
  expect(at('2026-12-23T20:40:00.000Z')).toBe('Dec 23, 2026, 3:40 PM ET');
});

test('the noon stored for a day entered without a time is not shown as a time', () => {
  expect(at('2026-12-26T17:00:00.000Z')).toBe('Dec 26, 2026'); // noon in winter
  expect(at('2026-07-04T16:00:00.000Z')).toBe('Jul 4, 2026'); // noon in summer
  expect(at('2026-12-26T17:00:00.001Z')).toBe('Dec 26, 2026, 12:00 PM ET');
});

test('nothing is shown for no value', () => {
  expect([businessDate(null), businessDate(''), businessDate('not a date'), businessDateTime(undefined)]).toEqual(['', '', '', '']);
});

test('the sale date line (L5)', () => {
  const line = (sale) => plain(saleDates(sale));
  const made = '2026-12-23T20:40:00.000Z';
  expect(line({ status: 'COMPLETED', sale_date: '2026-12-23', first_completed_at: made })).toBe('Sold Dec 23, 2026, 3:40 PM ET');
  // a past sale: its date only, whenever it was typed in
  expect(line({ status: 'COMPLETED', sale_date: '2026-12-26', first_completed_at: null, completed_at: made, created_at: made })).toBe('Sold Dec 26, 2026');
  // a time from another day is never attached to the sale date
  expect(line({ status: 'COMPLETED', sale_date: '2026-12-22', first_completed_at: made })).toBe('Sold Dec 22, 2026');
  expect(line({ status: 'OPEN', sale_date: null, created_at: made })).toBe('Started Dec 23, 2026, 3:40 PM ET');
  expect(line({ status: 'CANCELLED', sale_date: null, created_at: made, cancelled_at: '2026-12-24T15:05:00.000Z' }))
    .toBe('Started Dec 23, 2026, 3:40 PM ET · Cancelled Dec 24, 2026, 10:05 AM ET');
  expect(line({ status: 'OPEN', sale_date: '2026-12-23', first_completed_at: made })).toBe('Sold Dec 23, 2026, 3:40 PM ET'); // held again
});
