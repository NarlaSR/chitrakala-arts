// ARCH-POS-01 (POS-12): use tax on the business's own purchases, and the owner's adjustments to the tax due. Entries are
// reversed, never edited.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { Notice, failure, money, useAction, requestIdFor, dayText } from './posShared';
import { signedMoney, Field } from './financeShared';

const sourceName = { OUT_OF_STATE: 'Bought outside Georgia', GEORGIA_LOWER_RATE: 'Bought in Georgia at a lower local rate', INVENTORY_WITHDRAWN: 'Taken from stock for your own use' };
const determinationName = { TAXABLE: 'Use tax is due', NOT_TAXABLE: 'No use tax is due', UNDECIDED: 'Not decided yet' };
const paidName = { NONE: 'No tax paid on it', GEORGIA: 'Georgia tax paid', OTHER_STATE: 'Tax paid to another state', FOREIGN: 'Tax paid to another country' };

const blank = (to, today) => {
  const day = to < today ? to : today;
  return { source: '', determination: '', determination_note: '', purchase_date: day, use_date: day, vendor: '', invoice_reference: '', description: '',
    duplicate_reason: '', finance_entry_id: '', purchase_amount: '', taxable_amount: '', tax_location_id: '', paid_in: 'NONE', paid_state_tax: '', paid_local_tax: '',
    claim_credit: false, reciprocity_evidence: '' };
};

