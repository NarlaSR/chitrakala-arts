// ARCH-POS-01 (POS-10): what the profit, expense and cost screens share. Amounts come from the server as decimal text;
// nothing is calculated here.
import React from 'react';
import { money } from './posShared';

export const signedMoney = (value) => (value === null || value === undefined ? 'Unknown'
  : String(value).startsWith('-') ? `−${money(String(value).slice(1))}` : money(value));
export const minus = (value) => (Number(value) === 0 ? money(0) : signedMoney(String(value).startsWith('-') ? String(value).slice(1) : `-${value}`));
export const inr = (value) => `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const inCurrency = (value, currency) => (currency === 'INR' ? inr(value) : signedMoney(value));

export const costStatusName = { COMPLETE: 'Actual', ESTIMATED: 'Estimated', INCOMPLETE: 'Incomplete', NOT_APPLICABLE: 'No cost' };
export const CostBadge = ({ status }) => <span className={`pos-badge cost-${status}`}>{costStatusName[status] || 'Not recorded'}</span>;

export const categoryName = {
  SHIPPING: 'Shipping', PACKAGING: 'Packaging', EXHIBITION: 'Exhibitions', MARKETING: 'Marketing', SOFTWARE: 'Software',
  PAYMENT_PROCESSING: 'Payment processing (not on a payment)', CHARGEBACK: 'Chargeback lost (money taken back)', GENERAL: 'General operating',
};
export const natureName = {
  OPERATING: 'Operating expense', INVENTORY_PURCHASE: 'Purchase of inventory', CAPITALIZED_FREIGHT: 'Freight or duty in inventory cost',
  SUPPLIER_SETTLEMENT: 'Settlement with a supplier', OWNER_FUNDING: 'Owner putting money in',
};

// The two ranges the owner compares between the Profit, Expenses and Books tabs.
export function RangeButtons({ today, onPick }) {
  return (
    <div className="pos-row" role="group" aria-label="Quick date ranges">
      <button type="button" className="pos-link" onClick={() => onPick({ from: `${today.slice(0, 7)}-01`, to: today })}>This month</button>
      <button type="button" className="pos-link" onClick={() => onPick({ from: `${today.slice(0, 4)}-01-01`, to: today })}>This year</button>
    </div>
  );
}

export function Field({ label, small, wide, children }) {
  return <label className={`pos-field${small ? ' small' : ''}${wide ? ' wide' : ''}`}>{label}{children}</label>;
}

// A rupee rate: the figure, the day it applied and where it was taken from. All three, or the amount stays unknown.
export function RateFields({ value, onChange, today, name = '' }) {
  const set = (key) => (e) => onChange({ ...value, [key]: e.target.value });
  return (
    <div className="pos-row">
      <Field label="Rupees for $1" small><input inputMode="decimal" aria-label={`${name} rupees for one dollar`.trim()} value={value.rate || ''} onChange={set('rate')} /></Field>
      <Field label="Rate date" small><input type="date" max={today} aria-label={`${name} rate date`.trim()} value={value.date || ''} onChange={set('date')} /></Field>
      <Field label="Where the rate is from"><input maxLength={255} aria-label={`${name} rate source`.trim()} value={value.source || ''} onChange={set('source')} placeholder="Bank advice, card statement…" /></Field>
    </div>
  );
}
