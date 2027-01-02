import { businessDateTime } from '../../utils/businessTime';
import { useState, useCallback } from 'react';

export const CATEGORY_LABELS = {
  SUPPLIER_PURCHASE: 'Payment to supplier for artworks',
  FREIGHT: 'Freight / shipping',
  PACKAGING: 'Packaging',
  INSURANCE: 'Insurance',
  CUSTOMS_DUTY: 'Customs duty',
  BROKERAGE: 'Brokerage / processing fee',
  OTHER: 'Other (describe)',
};
export const TREATMENT_LABELS = {
  SEPARATE: 'Paid separately (add to landed cost)',
  INCLUDED_IN_SUPPLIER_PRICE: 'Already included in the supplier price',
  UNCONFIRMED: 'Not confirmed yet',
};
export const METHOD_LABELS = {
  PIECES: 'By physical pieces',
  WEIGHT: 'By packed weight',
  UNITS: 'By saleable artworks / sets',
  VALUE: 'By purchase value',
  MANUAL: 'Enter amounts by hand',
};
export const STATE_LABELS = {
  ALLOCATED: 'Allocated in full',
  PARTIAL: 'Partly allocated',
  NOT_ALLOCATED: 'Not allocated',
  STALE: 'Out of date: allocate again',
  INCLUDED_IN_PRICE: 'In supplier price: not added',
  UNCONFIRMED: 'Not confirmed: not counted',
  CONTROL_TOTAL: 'Checked against line costs',
  VOID: 'Voided',
};
export const RECONCILIATION_LABELS = {
  financial: { RECONCILED: 'Costs reconciled', INCOMPLETE: 'Costs incomplete' },
  quantities: { RECONCILED: 'Quantities verified', INCOMPLETE: 'Quantities not verified', EXCEPTION: 'Documentation exception' },
  sets: { COMPLETE: 'All sets verified complete', INCOMPLETE: 'Incomplete or damaged sets', NOT_VERIFIED: 'Sets not verified' },
};
export const ISSUER_LABELS = {
  BUYER_PREPARED: 'Buyer-prepared record',
  SUPPLIER_AUTHORIZED: "Issued with the supplier's authorization",
};
export const USE_LABELS = { INTERNAL_RECORD: 'Internal record', CUSTOMS: 'Customs documentation' };
export const INCOTERMS = ['EXW', 'FCA', 'CPT', 'CIP', 'DAP', 'DPU', 'DDP', 'FAS', 'FOB', 'CFR', 'CIF'];
export const INVOICE_STATUS_LABELS ={ DRAFT: 'Draft', ISSUED: 'Issued', SUPERSEDED: 'Replaced by a revision', VOID: 'Void' };

// "1234.5" -> 123450; blank or not a plain amount -> null.
export function toMinor(value) {
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(value ?? '').trim());
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : null;
}
export const fromMinor = (minor) => `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;

const grouped = (s) => String(s).replace(/\B(?=(\d{3})+(?!\d)(?:\.\d+)?$)/g, ',');
export const money = (value, currency) => (value === null || value === undefined || value === '' ? '—' : `${currency} ${grouped(value)}`);
// { INR: "10.00", USD: "2.00" } -> "INR 10.00 + USD 2.00" (never added together).
export const moneyMap = (byCurrency) => {
  const parts = Object.entries(byCurrency || {}).map(([c, v]) => money(v, c));
  return parts.length ? parts.join(' + ') : '—';
};
// Per-set figures: one value, or the exact split when it does not divide evenly.
export const perSet = (split, currency) => {
  if (!split || !split.length) return '—';
  if (split.length === 1) return money(split[0].amount, currency);
  return split.map((s) => `${money(s.amount, currency)} × ${s.sets}`).join(', ');
};
export const perSetMap = (byCurrency) => {
  const parts = Object.entries(byCurrency || {}).map(([c, s]) => perSet(s, c));
  return parts.length ? parts.join(' + ') : '—';
};
// Stored rates and weights come back with fixed decimals ("80.000000"); show them as typed ("80").
export const trimDecimals = (record, ...keys) => {
  const copy = { ...record };
  keys.forEach((k) => {
    if (typeof copy[k] === 'string' && copy[k].includes('.')) copy[k] = copy[k].replace(/\.?0+$/, '');
  });
  return copy;
};
export const dateTime = (value) => businessDateTime(value) || '—';

export async function errorBody(error) {
  const body = error?.response?.data;
  if (body instanceof Blob) {
    try { return JSON.parse(await body.text()); } catch { return {}; }
  }
  return body || {};
}

// One busy / error / success state per panel. `run` resolves to the result, or undefined after showing the error.
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [message, setMessage] = useState('');
  const run = useCallback(async (work, success = '') => {
    setBusy(true);
    setError(null);
    setMessage('');
    try {
      const result = await work();
      setMessage(success);
      return result === undefined ? true : result;
    } catch (e) {
      const body = await errorBody(e);
      setError({ text: body.error || 'The request failed. Check your connection and try again.', code: body.code, body });
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  const clear = useCallback(() => { setError(null); setMessage(''); }, []);
  return { busy, error, message, run, clear };
}

export async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