export default function FinanceTaxEntries({ from, to, reload }) {
  const today = businessToday();
  const [busy, run] = useAction();
  const [data, setData] = useState(null);
  const [adjustments, setAdjustments] = useState([]);
  const [form, setForm] = useState(null);
  const [adjust, setAdjust] = useState({ date: to < today ? to : today, direction: '', amount: '', reason: '', evidence_reference: '', tax_location_id: '' });
  const [undo, setUndo] = useState({ key: null, reason: '' });
  const [notice, setNotice] = useState(null);
  const [duplicate, setDuplicate] = useState(false);
  const ids = useRef(null);

  const load = useCallback(async () => {
    try {
      const [use, adj] = await Promise.all([financeAPI.useTax({ from, to }), financeAPI.taxAdjustments({ from, to })]);
      setData(use);
      setAdjustments(adj.adjustments);
    } catch (e) { setNotice({ kind: 'error', text: failure(e).message }); }
  }, [from, to]);
  useEffect(() => { load(); }, [load]);

  const act = (work, done) => run(async () => {
    setNotice(null);
    try {
      const made = await work();
      ids.current = null;
      setNotice({ kind: 'success', text: made.created === false ? 'This was already recorded; nothing was added twice.' : done });
      await load();
      await reload();
      return true;
    } catch (e) {
      const f = failure(e);
      if (f.code === 'POSSIBLE_DUPLICATE') setDuplicate(true);
      setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
      if (f.code === 'NO_ANSWER') await load();
      return false;
    }
  });

  const set = (key) => (e) => setForm({ ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const taxable = form?.determination === 'TAXABLE';
  const linked = (id) => {
    const e = data.expenses.find((x) => String(x.id) === id);
    setForm({ ...form, finance_entry_id: id, ...(e ? { vendor: e.vendor || form.vendor, description: e.description, purchase_amount: e.amount, taxable_amount: e.amount, purchase_date: e.date } : {}) });
  };
  const add = (e) => {
    e.preventDefault();
    const sent = { ...form, claim_credit: form.paid_in === 'OTHER_STATE' && form.claim_credit };
    act(() => financeAPI.addUseTax({ ...sent, client_request_id: requestIdFor(ids, sent) }), 'The purchase is recorded.')
      .then((ok) => { if (ok) { setForm(null); setDuplicate(false); } });
  };
  const addAdjustment = (e) => {
    e.preventDefault();
    act(() => financeAPI.addTaxAdjustment({ ...adjust, client_request_id: requestIdFor(ids, adjust) }), 'The adjustment is recorded.')
      .then((ok) => { if (ok) setAdjust({ ...adjust, direction: '', amount: '', reason: '', evidence_reference: '', tax_location_id: '' }); });
  };
  const reverse = (key, call) => {
    const sent = { reason: undo.reason };
    act(() => call({ ...sent, client_request_id: requestIdFor(ids, { key, ...sent }) }), 'The entry is reversed.')
      .then((ok) => { if (ok) setUndo({ key: null, reason: '' }); });
  };
  const undoRow = (key, call) => (undo.key === key ? (
    <div className="pos-row">
      <Field label="Why is this entry wrong?"><input maxLength={500} value={undo.reason} onChange={(e) => setUndo({ ...undo, reason: e.target.value })} /></Field>
      <button type="button" className="pos-button primary" disabled={busy || undo.reason.trim().length < 5} onClick={() => reverse(key, call)}>Reverse the entry</button>
      <button type="button" className="pos-link" onClick={() => setUndo({ key: null, reason: '' })}>Cancel</button>
    </div>
  ) : <button type="button" className="pos-link danger" onClick={() => setUndo({ key, reason: '' })}>Recorded by mistake</button>);

  return (
    <div className="pos-card" data-testid="tax-entries">
      <h2>Use tax on your own purchases</h2>
      <p className="pos-muted">For things the business bought without Georgia sales tax and uses itself. Goods bought to sell are not listed here unless you take them for your own use. The price stays where you recorded it; only the tax is added to your costs.</p>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {data && !data.items.length && <p className="pos-muted">None dated in this period.</p>}
      <ul className="pos-lines">
        {(data?.items || []).map((u) => (
          <li key={u.id}>
            <div className="pos-line-head">
              <span>{u.description} · {u.vendor}
                <small>{sourceName[u.source]} · first used {dayText(u.use_date)} · price {money(u.purchase_amount)}{u.determination === 'TAXABLE' ? ` · taxed on ${money(u.taxable_amount)} at county ${u.county_code}` : ''}{u.paid_in !== 'NONE' ? ` · ${paidName[u.paid_in].toLowerCase()}: state ${money(u.paid_state_tax)}, local ${money(u.paid_local_tax)}${u.paid_in === 'OTHER_STATE' ? (u.reciprocity_evidence ? ', state part credited' : ', not credited') : u.paid_in === 'FOREIGN' ? ', not credited' : ''}` : ''}</small>
                <small>{determinationName[u.determination]}: {u.determination_note}</small>
                {u.reversed_at && <small>Reversed: {u.reversal_reason}</small>}</span>
              <strong>{u.determination !== 'TAXABLE' ? '—' : u.reversed_at ? <s>{money(Number(u.state_tax) + Number(u.local_tax))}</s> : money((Number(u.state_tax) + Number(u.local_tax)).toFixed(2))}</strong>
            </div>
            {!u.reversed_at && undoRow(`use-${u.id}`, (body) => financeAPI.reverseUseTax(u.id, body))}
          </li>
        ))}
      </ul>

      {!form ? (
        <button type="button" className="pos-button" onClick={() => { setForm(blank(to, today)); setDuplicate(false); setNotice(null); }}>Add a purchase to review</button>
      ) : data && (
        <form onSubmit={add}>
          <h3>A purchase to review</h3>
          <Field label="Expense that paid for it (optional)"><select value={form.finance_entry_id} onChange={(e) => linked(e.target.value)}>
            <option value="">Not linked</option>
            {data.expenses.map((e) => <option key={e.id} value={e.id}>{dayText(e.date)} · {e.description} · {money(e.amount)}</option>)}
          </select></Field>
          <div className="pos-row">
            <Field label="Seller"><input required maxLength={255} value={form.vendor} onChange={set('vendor')} /></Field>
            <Field label="Invoice number (optional)" small><input maxLength={100} value={form.invoice_reference} onChange={set('invoice_reference')} /></Field>
          </div>
          <Field label="What was bought"><input required maxLength={500} value={form.description} onChange={set('description')} /></Field>
          <div className="pos-row">
            <Field label="Date bought" small><input type="date" required max={today} value={form.purchase_date} onChange={set('purchase_date')} /></Field>
            <Field label="First used in Georgia" small><input type="date" required max={today} min={form.purchase_date} value={form.use_date} onChange={set('use_date')} /></Field>
            <Field label="Purchase price ($)" small><input inputMode="decimal" required value={form.purchase_amount} onChange={set('purchase_amount')} /></Field>
          </div>
          <div className="pos-row">
            <Field label="How it was bought" wide><select required value={form.source} onChange={set('source')}>
              <option value="">Choose…</option>
              {Object.entries(sourceName).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select></Field>
            <Field label="Your decision" wide><select required value={form.determination} onChange={set('determination')}>
              <option value="">Choose…</option>
              {Object.entries(determinationName).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select></Field>
          </div>
          <Field label="What the decision is based on"><input required minLength={10} maxLength={500} value={form.determination_note} onChange={set('determination_note')} /></Field>
          {taxable && (
            <div className="pos-row">
              <Field label="Amount taxed ($)" small><input inputMode="decimal" required value={form.taxable_amount} onChange={set('taxable_amount')} /></Field>
              <Field label="Where it is used" wide><select required value={form.tax_location_id} onChange={set('tax_location_id')}>
                <option value="">Choose…</option>
                {data.locations.map((l) => <option key={l.id} value={l.id}>{l.name} (county {l.county_code})</option>)}
              </select></Field>
              <Field label="Tax already paid on it" wide><select value={form.paid_in} onChange={set('paid_in')}>
                {Object.entries(paidName).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select></Field>
            </div>
          )}
          {taxable && form.paid_in !== 'NONE' && (
            <div className="pos-row">
              <Field label="State or country tax paid ($)" small><input inputMode="decimal" value={form.paid_state_tax} onChange={set('paid_state_tax')} /></Field>
              <Field label="Local tax paid ($)" small><input inputMode="decimal" value={form.paid_local_tax} onChange={set('paid_local_tax')} /></Field>
            </div>
          )}
          {taxable && form.paid_in === 'OTHER_STATE' && (
            <>
              <label className="pos-check"><input type="checkbox" checked={form.claim_credit} onChange={set('claim_credit')} /> That state gives the same credit for Georgia tax: take its state tax off</label>
              {form.claim_credit && <Field label="How you know it does"><input required minLength={20} maxLength={500} value={form.reciprocity_evidence} onChange={set('reciprocity_evidence')} /></Field>}
              <p className="pos-muted">Local tax paid to another state is never credited.</p>
            </>
          )}
          {taxable && form.paid_in === 'FOREIGN' && <p className="pos-muted">Tax paid to another country is kept on record but not taken off: whether Georgia allows it has not been verified.</p>}
          {duplicate && <Field label="Why is this a different purchase?"><input minLength={5} maxLength={500} value={form.duplicate_reason} onChange={set('duplicate_reason')} /></Field>}
          <div className="pos-row">
            <button type="submit" className="pos-button primary" disabled={busy}>Record the purchase</button>
            <button type="button" className="pos-link" onClick={() => { setForm(null); setNotice(null); }}>Cancel</button>
          </div>
        </form>
      )}

      <h3>Your adjustments to the tax due</h3>
      <p className="pos-muted">Only for something you can show, such as a credit memorandum or a notice from the state.</p>
      <ul className="pos-lines">
        {adjustments.map((a) => (
          <li key={a.id}>
            <div className="pos-line-head">
              <span>{dayText(a.date)} · {a.reason}
                <small>Supported by {a.evidence_reference} · {a.county_code ? `county ${a.county_code}${a.location_name ? ` (${a.location_name})` : ''}` : 'tied to no county'}</small>
                {a.reversed_by_id && <small>Reversed: {a.reversal_reason}</small>}</span>
              <strong>{a.reversed_by_id ? <s>{signedMoney(a.amount)}</s> : signedMoney(a.amount)}</strong>
            </div>
            {!a.reversed_by_id && undoRow(`adj-${a.id}`, (body) => financeAPI.reverseTaxAdjustment(a.id, body))}
          </li>
        ))}
      </ul>
      <form onSubmit={addAdjustment}>
        <div className="pos-row">
          <Field label="Date it applies to" small><input type="date" required max={today} value={adjust.date} onChange={(e) => setAdjust({ ...adjust, date: e.target.value })} /></Field>
          <Field label="Raises or lowers" small><select required value={adjust.direction} onChange={(e) => setAdjust({ ...adjust, direction: e.target.value })}>
            <option value="">Choose…</option>
            <option value="RAISE">Raises the tax</option>
            <option value="LOWER">Lowers the tax</option>
          </select></Field>
          <Field label="Adjustment ($)" small><input inputMode="decimal" required value={adjust.amount} onChange={(e) => setAdjust({ ...adjust, amount: e.target.value })} /></Field>
          <Field label="What it is based on"><input required minLength={10} maxLength={500} value={adjust.reason} onChange={(e) => setAdjust({ ...adjust, reason: e.target.value })} /></Field>
        </div>
        <div className="pos-row">
          <Field label="Supporting document (memorandum or notice number)"><input required maxLength={100} value={adjust.evidence_reference} onChange={(e) => setAdjust({ ...adjust, evidence_reference: e.target.value })} /></Field>
          <Field label="County it belongs to" wide><select required value={adjust.tax_location_id} onChange={(e) => setAdjust({ ...adjust, tax_location_id: e.target.value })}>
            <option value="">Choose…</option>
            <option value="NONE">Tied to no county</option>
            {(data?.locations || []).map((l) => <option key={l.id} value={l.id}>{l.name} (county {l.county_code})</option>)}
          </select></Field>
          <button type="submit" className="pos-button" disabled={busy}>Record the adjustment</button>
        </div>
      </form>
    </div>
  );
}
