// ARCH-POS-01 (POS-10): money spent. A mistake is corrected by reversing the entry, never by editing it.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { Notice, failure, useAction, requestIdFor, dayText } from './posShared';
import { signedMoney, inCurrency, categoryName, natureName, Field, RateFields, RangeButtons } from './financeShared';

const blankExpense = (today) => ({
  expense_date: today, nature: 'OPERATING', category: '', currency: 'USD', amount: '', fx: {}, description: '', vendor: '', reference: '',
  paid_from: 'BUSINESS', duplicate_reason: '', not_on_a_payment: false, reason: '',
});

// What each type does, so that money put in, goods bought and a supplier paid off are not mistaken for running costs.
const typeHint = {
  OPERATING: 'A running cost of the business, counted in profit. Paid with your own money? Say so under “Paid from”: it is still an expense, not money put in.',
  INVENTORY_PURCHASE: 'Goods bought for sale. Not an expense now: it reaches profit through the cost of each piece when it is sold (Costs tab).',
  CAPITALIZED_FREIGHT: 'Freight or duty on goods you bought. It is part of their cost, recorded with the shipment, and is not counted again here.',
  SUPPLIER_SETTLEMENT: 'Paying a supplier what is owed for goods. It is not a new purchase or cost.',
  OWNER_FUNDING: 'Your own money put into the business. It is not a sale or an expense and does not change profit. Match it to the deposit on the Bank tab.',
};

