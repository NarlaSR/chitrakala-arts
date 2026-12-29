// ARCH-POS-01 (POS-10): what the profit, expense and cost screens share. Amounts come from the server as decimal text;
// nothing is calculated here.
import React from 'react';
import { money } from './posShared';

export const signedMoney = (value) => (value === null || value === undefined ? 'Unknown'
  : String(value).startsWith('-') ? `−${money(String(value).slice(1))}` : money(value));
export const minus = (value) => (Number(value) === 0 ? money(0) : signedMoney(String(value).startsWith('-') ? String(value).slice(1) : `-${value}`));
// ARCH-POS-14: how Profit and Books word a figure that may be unknown. "Nothing to count", "unknown", "partly known" and a
// confirmed zero each read differently, and both tabs use these same words.
export const counted = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const notes = (...parts) => parts.filter(Boolean).join('. ') || null;

export function feeRow({ total, actual, estimated, entries, known, missing, missingRefunds, estimates, charged }) {
  const payments = missing - missingRefunds;
  const what = [payments ? counted(payments, 'payment') : null, missingRefunds ? counted(missingRefunds, 'refund') : null].filter(Boolean).join(' and ');
  return {
    label: missing && known ? 'Known processing fees' : 'Processing fees',
    value: missing && !known ? 'Unknown' : minus(total),
    note: notes(
      entries === 0 ? 'No payments or refunds in this period' : null,
      missing ? (known ? `Does not include the unknown fees of ${what}` : `Unknown for ${what}`) : null,
      Number(estimated) !== 0 ? `Actual ${signedMoney(actual)}, estimated ${signedMoney(estimated)}` : null,
      entries > 0 && !missing && !known ? 'No fee is expected on a card refund' : null,
      // Fees charged and credited can cancel out, which is not the same as there being none.
      !missing && known > 0 && Number(total) === 0 ? `${estimates ? 'Estimated' : 'Confirmed'}: ${charged ? 'charges and credits cancel out, so no net fees' : 'no fees'}` : null,
    ),
  };
}

export function lossRow({ total, known, missing, pieces, recovered, estimated }) {
  return {
    label: missing && known ? 'Known cost written off' : 'Damaged or lost inventory written off',
    value: missing && !known ? 'Unknown' : minus(total),
    note: notes(
      !known && !missing ? 'No pieces written off in this period' : null,
      missing ? (known ? `Does not include ${counted(pieces, 'written-off piece')} with no known cost` : `No known cost for ${counted(pieces, 'written-off piece')}`) : null,
      recovered ? 'Less pieces recovered in this period' : null,
      estimated && Number(total) !== 0 ? 'Includes estimated costs' : null,
      !missing && known > 0 && !recovered && Number(total) === 0 ? `${estimated ? 'Estimated' : 'Confirmed'}: the pieces written off cost nothing` : null,
    ),
  };
}

// The dating rule for a cancelled shipment (POS-9), worded once for every screen that states it.
export const RECOVERY_DATE_RULE = 'Costs count on the cancellation date. A recovery counts on the later of the date you received it and the cancellation date.';

// F-22: use tax on purchases still waiting for a decision is unknown, not nothing.
export function purchaseTaxRow({ total, undecided, label = 'Use tax' }) {
  const known = Number(total) !== 0;
  return {
    label: undecided && known ? `Known ${label[0].toLowerCase()}${label.slice(1)}` : label,
    value: undecided && !known ? 'Unknown' : minus(total),
    note: undecided ? (known ? `Does not include ${counted(undecided, 'purchase')} waiting for your use tax decision`
      : `${counted(undecided, 'purchase is', 'purchases are')} waiting for your use tax decision`) : null,
  };
}

// A tax figure that leaves out purchases awaiting a use tax decision: a zero then means unknown, not nothing due.
export const taxAmount = (value, undecided) => (undecided && !Number(value) ? 'Unknown' : signedMoney(value));
export const withoutUseTax = (undecided) => (undecided ? `Does not include use tax on ${counted(undecided, 'purchase')} waiting for your decision` : null);

// The loss after recoveries, in this period. A period with more recovered than paid shows a net recovery, as an addition.
export function cancelledRow({ total, shipments }) {
  const sum = (key) => shipments.reduce((cents, s) => cents + Math.round(Number(s[key]) * 100), 0);
  const [paid, recovered] = [sum('paid'), sum('recovered')];
  const side = (key, cents) => (!cents && shipments.some((s) => s[`${key}_without_rate`]) ? 'unknown' : money(cents / 100));
  const unrated = shipments.some((s) => s.without_rate > 0);
  const nothing = unrated && !paid && !recovered; // no amount has a dollar figure: no $0.00 is stated anywhere
  const onlyRecovery = nothing && shipments.some((s) => s.recovered_without_rate) && !shipments.some((s) => s.paid_without_rate);
  const what = Number(total) < 0 || onlyRecovery ? 'recovery' : 'loss';
  return {
    label: `${unrated && !nothing ? 'Known net' : 'Net'} ${what} on cancelled shipments`,
    value: nothing ? 'Unknown' : minus(total),
    note: notes(
      nothing ? 'Rupee amounts have no exchange rate' : `${unrated ? 'Known amounts in this period' : 'In this period'}: paid ${side('paid', paid)}, recovered ${side('recovered', recovered)}`,
      unrated && !nothing ? 'Rupee amounts without an exchange rate are not in this figure' : null,
      shipments.some((s) => s.unconfirmed > 0) ? 'Provisional: some costs are not confirmed as paid apart from the supplier’s price' : null,
    ),
  };
}

// One shipment's line of the Cancelled shipments card.
export function shipmentAmounts(s) {
  const unrated = s.without_rate > 0;
  if (unrated && !Number(s.paid) && !Number(s.recovered)) return 'amounts unknown.';
  const net = String(s.not_recovered);
  const what = Number(net) < 0 ? `net recovery ${signedMoney(net.slice(1))}` : `net loss ${signedMoney(net)}`;
  const side = (key) => (s[`${key}_without_rate`] && !Number(s[key]) ? 'unknown' : signedMoney(s[key]));
  return `${unrated ? 'known amounts only: ' : ''}amount paid ${side('paid')}, amount recovered ${side('recovered')}, ${what}.`;
}

// The same words for a profit heading on Profit and on Books. Books is also provisional while anything in the books is.
export const profitLabel = (which, { noCost, missingFigures, provisional }) => (noCost ? `${which[0].toUpperCase()}${which.slice(1)} profit`
  : missingFigures ? `Provisional ${which} profit, from known figures` : provisional ? `Provisional ${which} profit` : `${which[0].toUpperCase()}${which.slice(1)} profit`);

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
  SUPPLIER_SETTLEMENT: 'Settlement with a supplier', OWNER_FUNDING: 'Owner contribution',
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
