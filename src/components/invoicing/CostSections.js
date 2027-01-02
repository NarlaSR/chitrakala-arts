import React, { useState, useEffect, useRef, useCallback } from 'react';
import { invoicingAPI } from '../../services/api';
import {
  CATEGORY_LABELS, TREATMENT_LABELS, METHOD_LABELS, STATE_LABELS, RECONCILIATION_LABELS, money, moneyMap, perSet, perSetMap, dateTime, trimDecimals,
  toMinor, useAction, saveBlob,
} from './invoicingUtils';
import { Amounts, Field, Notices, Table, WarningList } from './shared';
import { confirmDiscard, useUnsaved } from './unsaved';
import { businessToday } from '../../pages/AdminSalesTaxPage';
import { businessDate } from '../../utils/businessTime';
import { newRequestId, dayText } from '../../pages/pos/posShared';
import { RECOVERY_DATE_RULE } from '../../pages/pos/financeShared';

const EMPTY_EXPENSE = { category: 'FREIGHT', description: '', amount: '', currency: 'INR', treatment: 'UNCONFIRMED', inr_per_usd: '', payment_date: '', paid_by: '', reference: '' };

// The parts of an expense an allocation is calculated from.
const materialChanges = (expense, form) => (expense && expense.allocation && expense.allocation.withdrawn_at == null
  ? [toMinor(expense.amount) !== toMinor(form.amount) && 'amount', expense.currency !== form.currency && 'currency',
    expense.category !== form.category && 'type', expense.treatment !== form.treatment && 'included or separate'].filter(Boolean)
  : []);

// What happened to a withdrawn allocation, exactly as recorded.
const Withdrawal = ({ withdrawal }) => (
  <>
    Allocation version {withdrawal.run_no} ({METHOD_LABELS[withdrawal.method]?.toLowerCase() || withdrawal.method}, {money(withdrawal.allocated_amount, withdrawal.currency)})
    {' '}was withdrawn by {withdrawal.by || 'not recorded'} on {dateTime(withdrawal.at)}. Reason: {withdrawal.reason || 'not recorded'}
  </>
);

const EMPTY_LATE = { incurred_on: '', reason: '' };

// The costs a cancelled shipment's loss counts: one inside the supplier's price is not, while the supplier payment is recorded.
const countedIds = (list) => {
  const supplierPaid = list.some((e) => e.status === 'ACTIVE' && e.category === 'SUPPLIER_PURCHASE');
  return list.filter((e) => e.status === 'ACTIVE' && !(supplierPaid && e.category !== 'SUPPLIER_PURCHASE' && e.treatment === 'INCLUDED_IN_SUPPLIER_PRICE')).map((e) => e.id);
};