export default function FinanceExpenses() {
  const today = businessToday();
  const [busy, run] = useAction();
  const [form, setForm] = useState(() => blankExpense(today));
  const [fixing, setFixing] = useState(null); // the entry being corrected
  const [duplicate, setDuplicate] = useState(false);
  const [notice, setNotice] = useState(null);
  const [period, setPeriod] = useState({ from: `${today.slice(0, 4)}-01-01`, to: today });
  const [listed, setListed] = useState({ from: `${today.slice(0, 4)}-01-01`, to: today }); // the dates of the list on screen
  const [entries, setEntries] = useState(null);
  const [reversing, setReversing] = useState({ id: null, reason: '' });
  const ids = useRef(null);

  const load = useCallback(async (p) => {
    try { setEntries((await financeAPI.expenses(p)).expenses); setListed(p); } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, []);
  useEffect(() => { load({ from: `${today.slice(0, 4)}-01-01`, to: today }); }, [load, today]);

  // A reason for "this really was paid twice" belongs to the entry it was asked about: changing the entry asks again.
  const change = (next) => { setForm({ ...next, duplicate_reason: '' }); setDuplicate(false); };
  const set = (key) => (e) => {
    const next = { ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value };
    if (key === 'duplicate_reason') setForm(next); else change(next);
  };

  const putIn = form.nature === 'OWNER_FUNDING';
  const body = () => {
    const b = {
      expense_date: form.expense_date, nature: form.nature, currency: form.currency, amount: form.amount.trim(), description: form.description,
      // Money put in arrives in the business's own money, so it can be matched to the deposit.
      vendor: form.vendor, reference: form.reference, paid_from: putIn ? 'BUSINESS' : form.paid_from,
    };
    if (form.nature === 'OPERATING') b.category = form.category;
    if (form.currency === 'INR') Object.assign(b, { fx_rate: form.fx.rate || undefined, fx_date: form.fx.date || undefined, fx_source: form.fx.source || undefined });
    if (duplicate && form.duplicate_reason.trim()) b.duplicate_reason = form.duplicate_reason;
    if (form.nature === 'OPERATING' && form.category === 'PAYMENT_PROCESSING') b.not_on_a_payment = form.not_on_a_payment;
    if (fixing) b.reason = form.reason;
    return b;
  };

  const save = (event) => {
    event.preventDefault();
    run(async () => {
      setNotice(null);
      const sent = body();
      const request = { ...sent, client_request_id: requestIdFor(ids, { fixing: fixing?.id || null, sent }) };
      try {
        const done = fixing ? await financeAPI.correctExpense(fixing.id, request) : await financeAPI.addExpense(request);
        const what = `${natureName[sent.nature]}, ${inCurrency(sent.amount, sent.currency)} on ${dayText(sent.expense_date)}`;
        setNotice({ kind: 'success', text: done.created === false ? 'This was already recorded; nothing was added twice.' : fixing ? `Corrected: the old entry is reversed and the new one recorded (${what}).` : `Recorded. ${what}.` });
        ids.current = null;
        setForm(blankExpense(today));
        setFixing(null);
        setDuplicate(false);
        await load(period);
      } catch (e) {
        const f = failure(e);
        if (['DUPLICATE_EXPENSE', 'ALREADY_SHIPMENT_COST', 'ALREADY_PAYMENT_FEE', 'ALREADY_TAX_PAYMENT'].includes(f.code)) setDuplicate(true);
        setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
        if (f.code === 'NO_ANSWER') await load(period);
      }
    });
  };

  const startFix = (e) => {
    setFixing(e);
    setDuplicate(false);
    setNotice(null);
    setForm({
      ...blankExpense(today), expense_date: e.expense_date, nature: e.nature, category: e.category || '', currency: e.original_currency, amount: e.original_amount,
      fx: e.fx_rate ? { rate: String(Number(e.fx_rate)), date: e.fx_date, source: e.fx_source } : {}, description: e.description, vendor: e.vendor || '',
      reference: e.reference || '', paid_from: e.paid_from || 'BUSINESS', not_on_a_payment: e.category === 'PAYMENT_PROCESSING',
    });
    window.scrollTo({ top: 0 });
  };

  const reverse = (entry) => run(async () => {
    setNotice(null);
    try {
      await financeAPI.reverseExpense(entry.id, { client_request_id: requestIdFor(ids, { reverse: entry.id, reason: reversing.reason }), reason: reversing.reason });
      setNotice({ kind: 'success', text: 'Reversed. The entry stays in the records with its reversal.' });
      setReversing({ id: null, reason: '' });
      await load(period);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  });

  return (
    <>
      <form className="pos-card" onSubmit={save} data-testid="expense-form">
        <h2>{fixing ? `Correct the entry of ${dayText(fixing.expense_date)}` : putIn ? 'Record money you put in' : 'Record money spent'}</h2>
        <div className="pos-row">
          <Field label="Transaction type" wide><select value={form.nature} onChange={set('nature')}>{Object.entries(natureName).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
          {form.nature === 'OPERATING' && (
            <Field label="Category" wide><select required value={form.category} onChange={set('category')}><option value="">Choose…</option>{Object.entries(categoryName).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
          )}
        </div>
        <p className="pos-muted">{typeHint[form.nature]}{form.nature === 'OPERATING' && form.category === 'EXHIBITION' ? ' Exhibitions: for example, a booth fee. Record it once.' : ''}</p>
        <div className="pos-row">
          <Field label={putIn ? 'Date put in' : 'Date spent'} small><input type="date" required max={today} value={form.expense_date} onChange={set('expense_date')} /></Field>
          <Field label="Currency" small><select value={form.currency} onChange={set('currency')}><option value="USD">US dollars</option><option value="INR">Rupees</option></select></Field>
          <Field label="Amount" small><input inputMode="decimal" required value={form.amount} onChange={set('amount')} /></Field>
        </div>
        {form.currency === 'INR' && (
          <>
            <RateFields value={form.fx} today={today} onChange={(fx) => change({ ...form, fx })} />
            {!form.fx.rate && <p className="pos-muted">Without a rate the dollar amount stays unknown and the report is provisional.</p>}
          </>
        )}
        <Field label="Description"><input required maxLength={500} value={form.description} onChange={set('description')} /></Field>
        <div className="pos-row">
          <Field label={putIn ? 'Who put it in' : 'Paid to'}><input maxLength={255} value={form.vendor} onChange={set('vendor')} /></Field>
          <Field label="Receipt or reference"><input maxLength={255} value={form.reference} onChange={set('reference')} /></Field>
          {!putIn && <Field label="Paid from" wide><select value={form.paid_from} onChange={set('paid_from')}><option value="BUSINESS">Business money</option><option value="OWNER_PERSONAL">Owner’s personal funds</option></select></Field>}
        </div>
        {form.category === 'PAYMENT_PROCESSING' && form.nature === 'OPERATING' && (
          <label className="pos-check"><input type="checkbox" checked={form.not_on_a_payment} onChange={set('not_on_a_payment')} /> This charge is not on any payment (fees on payments are already counted)</label>
        )}
        {fixing && <Field label="What was wrong"><input required minLength={5} maxLength={1000} value={form.reason} onChange={set('reason')} /></Field>}
        {duplicate && <Field label="Why this is a different payment"><input maxLength={500} value={form.duplicate_reason} onChange={set('duplicate_reason')} /></Field>}
        {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
        <div className="pos-row">
          <button type="submit" className="pos-button primary" disabled={busy}>{fixing ? 'Save the correction' : 'Record'}</button>
          {fixing && <button type="button" className="pos-link" onClick={() => { setFixing(null); setForm(blankExpense(today)); setDuplicate(false); }}>Cancel</button>}
        </div>
      </form>

      <div className="pos-card">
        <h2>Recorded</h2>
        <form data-filter className="pos-row" onSubmit={(e) => { e.preventDefault(); load(period); }}>
          <Field label="From" small><input type="date" required value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} /></Field>
          <Field label="To" small><input type="date" required value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} /></Field>
          <button type="submit" className="pos-button">Show</button>
        </form>
        <RangeButtons today={today} onPick={(p) => { setPeriod(p); load(p); }} />
        <p className="pos-muted">Entries dated {dayText(listed.from)} to {dayText(listed.to)}.</p>
        {entries && !entries.length && <p className="pos-muted">Nothing recorded in these dates.</p>}
        <ul className="pos-lines">
          {(entries || []).map((e) => (
            <li key={e.id} className={e.reversed_by_id ? 'pos-void' : ''}>
              <div className="pos-line-head">
                <span>{e.description}
                  <small>{dayText(e.expense_date)} · {e.nature === 'OPERATING' ? categoryName[e.category] : natureName[e.nature]}{e.nature === 'OWNER_FUNDING' ? ' · money coming in' : ''}{e.vendor ? ` · ${e.vendor}` : ''}{e.reference ? ` · ref ${e.reference}` : ''}{e.paid_from === 'OWNER_PERSONAL' ? ' · from my own money' : ''}</small>
                  {e.original_currency === 'INR' && <small>{inCurrency(e.original_amount, 'INR')}{e.fx_rate ? ` at ${Number(e.fx_rate)} on ${dayText(e.fx_date)}, ${e.fx_source}` : ' · exchange rate not yet known'}</small>}
                  {e.duplicate_reason && <small>Said to be a separate payment: {e.duplicate_reason}</small>}
                  {e.reversed_by_id && <small>Reversed: {e.reversal_reason}</small>}
                </span>
                {e.original_currency === 'INR' && (e.usd === null || e.usd === undefined)
                  ? <strong>{inCurrency(e.original_amount, 'INR')}<small>US dollar amount missing</small></strong>
                  : <strong>{signedMoney(e.usd)}</strong>}
              </div>
              {!e.reversed_by_id && e.original_currency === 'INR' && !e.fx_rate && (
                <button type="button" className="pos-button" aria-label={`Add the exchange rate for ${e.description}`} onClick={() => startFix(e)}>Add the exchange rate</button>
              )}
              {!e.reversed_by_id && (reversing.id === e.id
                ? (
                  <div className="pos-row">
                    <Field label="Why is it being reversed?"><input maxLength={1000} value={reversing.reason} onChange={(x) => setReversing({ id: e.id, reason: x.target.value })} /></Field>
                    <button type="button" className="pos-button primary" disabled={busy || reversing.reason.trim().length < 5} onClick={() => reverse(e)}>Reverse it</button>
                    <button type="button" className="pos-link" onClick={() => setReversing({ id: null, reason: '' })}>Cancel</button>
                  </div>
                )
                : (
                  <div className="pos-row">
                    <button type="button" className="pos-link" aria-label={`Correct: ${e.description}, ${dayText(e.expense_date)}`} onClick={() => startFix(e)}>Correct</button>
                    <button type="button" className="pos-link danger" aria-label={`Reverse: ${e.description}, ${dayText(e.expense_date)}`} onClick={() => setReversing({ id: e.id, reason: '' })}>Reverse</button>
                  </div>
                ))}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
