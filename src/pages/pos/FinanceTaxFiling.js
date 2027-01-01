// ARCH-POS-01 (POS-12): the returns recorded for a period, what changed since, and the money paid to the state. A filing
// is never edited; an amended return is recorded as a new revision.
import React, { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { POS, Notice, failure, money, useAction, requestIdFor, dayText } from './posShared';
import { signedMoney, Field, counted, taxAmount, withoutUseTax } from './financeShared';
import { TaxBadge, periodName, saveFile } from './taxShared';

const changeName = { ADDED: 'New', CHANGED: 'Changed', REMOVED: 'No longer counted', RESOLVED: 'Resolved or removed' };
const entryName = { SALE: 'sale', CORRECTION: 'reversed sale', REFUND: 'refund', TAX_HELD: 'tax collected on a reversed sale', REVERSED_SALE_REFUND: 'refund of a reversed sale', KEPT_DEPOSIT: 'tax on a retained deposit', ADJUSTMENT: 'adjustment', USE_TAX: 'use tax',
  UNDECIDED_PURCHASE: 'purchase waiting for your use tax decision', DEPOSIT_TO_REVIEW: 'retained deposit waiting for tax review' };
const words = (value) => value.toLowerCase();

const blankReturn = (today) => ({ filed_on: today, reported_amount: '', confirmation_reference: '', vendor_compensation: '', penalty_interest: '', amendment_reason: '', basis_change_reference: '', frequency_reference: '', note: '', confirm: false });

export default function FinanceTaxFiling({ report, reload }) {
  const today = businessToday();
  const [busy, run] = useAction();
  const [form, setForm] = useState(blankReturn(today));
  const [filing, setFiling] = useState(false);
  const blankPayment = { paid_on: today, amount: '', reference: '', total_paid: '', note: '' };
  const [pay, setPay] = useState(blankPayment);
  const [undo, setUndo] = useState({ id: null, reason: '' });
  const [notice, setNotice] = useState(null);
  const ids = useRef(null);

  const { from, to } = report.period;
  const standing = report.filings.filter((f) => !f.withdrawn_at);
  const latest = standing[standing.length - 1];
  const ended = to < report.today;
  // An amendment keeps its period's basis; a new period follows the one filed before it unless the state allowed a change.
  const otherBasis = latest && latest.basis !== report.basis;
  const basisChange = !latest && report.expected_basis && report.expected_basis !== report.basis;
  const set = (key) => (e) => setForm({ ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

  const act = (work, done) => run(async () => {
    setNotice(null);
    try {
      const made = await work();
      ids.current = null;
      setNotice({ kind: 'success', text: made.created === false ? 'This was already recorded; nothing was added twice.' : done });
      await reload();
      return true;
    } catch (e) {
      const f = failure(e);
      setNotice({ kind: f.code === 'NO_ANSWER' ? 'warning' : 'error', text: f.message });
      if (f.code === 'NO_ANSWER' || f.code === 'WORKSHEET_CHANGED') await reload();
      return false;
    }
  });

  const record = (e) => {
    e.preventDefault();
    const sent = {
      period_start: from, period_end: to, basis: report.basis, filed_on: form.filed_on, reported_amount: form.reported_amount,
      confirmation_reference: form.confirmation_reference, vendor_compensation: form.vendor_compensation, penalty_interest: form.penalty_interest,
      amendment_reason: latest ? form.amendment_reason : '', basis_change_reference: basisChange ? form.basis_change_reference : '', frequency_reference: report.period.months > 1 ? form.frequency_reference : '', note: form.note,
      expected_revision: latest ? latest.revision : 0, expected_hash: report.figures_hash,
    };
    act(() => financeAPI.recordFiling({ ...sent, client_request_id: requestIdFor(ids, sent) }), 'The filing is recorded with today’s worksheet.')
      .then((ok) => { if (ok) { setForm(blankReturn(today)); setFiling(false); } });
  };
  const addPayment = (e) => {
    e.preventDefault();
    const sent = { period_start: from, period_end: to, ...pay };
    act(() => financeAPI.recordTaxPayment({ ...sent, client_request_id: requestIdFor(ids, sent) }), 'The payment is recorded.')
      .then((ok) => { if (ok) setPay(blankPayment); });
  };
  const confirmLine = (payment, line) => {
    const sent = { payment_id: payment.id, line_id: line.line_id };
    act(() => financeAPI.confirmTaxBankLine({ ...sent, client_request_id: requestIdFor(ids, sent) }), `Bank transaction matched to the ${money(payment.total_paid)} tax payment.`);
  };
  const unconfirm = (confirmation) => {
    const sent = { reason: undo.reason };
    act(() => financeAPI.removeTaxBankConfirmation(confirmation.id, { ...sent, client_request_id: requestIdFor(ids, { confirmation: confirmation.id, ...sent }) }), 'Bank match undone. The tax payment record is unchanged.')
      .then((ok) => { if (ok) setUndo({ id: null, reason: '' }); });
  };
  const withdraw = (id) => {
    const sent = { reason: undo.reason, confirm: true };
    act(() => financeAPI.withdrawFiling(id, { ...sent, client_request_id: requestIdFor(ids, { id, ...sent }) }), 'The record is withdrawn. It stays on file and no longer counts.')
      .then((ok) => { if (ok) setUndo({ id: null, reason: '' }); });
  };
  const reverse = (id) => {
    const sent = { reason: undo.reason };
    act(() => financeAPI.reverseTaxPayment(id, { ...sent, client_request_id: requestIdFor(ids, { id, ...sent }) }), 'Tax payment record reversed. No money has moved.')
      .then((ok) => { if (ok) setUndo({ id: null, reason: '' }); });
  };

  return (
    <div className="pos-card" data-testid="tax-filing">
      <h2>Your return for {periodName(from, to)}</h2>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {report.standing && (
        <p><TaxBadge status={report.standing.status} /> Return showed {money(report.standing.reported_amount)} · paid {money(report.standing.paid)} · outstanding {signedMoney(report.standing.outstanding)}</p>
      )}
      {report.changes.length > 0 && (
        <Notice kind={report.standing.changed_since_filing ? 'warning' : 'info'}>
          {report.standing.changed_since_filing ? (
            <><strong>{counted(report.standing.changed_since_filing, 'change')} since the return was recorded.</strong> The recorded filing is unchanged. The estimate is now {taxAmount(report.standing.estimate_now, report.standing.undecided_now)}{report.standing.undecided_now ? `. ${withoutUseTax(report.standing.undecided_now)}` : ` (${signedMoney(report.standing.estimate_change)})`}. Check whether an amended return is needed.</>
          ) : <>Settled since the return was recorded, with no change to its figures:</>}
          <ul>
            {report.changes.map((c) => (
              <li key={c.key}>{changeName[c.change]}: {entryName[c.type]}{c.sale_id ? <> on <Link to={`${POS}/sales/${c.sale_id}`}>sale #{c.sale_id}</Link></> : ''} dated {dayText(c.on)}
                {c.changed_on ? `, recorded ${dayText(c.changed_on)}` : ''} · tax {c.before ? signedMoney(c.before.tax) : '—'} → {c.after ? signedMoney(c.after.tax) : '—'}</li>
            ))}
          </ul>
        </Notice>
      )}
      {report.filings.length > 0 && (
        <ul className="pos-lines">
          {report.filings.map((f) => (
            <li key={f.id}>
              <div className="pos-line-head">
                <span>{f.revision > 1 ? `Amended return (revision ${f.revision})` : 'Return'} filed {dayText(f.filed_on)}
                  <small>Confirmation {f.confirmation_reference} · {f.basis.toLowerCase()} basis · worksheet then {taxAmount(f.estimate_when_filed, f.undecided_when_filed)}{f.status_when_filed === 'PROVISIONAL' ? ' (provisional)' : ''} · recorded by {f.created_by}</small>
                  {(Number(f.vendor_compensation) > 0 || Number(f.penalty_interest) > 0) && <small>Vendor’s compensation {money(f.vendor_compensation)} · penalty and interest {money(f.penalty_interest)}</small>}
                  {f.amendment_reason && <small>Why amended: {f.amendment_reason}</small>}
                  {f.note && <small>{f.note}</small>}</span>
                <strong>{f.withdrawn_at ? <s>{money(f.reported_amount)}</s> : money(f.reported_amount)}</strong>
              </div>
              {f.withdrawn_at && <p className="pos-muted">Record withdrawn as a mistake: {f.withdrawal_reason}</p>}
              <button type="button" className="pos-link" onClick={() => saveFile(() => financeAPI.filingFile(f.id, 'liabilities'), (text) => setNotice({ kind: 'error', text }))}>Download figures as filed (revision {f.revision})</button>{' '}
              <button type="button" className="pos-link" onClick={() => saveFile(() => financeAPI.filingFile(f.id, 'sales'), (text) => setNotice({ kind: 'error', text }))}>Download entries as filed (revision {f.revision})</button>
              {latest && f.id === latest.id && (undo.id === `filing-${f.id}` ? (
                <div className="pos-row">
                  <Field label="Reason for withdrawing this record"><input maxLength={500} value={undo.reason} onChange={(e) => setUndo({ ...undo, reason: e.target.value })} /></Field>
                  <button type="button" className="pos-button primary" disabled={busy || undo.reason.trim().length < 10} onClick={() => withdraw(f.id)}>Withdraw the record</button>
                  <button type="button" className="pos-link" onClick={() => setUndo({ id: null, reason: '' })}>Cancel</button>
                  <p className="pos-muted">This only corrects your own record here. It does not amend or cancel anything at the Department of Revenue.</p>
                </div>
              ) : <> <button type="button" className="pos-link danger" onClick={() => setUndo({ id: `filing-${f.id}`, reason: '' })}>This record is a mistake (revision {f.revision})</button></>)}
            </li>
          ))}
        </ul>
      )}

      {report.overlaps.length > 0 ? (
        <p className="pos-muted">Part of this period is in the filing for {report.overlaps.map((o) => periodName(o.period_start, o.period_end)).join(', ')}. Open that period to amend it.</p>
      ) : !ended ? (
        <p className="pos-muted">This period has not ended, so no return for it can be recorded yet.</p>
      ) : otherBasis ? (
        <p className="pos-muted">This period was filed on the {words(latest.basis)} basis. Show it on that basis to record an amendment.</p>
      ) : !filing ? (
        <button type="button" className="pos-button" onClick={() => setFiling(true)}>{latest ? 'Record an amended return' : 'Record the return you filed'}</button>
      ) : (
        <form onSubmit={record}>
          <h3>{latest ? 'Record an amended return' : 'Record the return you filed'}</h3>
          <p className="pos-muted">File with the Department of Revenue first. This only keeps what you filed, with today’s worksheet beside it.</p>
          <div className="pos-row">
            <Field label="Date filed" small><input type="date" required max={today} value={form.filed_on} onChange={set('filed_on')} /></Field>
            <Field label="Amount due on the return ($)" small><input inputMode="decimal" required value={form.reported_amount} onChange={set('reported_amount')} /></Field>
            <Field label="Filing confirmation number"><input required maxLength={100} value={form.confirmation_reference} onChange={set('confirmation_reference')} /></Field>
          </div>
          <div className="pos-row">
            <Field label="Vendor’s compensation on the return ($)" small><input inputMode="decimal" value={form.vendor_compensation} onChange={set('vendor_compensation')} /></Field>
            <Field label="Penalty and interest ($)" small><input inputMode="decimal" value={form.penalty_interest} onChange={set('penalty_interest')} /></Field>
          </div>
          {latest && <Field label="Why the return was amended"><input required minLength={5} maxLength={500} value={form.amendment_reason} onChange={set('amendment_reason')} /></Field>}
          {basisChange && <Field label="Department of Revenue permission to change basis (its reference)"><input required maxLength={100} value={form.basis_change_reference} onChange={set('basis_change_reference')} /></Field>}
          {report.period.months > 1 && <Field label="Department of Revenue approval to file less often than monthly (its reference)"><input required maxLength={100} value={form.frequency_reference} onChange={set('frequency_reference')} /></Field>}
          <Field label="Note (optional)"><input maxLength={500} value={form.note} onChange={set('note')} /></Field>
          {report.status === 'PROVISIONAL' && <Notice kind="warning">The worksheet is provisional. The filing is kept with that mark.</Notice>}
          <label className="pos-check"><input type="checkbox" checked={form.confirm} onChange={set('confirm')} /> I confirm this return has been filed</label>
          <div className="pos-row">
            <button type="submit" className="pos-button primary" disabled={busy || !form.confirm}>Record the filing</button>
            <button type="button" className="pos-link" onClick={() => setFiling(false)}>Cancel</button>
          </div>
        </form>
      )}

      {report.unconfirmed_bank_lines.length > 0 && (
        <Notice kind="warning">
          <strong>Bank transactions classified as tax payments and not matched:</strong>
          <ul>{report.unconfirmed_bank_lines.map((l) => <li key={l.line_id}>{dayText(l.date)} · {money(l.amount)} · {l.suggested ? 'possible tax payment match' : 'no matching tax payment found'}</li>)}</ul>
          Confirm each match under the period the payment was for. Record a missing payment, or undo the classification. Nothing is added to expenses or to what you owe.
        </Notice>
      )}

      {(standing.length > 0 || report.payments.length > 0) && (
        <>
          <h3>Tax paid for this period</h3>
          {!report.payments.length && <p className="pos-muted">No payment recorded.</p>}
          <ul className="pos-lines">
            {report.payments.map((p) => (
              <li key={p.id}>
                <div className="pos-line-head">
                  <span>{dayText(p.paid_on)} · confirmation {p.reference}{p.note && <small>{p.note}</small>}
                    {!p.reversed_at && Number(p.total_paid) !== Number(p.amount) && <small>This period’s part of a payment of {money(p.total_paid)}</small>}
                    {!p.reversed_at && Number(p.unallocated) !== 0 && <small>{money(p.unallocated)} of that payment is recorded against no period</small>}
                    {!p.reversed_at && <small>{p.confirmation ? `Matched to the bank transaction of ${dayText(p.confirmation.date)}: ${p.confirmation.description}`
                      : p.suggestions.length ? 'Possible tax payment match, by amount and date:' : 'No matching bank transaction found. Classify the bank transaction as a tax payment first.'}</small>}
                    {p.reversed_at && <small>Reversed: {p.reversal_reason}</small>}</span>
                  <strong>{p.reversed_at ? <s>{money(p.amount)}</s> : money(p.amount)}</strong>
                </div>
                {!p.reversed_at && !p.confirmation && p.suggestions.slice(0, 3).map((s) => (
                  <div className="pos-row" key={s.line_id}>
                    <span>{dayText(s.date)} · {money(p.total_paid)} · {s.description}</span>
                    <button type="button" className="pos-button" disabled={busy} onClick={() => confirmLine(p, s)}>Confirm payment match</button>
                  </div>
                ))}
                {!p.reversed_at && p.confirmation && (undo.id === `confirmation-${p.id}` ? (
                  <div className="pos-row">
                    <Field label="Reason for undoing the bank match"><input maxLength={500} value={undo.reason} onChange={(e) => setUndo({ ...undo, reason: e.target.value })} /></Field>
                    <button type="button" className="pos-button primary" disabled={busy || undo.reason.trim().length < 5} onClick={() => unconfirm(p.confirmation)}>Undo bank match</button>
                    <p className="pos-muted">Only the link to the bank transaction is removed. The tax payment record stays.</p>
                    <button type="button" className="pos-link" onClick={() => setUndo({ id: null, reason: '' })}>Cancel</button>
                  </div>
                ) : <><button type="button" className="pos-link" onClick={() => setUndo({ id: `confirmation-${p.id}`, reason: '' })}>Undo bank match</button>{' '}</>)}
                {!p.reversed_at && (undo.id === p.id ? (
                  <div className="pos-row">
                    <Field label="Reason for reversing the payment record"><input maxLength={500} value={undo.reason} onChange={(e) => setUndo({ ...undo, reason: e.target.value })} /></Field>
                    <button type="button" className="pos-button primary" disabled={busy || undo.reason.trim().length < 5} onClick={() => reverse(p.id)}>Reverse payment record</button>
                    <p className="pos-muted">The record stays in the history and no longer counts as paid. No money moves.</p>
                    <button type="button" className="pos-link" onClick={() => setUndo({ id: null, reason: '' })}>Cancel</button>
                  </div>
                ) : <button type="button" className="pos-link danger" onClick={() => setUndo({ id: p.id, reason: '' })}>Reverse payment record</button>)}
              </li>
            ))}
          </ul>
          {standing.length > 0 && <form onSubmit={addPayment}>
            <div className="pos-row">
              <Field label="Date paid" small><input type="date" required max={today} value={pay.paid_on} onChange={(e) => setPay({ ...pay, paid_on: e.target.value })} /></Field>
              <Field label="Paid for this period ($)" small><input inputMode="decimal" required value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} /></Field>
              <Field label="Payment confirmation number"><input required maxLength={100} value={pay.reference} onChange={(e) => setPay({ ...pay, reference: e.target.value })} /></Field>
              <button type="submit" className="pos-button" disabled={busy}>Record the payment</button>
            </div>
            <div className="pos-row">
              <Field label="Whole payment, if larger ($)" small><input inputMode="decimal" value={pay.total_paid} onChange={(e) => setPay({ ...pay, total_paid: e.target.value })} /></Field>
              <Field label="Note (optional)"><input maxLength={500} value={pay.note} onChange={(e) => setPay({ ...pay, note: e.target.value })} /></Field>
            </div>
            <p className="pos-muted">This records a payment already made; no money is sent. It is not an expense. Give the whole payment when the same one also paid other periods.</p>
          </form>}
        </>
      )}
    </div>
  );
}