const ExpenseForm = ({ shipmentId, expense, expenses, hidden, cancelledOn, onDone, onCancel, onDirty }) => {
  const action = useAction();
  const [initial] = useState(() => (expense ? trimDecimals(expense, 'inr_per_usd') : EMPTY_EXPENSE));
  const [form, setForm] = useState(initial);
  const [correction, setCorrection] = useState('');
  const [recorded, setRecorded] = useState(false);
  const [late, setLate] = useState(EMPTY_LATE);
  const dirty = !recorded && (!!correction || !!late.incurred_on || !!late.reason || Object.keys(EMPTY_EXPENSE).some((k) => String(form[k] ?? '') !== String(initial[k] ?? '')));
  useUnsaved(dirty);
  useEffect(() => { if (onDirty) onDirty(dirty); }, [dirty, onDirty]);
  const set = (k) => (e) => { setRecorded(false); setForm((f) => ({ ...f, [k]: e.target.value })); };
  const supplier = form.category === 'SUPPLIER_PURCHASE';
  const material = materialChanges(expense, form);
  // On a cancelled shipment a new cost, or more money on one, is only what was already owed when it was cancelled.
  const startsCounting = () => {
    const before = new Set(countedIds(expenses || []));
    return countedIds((expenses || []).map((e) => (e.id === expense.id ? { ...e, category: form.category, treatment: form.treatment } : e))).some((id) => !before.has(id));
  };
  const isLate = !!cancelledOn && (!expense || toMinor(form.amount) > toMinor(expense.amount) || form.currency !== expense.currency || startsCounting());
  const lateMissing = isLate && (!late.incurred_on || !late.reason.trim() || !String(form.reference ?? '').trim());
  const save = async (confirmDuplicate) => {
    const body = { ...form, confirm_duplicate: confirmDuplicate, allocation_correction_reason: material.length ? correction : undefined,
      after_cancellation: isLate ? late : undefined };
    const done = await action.run(() => (expense ? invoicingAPI.updateExpense(expense.id, body) : invoicingAPI.addExpense(shipmentId, body)));
    if (!done) return;
    setRecorded(true);
    setForm(EMPTY_EXPENSE);
    setCorrection('');
    setLate(EMPTY_LATE);
    onDone(expense ? 'Expense updated.' : 'Expense recorded.');
  };
  return (
    <form className="sinv-box" hidden={hidden} onSubmit={(e) => { e.preventDefault(); save(false); }} data-testid={hidden ? 'sinv-expense-form-waiting' : 'sinv-expense-form'}>
      <h4 className="sinv-subtitle">{expense ? `Edit expense: ${CATEGORY_LABELS[expense.category]}` : cancelledOn ? 'Record a late expense' : 'Record a payment'}</h4>
      <Notices action={action} />
      {action.error?.code === 'DUPLICATE_EXPENSE' && (
        <button type="button" className="btn-secondary" onClick={() => save(true)}>It was really paid twice: record it</button>
      )}
      <div className="sinv-grid">
        <Field label="Type">
          <select className="asd-select" value={form.category} onChange={set('category')}>
            {Object.entries(CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
        <Field label="Amount"><input className="asd-input" inputMode="decimal" value={form.amount} onChange={set('amount')} /></Field>
        <Field label="Currency paid">
          <select className="asd-select" value={form.currency} onChange={set('currency')}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
        </Field>
        {!supplier && (
          <Field label="Is it already inside the supplier's price?">
            <select className="asd-select" value={form.treatment} onChange={set('treatment')}>
              {Object.entries(TREATMENT_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </Field>
        )}
        <Field label="Exchange rate used (INR for 1 USD)" hint="Optional. Needed only for the USD view.">
          <input className="asd-input" inputMode="decimal" value={form.inr_per_usd ?? ''} onChange={set('inr_per_usd')} />
        </Field>
        <Field label="Payment date (if known)"><input className="asd-input" type="date" value={form.payment_date ?? ''} onChange={set('payment_date')} /></Field>
        <Field label="Paid by"><input className="asd-input" maxLength={255} value={form.paid_by ?? ''} onChange={set('paid_by')} /></Field>
        <Field label={isLate ? 'Expense invoice or payment reference (required)' : 'Expense invoice or payment reference'}><input className="asd-input" maxLength={255} value={form.reference ?? ''} onChange={set('reference')} /></Field>
        <Field label="Description" wide><input className="asd-input" maxLength={500} value={form.description ?? ''} onChange={set('description')} /></Field>
      </div>
      {material.length > 0 && (
        <div className="sinv-box sinv-box--confirm" data-testid="sinv-expense-correction">
          <p className="sinv-note">
            This expense is allocated to the artworks. Changing its {material.join(', ')} withdraws that allocation (it stays in the history);
            you then allocate the corrected expense again.
          </p>
          <Field label="Reason for the correction (required)" wide><input className="asd-input" value={correction} onChange={(e) => setCorrection(e.target.value)} /></Field>
        </div>
      )}
      {isLate && (
        <div className="sinv-box sinv-box--confirm" data-testid="sinv-late-cost">
          <p className="sinv-note">
            This shipment was cancelled on {dayText(cancelledOn)}. Only include charges incurred on or before {dayText(cancelledOn)}. This entry is kept in the history
            with what you write here.
          </p>
          <div className="sinv-grid">
            <Field label="Date the cost was incurred (required)"><input className="asd-input" type="date" max={cancelledOn} value={late.incurred_on} onChange={(e) => { setRecorded(false); setLate((l) => ({ ...l, incurred_on: e.target.value })); }} /></Field>
            <Field label="Why it is recorded after the cancellation (required)" wide><input className="asd-input" maxLength={1000} value={late.reason} onChange={(e) => { setRecorded(false); setLate((l) => ({ ...l, reason: e.target.value })); }} /></Field>
          </div>
        </div>
      )}
      <div className="sinv-actions">
        <button type="submit" className="btn-primary" disabled={action.busy || lateMissing || (material.length > 0 && !correction.trim())}>{action.busy ? 'Saving…' : expense ? 'Save changes' : cancelledOn ? 'Record late expense' : 'Record expense'}</button>
        {onCancel && <button type="button" className="btn-secondary" onClick={onCancel}>Close</button>}
      </div>
    </form>
  );
};

// A recovery against a cost of a cancelled shipment: a refund or a claim paid. The cost itself stays as paid.
const RecoveryForm = ({ expense, onDone, onCancel, onDirty }) => {
  const action = useAction();
  const [empty] = useState(() => ({ amount: '', currency: expense.currency, inr_per_usd: '', received_on: businessToday(), reference: '', note: '' }));
  const [form, setForm] = useState(empty);
  const requestId = useRef(newRequestId());
  const dirty = Object.keys(empty).some((k) => form[k] !== empty[k]);
  useUnsaved(dirty);
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty, onDirty]);
  // A changed entry is a new request; the same one sent again after a lost answer is not recorded twice.
  // A dollar recovery of a dollar cost needs no rate, so none is asked for and none that was typed earlier is sent.
  const usesRate = (currency) => currency !== expense.currency || currency === 'INR';
  const set = (k) => (e) => {
    const { value } = e.target;
    requestId.current = newRequestId();
    setForm((f) => ({ ...f, [k]: value, ...(k === 'currency' && !usesRate(value) ? { inr_per_usd: '' } : {}) }));
  };
  const needsRate = form.currency !== expense.currency;
  const showRate = usesRate(form.currency);
  const save = async (e) => {
    e.preventDefault();
    if (await action.run(() => invoicingAPI.recordRecovery(expense.id, { ...form, client_request_id: requestId.current }))) onDone();
  };
  return (
    <form className="sinv-box" onSubmit={save} data-testid="sinv-recovery-form">
      <h4 className="sinv-subtitle">Record recovery: {CATEGORY_LABELS[expense.category]} {money(expense.amount, expense.currency)}</h4>
      <p className="sinv-note">Record a refund or a claim that has actually been received. This pays nothing and receives nothing by itself.</p>
      <Notices action={action} />
      <div className="sinv-grid">
        <Field label="Amount recovered"><input className="asd-input" inputMode="decimal" value={form.amount} onChange={set('amount')} /></Field>
        <Field label="Currency received">
          <select className="asd-select" value={form.currency} onChange={set('currency')}>
            <option value="INR">INR</option>
            <option value="USD">USD</option>
          </select>
        </Field>
        {showRate && (
          <Field label={needsRate ? 'Exchange rate (INR for 1 USD), required' : 'Exchange rate (INR for 1 USD)'} hint={!needsRate ? 'Without it, the US dollar figures stay incomplete.' : undefined}>
            <input className="asd-input" inputMode="decimal" value={form.inr_per_usd} onChange={set('inr_per_usd')} />
          </Field>
        )}
        <Field label="Date received"><input className="asd-input" type="date" max={businessToday()} value={form.received_on} onChange={set('received_on')} /></Field>
        <Field label="Recovery reference (required)"><input className="asd-input" maxLength={255} value={form.reference} onChange={set('reference')} /></Field>
        <Field label="Note" wide><input className="asd-input" maxLength={500} value={form.note} onChange={set('note')} /></Field>
      </div>
      <div className="sinv-actions">
        <button type="submit" className="btn-primary" disabled={action.busy || !form.amount.trim() || !form.reference.trim() || !form.received_on || (needsRate && !form.inr_per_usd.trim())}>
          {action.busy ? 'Saving…' : /^\d+(\.\d{1,2})?$/.test(form.amount.trim()) && Number(form.amount) > 0 ? `Record ${money(Number(form.amount.trim()).toFixed(2), form.currency)} recovery` : 'Record recovery'}
        </button>
        <button type="button" className="btn-secondary" onClick={onCancel}>Close</button>
      </div>
    </form>
  );
};

// W-19: what of a cancelled shipment's cost has been recovered, and what is still the loss, beside the original cost.
const CancelledCostStatus = ({ expense, inside }) => {
  const minor = (value) => Math.round(Number(value) * 100);
  const recovered = (expense.recoveries || []).reduce((sum, r) => sum + minor(r.in_expense_currency), 0);
  if (inside) return <span className="sinv-badge sinv-badge--incomplete">Inside the supplier payment</span>;
  // A rupee amount with no exchange rate has no dollar figure, so the reports do not count it yet.
  const unrated = expense.currency === 'INR' && !expense.inr_per_usd;
  if (!recovered) return <span className="sinv-badge sinv-badge--incomplete">{unrated ? 'Not counted yet: no exchange rate' : 'Counted as a loss'}</span>;
  const left = minor(expense.amount) - recovered;
  return (
    <>
      <span className={`sinv-badge sinv-badge--${left > 0 ? 'incomplete' : 'complete'}`}>{left > 0 ? 'Partly recovered' : 'Fully recovered'}</span>
      <div className="sinv-muted" data-testid="sinv-unrecovered">
        Amount recovered {money((recovered / 100).toFixed(2), expense.currency)} · Unrecovered amount {money((left / 100).toFixed(2), expense.currency)}
        {expense.currency === 'INR' && <div>{unrated ? 'Not counted in dollar reports until an exchange rate is recorded.' : 'Reports convert each amount at its own exchange rate, so the dollar figures can differ.'}</div>}
      </div>
    </>
  );
};

// 4. Money actually paid, kept in its original currency.
export function ExpensesSection({ shipmentId, view, refresh }) {
  const action = useAction();
  const [editing, setEditing] = useState(null);
  const [voiding, setVoiding] = useState(null);
  const [reason, setReason] = useState('');
  const [recovering, setRecovering] = useState(null);
  const [undoing, setUndoing] = useState(null);
  const [addingLate, setAddingLate] = useState(false);
  const cancelledOn = view.cancellation?.on || null;
  const editDirty = useRef(false);
  const onEditDirty = useCallback((dirty) => { editDirty.current = dirty; }, []);
  const recoveryDirty = useRef(false);
  const onRecoveryDirty = useCallback((dirty) => { recoveryDirty.current = dirty; }, []);
  const keepRecovery = () => recoveryDirty.current && !confirmDiscard('The recovery you are entering is not saved. Discard it?');
  useUnsaved(!!reason);
  const supplierPaid = view.expenses.some((e) => e.status === 'ACTIVE' && e.category === 'SUPPLIER_PURCHASE');
  const insideSupplier = (e) => e.treatment === 'INCLUDED_IN_SUPPLIER_PRICE' && supplierPaid;
  const undo = async () => {
    const reversed = `Recovery of ${money(undoing.amount, undoing.currency)} reversed. The original cost remains recorded.`;
    if (!(await action.run(() => invoicingAPI.reverseRecovery(undoing.id, { reason }), reversed))) return;
    setUndoing(null);
    setReason('');
    refresh();
  };
  const keepEdit = () => editDirty.current && !confirmDiscard('The expense being edited has unsaved changes. Discard them?');
  const closeEdit = () => { editDirty.current = false; setEditing(null); };
  const edit = (e) => { if (editing?.id === e.id || keepEdit()) return; editDirty.current = false; setEditing(e); setVoiding(null); };

  const attach = async (expense, file) => {
    if (!file) return;
    if (await action.run(() => invoicingAPI.addReceipt(expense.id, file), 'Receipt attached.')) refresh();
  };
  const download = (d) => action.run(async () => saveBlob(await invoicingAPI.getDocument(d.id), d.filename));
  const voidIt = async () => {
    if (!(await action.run(() => invoicingAPI.voidExpense(voiding.id, { version: voiding.version, reason }), 'Expense voided.'))) return;
    setVoiding(null);
    setReason('');
    refresh();
  };

  return (
    <>
      <p className="sinv-note">Expenses are kept apart from the invoice. They never change website prices.</p>
      {cancelledOn ? (
        <p className="sinv-note sinv-missing" data-testid="sinv-cancelled-costs">
          This shipment was cancelled on {dayText(cancelledOn)}. {RECOVERY_DATE_RULE} Profit counts these amounts (a rupee amount only once it has an exchange rate), so do not enter them again
          under Profit, then Expenses. If goods paid for here are sent on another shipment, void the payment here with that reason and record it there.
        </p>
      ) : (
        <p className="sinv-note">
          Record here what you paid for this shipment: the supplier, freight, duty and other charges. It counts in profit only through the cost of
          each piece (Profit, then Costs), so do not enter it again under Profit, then Expenses. Delivery to a customer belongs on the sale, not here.
        </p>
      )}
      <Notices action={action} />
      {view.expenses.length === 0 ? <p className="asd-empty">No payments recorded yet.</p> : (
        <Table head={['Type', 'Amount', 'Status', 'Payment date', 'Reference', 'Receipts', 'Actions']}>
          {view.expenses.map((e) => (
            <tr key={e.id} className={e.status === 'VOID' ? 'sinv-void-row' : ''}>
              <td>{CATEGORY_LABELS[e.category]}{e.description ? <div className="sinv-muted">{e.description}</div> : null}</td>
              <td className="sinv-nowrap">{money(e.amount, e.currency)}</td>
              <td>
                {cancelledOn && e.status === 'ACTIVE' ? (
                  <CancelledCostStatus expense={e} inside={insideSupplier(e)} />
                ) : (
                  <>
                    <span className={`sinv-badge sinv-badge--${e.state.toLowerCase()}`}>{STATE_LABELS[e.state]}</span>
                    {e.state_reasons.length > 0 && <div className="sinv-muted">Because {e.state_reasons.join('; ')}.</div>}
                    {e.state === 'PARTIAL' && <div className="sinv-muted">{money(e.unallocated, e.currency)} not allocated.</div>}
                  </>
                )}
                {e.recorded_late && (
                  <div className="sinv-muted" data-testid="sinv-recorded-late">
                    Recorded after the cancellation by {e.recorded_late.by}: incurred {dayText(e.recorded_late.incurred_on)}. {e.recorded_late.reason}
                  </div>
                )}
                {(e.recoveries || []).map((r) => (
                  <div key={r.id} className="sinv-muted" data-testid="sinv-recovery">
                    Recovered {money(r.amount, r.currency)} on {dayText(r.received_on)} · {r.reference}{r.note ? ` · ${r.note}` : ''}{' '}
                    <button type="button" className="sinv-link sinv-link--danger" aria-label={`Reverse recovery of ${money(r.amount, r.currency)}`}
                      onClick={() => { setUndoing(r); setVoiding(null); setReason(''); }}>Reverse recovery</button>
                  </div>
                ))}
                {e.status === 'VOID' && <div className="sinv-muted">{e.void_reason}</div>}
                {!e.allocation && e.last_withdrawal && <div className="sinv-muted" data-testid="sinv-withdrawal"><Withdrawal withdrawal={e.last_withdrawal} /></div>}
              </td>
              <td>{businessDate(e.payment_date) || 'Not recorded'}{e.paid_by ? <div className="sinv-muted">Paid by {e.paid_by}</div> : null}</td>
              <td>{e.reference || '—'}</td>
              <td>
                {e.documents.map((d) => <button key={d.id} type="button" className="sinv-link" onClick={() => download(d)}>{d.filename}</button>)}
                {e.status === 'ACTIVE' && (
                  <label className="sinv-link">
                    Attach file
                    <input type="file" className="sinv-hidden-file" accept="application/pdf,image/png,image/jpeg" onChange={(ev) => attach(e, ev.target.files[0])} />
                  </label>
                )}
              </td>
              <td>
                {e.status === 'ACTIVE' && (
                  <div className="sinv-actions">
                    <button type="button" className="sinv-link" onClick={() => edit(e)}>Edit</button>
                    <button type="button" className="sinv-link sinv-link--danger" onClick={() => { if (keepEdit()) return; closeEdit(); setUndoing(null); setVoiding(e); }}>Void</button>
                    {cancelledOn && !insideSupplier(e) && (
                      <button type="button" className="sinv-link" onClick={() => { if (keepRecovery()) return; recoveryDirty.current = false; setRecovering(e); }}>Record recovery</button>
                    )}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {voiding && (
        <div className="sinv-box sinv-box--danger">
          <h4 className="sinv-subtitle">Void {CATEGORY_LABELS[voiding.category]} {money(voiding.amount, voiding.currency)}</h4>
          <p className="sinv-note">The record stays in the history and is no longer counted.</p>
          <Field label="Reason (required)" wide><input className="asd-input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <div className="sinv-actions">
            <button type="button" className="btn-primary" disabled={action.busy || !reason.trim()} onClick={voidIt}>Void expense</button>
            <button type="button" className="btn-secondary" onClick={() => { setVoiding(null); setReason(''); }}>Cancel</button>
          </div>
        </div>
      )}
      {undoing && (
        <div className="sinv-box sinv-box--danger">
          <h4 className="sinv-subtitle">Reverse recovery: {money(undoing.amount, undoing.currency)} received on {businessDate(undoing.received_on)}</h4>
          <p className="sinv-note">Only for an entry made by mistake. It stays in the history.</p>
          <Field label="Reason (required)" wide><input className="asd-input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <div className="sinv-actions">
            <button type="button" className="btn-primary" disabled={action.busy || !reason.trim()} onClick={undo}>Reverse recovery</button>
            <button type="button" className="btn-secondary" onClick={() => { setUndoing(null); setReason(''); }}>Keep recovery</button>
          </div>
        </div>
      )}
      {recovering && (
        <RecoveryForm key={recovering.id} expense={recovering} onDirty={onRecoveryDirty}
          onDone={() => { recoveryDirty.current = false; setRecovering(null); refresh(); }}
          onCancel={() => { if (keepRecovery()) return; recoveryDirty.current = false; setRecovering(null); }} />
      )}
      {editing && (
        <ExpenseForm key={editing.id} shipmentId={shipmentId} expense={editing} expenses={view.expenses} cancelledOn={cancelledOn} onDirty={onEditDirty}
          onDone={() => { closeEdit(); refresh(); }} onCancel={() => { if (!keepEdit()) closeEdit(); }} />
      )}
      {/* kept mounted while another expense is edited, so a half-typed payment is not lost */}
      {cancelledOn && !addingLate && (
        <p><button type="button" className="btn-secondary" onClick={() => setAddingLate(true)}>Record a late expense</button></p>
      )}
      {(!cancelledOn || addingLate) && <ExpenseForm shipmentId={shipmentId} cancelledOn={cancelledOn} hidden={!!editing} onDone={() => refresh()} />}
    </>
  );
}

// 5. Share one expense over the artworks. Preview first; saving keeps the earlier allocation as history.
export function AllocationSection({ view, refresh }) {
  const action = useAction();
  const eligible = view.expenses.filter((e) => e.status === 'ACTIVE' && e.category !== 'SUPPLIER_PURCHASE' && e.treatment === 'SEPARATE');
  const [expenseId, setExpenseId] = useState('');
  const [method, setMethod] = useState('PIECES');
  const [excluded, setExcluded] = useState({});
  const [amounts, setAmounts] = useState({});
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  const [history, setHistory] = useState(null);
  const expense = eligible.find((e) => String(e.id) === String(expenseId)) || null;

  // Anything that changes the inputs makes the preview obsolete.
  useEffect(() => { setPreview(null); }, [expenseId, method, excluded, amounts, view]);
  useEffect(() => { setHistory(null); }, [view]);
  const typed = Object.values(amounts).some((v) => String(v).trim() !== '') || !!reason;
  useUnsaved(typed);
  const keepTyped = () => typed && !confirmDiscard('The allocation has unsaved amounts. Discard them?');

  const choose = (id) => {
    if (keepTyped()) return;
    setExpenseId(id);
    const e = eligible.find((x) => String(x.id) === String(id));
    setMethod(e?.allocation?.method || 'PIECES');
    setExcluded({});
    setAmounts({});
    setReason('');
    setHistory(null);
    action.clear();
  };
  const request = () => {
    const included = view.lines.filter((l) => !excluded[l.shipment_item_id]).map((l) => l.shipment_item_id);
    const entered = Object.fromEntries(Object.entries(amounts).filter(([id, v]) => String(v).trim() !== '' && !excluded[id]));
    return { method, item_ids: included.length === view.lines.length ? undefined : included, [method === 'MANUAL' ? 'manual' : 'overrides']: entered };
  };
  const runPreview = async () => {
    const result = await action.run(() => invoicingAPI.previewAllocation(expense.id, request()));
    if (result) setPreview(result);
  };
  const save = async () => {
    const done = await action.run(() => invoicingAPI.saveAllocation(expense.id, {
      ...request(),
      expense_version: expense.version,
      expected_run_no: expense.allocation?.run_no ?? null,
      expected: Object.fromEntries(preview.lines.map((l) => [l.shipment_item_id, l.amount])),
      reason: reason || undefined,
    }), 'Allocation saved.');
    if (!done) return;
    setReason('');
    setAmounts({});
    setHistory(null);
    refresh();
  };
  const showHistory = async () => {
    const result = await action.run(() => invoicingAPI.getAllocationHistory(expense.id));
    if (result) setHistory(result);
  };

  if (!eligible.length) {
    return <p className="asd-empty">There is nothing to allocate. Only expenses recorded as “Paid separately” are shared over the artworks.</p>;
  }
  return (
    <>
      <Notices action={action} />
      <div className="sinv-grid">
        <Field label="Expense to allocate" wide>
          <select className="asd-select" value={expenseId} onChange={(e) => choose(e.target.value)}>
            <option value="">Choose an expense…</option>
            {eligible.map((e) => <option key={e.id} value={e.id}>{CATEGORY_LABELS[e.category]} — {money(e.amount, e.currency)} — {STATE_LABELS[e.state]}</option>)}
          </select>
        </Field>
        <Field label="Method">
          <select className="asd-select" value={method} onChange={(e) => { if (keepTyped()) return; setMethod(e.target.value); setAmounts({}); setReason(''); }} disabled={!expense}>
            {Object.entries(METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </Field>
      </div>
      {expense && (
        <>
          {expense.allocation && (
            <p className="sinv-note">
              Current allocation: {METHOD_LABELS[expense.allocation.method].toLowerCase()}, {money(expense.allocation.allocated_amount, expense.currency)} of {money(expense.amount, expense.currency)}, saved {dateTime(expense.allocation.created_at)}.
            </p>
          )}
          {!expense.allocation && expense.last_withdrawal && <p className="sinv-note sinv-missing" data-testid="sinv-withdrawal"><Withdrawal withdrawal={expense.last_withdrawal} /></p>}
          {(expense.allocation_versions > 0 || expense.allocation) && (
            <p className="sinv-note"><button type="button" className="sinv-link" onClick={showHistory}>Show earlier allocations</button></p>
          )}
          <Table head={['Apply to', 'Artwork', 'Sets', 'Pieces per set', method === 'MANUAL' ? 'Amount' : 'Fixed amount (optional)']}>
            {view.lines.map((l) => (
              <tr key={l.shipment_item_id}>
                <td className="asd-td-center">
                  <input type="checkbox" aria-label={`Apply to ${l.title}`} checked={!excluded[l.shipment_item_id]} onChange={(e) => setExcluded((x) => ({ ...x, [l.shipment_item_id]: !e.target.checked }))} />
                </td>
                <td>{l.title}{l.size_label ? ` (${l.size_label})` : ''}</td>
                <td className="asd-td-center">{l.quantity}</td>
                <td className="asd-td-center">{l.components_per_set || '—'}</td>
                <td>
                  <input className="asd-input sinv-amount" inputMode="decimal" aria-label={`Amount for ${l.title}`} disabled={!!excluded[l.shipment_item_id]}
                    value={amounts[l.shipment_item_id] ?? ''} onChange={(e) => setAmounts((x) => ({ ...x, [l.shipment_item_id]: e.target.value }))} />
                </td>
              </tr>
            ))}
          </Table>
          <button type="button" className="btn-secondary" onClick={runPreview} disabled={action.busy}>Preview allocation</button>
        </>
      )}
      {preview && !preview.ok && <WarningList title="This method cannot be used yet" items={preview.errors} tone="block" />}
      {preview && preview.ok && (
        <div className="sinv-box" data-testid="sinv-allocation-preview">
          <h4 className="sinv-subtitle">Preview — nothing is saved yet</h4>
          <Table head={['Artwork', method === 'WEIGHT' ? 'Basis (grams)' : method === 'VALUE' ? 'Basis (value)' : 'Basis', 'Line amount', 'Per artwork / set']}>
            {preview.lines.map((l) => (
              <tr key={l.shipment_item_id}>
                <td>{l.title}{l.size_label ? ` (${l.size_label})` : ''}</td>
                <td>{l.is_override ? 'Fixed by hand' : l.basis ?? '—'}</td>
                <td className="sinv-nowrap">{money(l.amount, preview.currency)}</td>
                <td>{perSet(l.per_set, preview.currency)}</td>
              </tr>
            ))}
          </Table>
          <p className="sinv-total">
            Allocated <strong>{money(preview.allocated_amount, preview.currency)}</strong> of <strong>{money(preview.expense_amount, preview.currency)}</strong>
            {preview.unallocated_amount !== '0.00' && <span className="sinv-missing"> — {money(preview.unallocated_amount, preview.currency)} stays unallocated</span>}
          </p>
          {expense.allocation && <Field label="Reason for changing the allocation (required)" wide><input className="asd-input" value={reason} onChange={(e) => setReason(e.target.value)} /></Field>}
          <button type="button" className="btn-primary" onClick={save} disabled={action.busy || (!!expense.allocation && !reason.trim())}>Save this allocation</button>
        </div>
      )}
      {history && (
        <Table head={['Version', 'Method and shares', 'Allocated', 'Reason for this version', 'Saved', 'Withdrawn or replaced']}>
          {history.map((r) => (
            <tr key={r.id} data-testid="sinv-allocation-version">
              <td>{r.run_no}{r.is_current ? ' (current)' : ''}</td>
              <td>
                {METHOD_LABELS[r.method]}
                {(r.lines || []).map((l) => (
                  <span key={l.shipment_item_id} className="sinv-muted">{l.title}{l.size_label ? ` (${l.size_label})` : ''}: {money(l.amount, r.currency)}</span>
                ))}
              </td>
              <td className="sinv-nowrap">{money(r.allocated_amount, r.currency)} of {money(r.expense_amount, r.currency)}</td>
              <td>{r.reason || '—'}</td>
              <td>{dateTime(r.created_at)} · {r.created_by}</td>
              <td>
                {r.withdrawn_at
                  ? <>Withdrawn {dateTime(r.withdrawn_at)} · {r.withdrawn_by || 'not recorded'}<span className="sinv-muted">Reason: {r.withdrawn_reason || 'not recorded'}</span></>
                  : r.is_current ? '—' : history.some((x) => x.run_no === r.run_no + 1) ? `Replaced by version ${r.run_no + 1}` : 'Not current'}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

// 6. What each saleable artwork / set cost to land. Internal valuation only.
export function LandedCostSection({ view }) {
  const { summary } = view;
  return (
    <>
      <p className="sinv-actions" data-testid="sinv-statuses">
        {Object.entries(RECONCILIATION_LABELS).map(([k, labels]) => (
          <span key={k} className={`sinv-badge sinv-badge--${summary.statuses[k].toLowerCase()}`}>{labels[summary.statuses[k]]}</span>
        ))}
      </p>
      <p className="sinv-total">
        Landed total: <strong>{moneyMap(summary.totals.landed)}</strong>
        {summary.totals.landed_usd !== null && <> · in USD: <strong>{money(summary.totals.landed_usd, 'USD')}</strong></>}
      </p>
      <p className="sinv-note">For internal valuation only. Website prices are not changed.</p>
      <WarningList title="Check these before relying on the figures" items={summary.warnings} />
      {summary.lines.length > 0 && (
        <Table head={['Artwork', 'Sets', 'Purchase per set', 'Freight per set', 'Other per set', 'Landed per set', 'Line total', 'Per set in USD']}>
          {summary.lines.map((l) => (
            <tr key={l.shipment_item_id}>
              <td>{l.title}{l.size_label ? ` (${l.size_label})` : ''}</td>
              <td className="asd-td-center">{l.quantity}</td>
              <td className="sinv-nowrap">{l.purchase_unit_cost === null ? <span className="sinv-missing">Missing</span> : money(l.purchase_unit_cost, l.purchase_currency)}</td>
              {l.per_set_withheld ? (
                <td colSpan={3} className="sinv-missing">No cost per set: {l.per_set_withheld}. The line total is the money spent.</td>
              ) : (
                <>
                  <td><Amounts text={perSetMap(l.per_set.freight)} /></td>
                  <td><Amounts text={perSetMap(l.per_set.other)} /></td>
                  <td><strong><Amounts text={l.complete ? perSetMap(l.per_set.total) : 'Incomplete'} /></strong></td>
                </>
              )}
              <td><Amounts text={moneyMap(l.line_total)} /></td>
              <td><Amounts text={l.per_set_withheld ? '—' : perSet(l.per_set_usd, 'USD')} /></td>
            </tr>
          ))}
          <tr className="sinv-total-row">
            <td colSpan={2}>Shipment total</td>
            <td><Amounts text={moneyMap(summary.totals.purchase)} /></td>
            <td><Amounts text={moneyMap(summary.totals.freight)} /></td>
            <td><Amounts text={moneyMap(summary.totals.other)} /></td>
            <td />
            <td><strong><Amounts text={moneyMap(summary.totals.landed)} /></strong></td>
            <td />
          </tr>
        </Table>
      )}
    </>
  );
}
