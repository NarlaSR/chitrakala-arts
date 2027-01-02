// ARCH-POS-01 (POS-6): one sale: what was sold, the money, and what can be done next. Every figure comes from the
// server, and after any action (or a lost connection) the sale is shown as the server has it.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import Comparison from './Comparison';
import { SaleReceipts } from './PosReceipt';
import { ReturnsPanel, DepositPanel } from './PosReturns';
import {
  POS, PosShell, Notice, money, toCents, centsToText, failure, requestIdFor, useAction, useRequireSeller,
  methodName, methodLabel, chaseChannelName, statusName, uncertain, Outcome, countryName, dayText } from './posShared';
import { pendingStore, beginAttempt, askAfter, attemptMessage, attemptName, replacedBy, referenceMark, ONE_SAVED } from './pendingMoney';
import { businessDateTime, saleDates } from '../../utils/businessTime';

const METHODS = ['CASH', 'ZELLE', 'CHASE'];
const when = businessDateTime;
const paymentState = {
  UNPAID: 'Not paid', PARTIALLY_PAID: 'Partial payment', AWAITING_VERIFICATION: 'Waiting to be verified', PAID: 'Paid in full',
};
const flagName = {
  MISSING_LOCATION: 'No tax location recorded', MISSING_COUNTY: 'No county recorded',
  RATE_CHANGED_ACCEPTED: 'Completed at the held rate after the rate changed', RATE_CHANGE_APPLIED: 'Current rate applied after the rate changed',
};
const CHANNEL_KEY = 'posChaseChannel'; // the card type used last on this device
const lastChannel = () => { try { const v = window.localStorage.getItem(CHANNEL_KEY); return chaseChannelName[v] ? v : ''; } catch { return ''; } };
// A payment sent and not yet known to be recorded, kept on the device so that a reload or a closed tab cannot forget it.
// Its request id is used for whatever is entered next on the sale, so the first request and the retry cannot both be saved.
// Which of them was saved is the server's to say. The bank reference itself is not kept, only a short mark of it.
const unsureKey = (id) => `posUnconfirmed:${id}`;
const unkept = new Map(); // only for what this browser would not store
const unsureStore = {
  read: (id) => {
    try { const value = JSON.parse(window.localStorage.getItem(unsureKey(id))); if (value) return value; } catch { /* storage unavailable */ }
    return unkept.get(String(id)) || null;
  },
  write: (id, value) => { try { window.localStorage.setItem(unsureKey(id), JSON.stringify(value)); unkept.delete(String(id)); } catch { unkept.set(String(id), value); } },
  clear: (id, requestId) => {
    if (unsureStore.read(id)?.requestId !== requestId) return;
    unkept.delete(String(id));
    try { window.localStorage.removeItem(unsureKey(id)); } catch { /* storage unavailable */ }
  },
};
const entered = (body) => ({ method: body.method, chase_channel: body.chase_channel || null, amount: body.amount, ref: referenceMark(body.reference) });
// Method, card type and amount are what the server answers with; the mark of the reference tells apart two sendings only.
const otherFigures = (a, b) => a.method !== b.method || (a.chase_channel || null) !== (b.chase_channel || null) || toCents(a.amount) !== toCents(b.amount);
const differs = (a, b) => otherFigures(a, b) || a.ref !== b.ref;
const paid = (p) => `${money(p.amount)} ${methodLabel(p)}`;
const everSent = (sent) => (sent.tried?.length ? sent.tried : [sent]);
// A payment the server does not have: 'absent' may still arrive; 'gone' cannot, the sale having moved on.
function notThere({ state, sent }, held, kept, toCollect) {
  const what = everSent(sent).map(paid).join(' or ');
  const past = state === 'gone' ? ' Something else has been entered on this sale since, so that attempt can no longer arrive.' : '';
  const soFar = `Not recorded${past ? '' : ' so far'}: ${what}.${past}`;
  if (held && (kept || toCollect === 0)) return `${soFar} Nothing is left to collect on this sale, so do not collect it. Check the payments list; if this money was received as well, tell the owner.`;
  if (!held) return `Not recorded: ${what}.${past} If the money was received, tell the owner.`;
  return `${soFar} First check whether the money has already arrived (cash in hand, or the Zelle or Chase account). If it has, ${past ? 'and it is not in the list, ' : ''}enter it below. If it has not, collect it, then enter it.${past ? '' : ' It can be recorded only once.'}`;
}
// The returns panel asks about its own unanswered refunds; a sale without it is asked about from the payments list.
const hasReturnsPanel = (sale) => sale.status === 'COMPLETED' || sale.returns.length > 0;
const EARLIER = 'An earlier submission was recorded. This entry was not added. Review the payment list.';
const STOP = 'Do not charge the customer again.';
// Heads the answer "not recorded" while money is still to be collected: it may or may not have changed hands.
const CHECK_MONEY = 'Check whether you already have the money.';
const OUTCOME = {
  RECORDED: 'The payment was saved. Do not take it again. Check it in the list below and confirm it was received.',
  WAITING_FOR_OWNER: 'It was sent to the owner to decide. Do not take it again.',
  REJECTED: 'The owner decided this was not a separate payment. Nothing more was recorded.',
};
const actionName = (a) => a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, ' ');
// Each entry lists the discounts that applied after it; an entry without any, after one that had some, says they went.
const discountNote = (history, i) => {
  const given = history[i].details && history[i].details.discounts;
  if (!given) return '';
  if (given.length) return given.map((d) => ` · Discount ${money(d.amount)} on ${d.line}: ${d.reason}`).join('');
  const before = history.slice(0, i).reverse().find((h) => h.details && h.details.discounts);
  return before && before.details.discounts.length ? ' · Discount removed' : '';
};
const usConfirmed = (from) => (!from ? '' : ` · Confirmed as a United States sale (website connection: ${from === 'unknown' ? 'location not confirmed' : countryName(from)})`);

function MethodPicker({ value, onChange }) {
  return (
    <div className="pos-methods" role="group" aria-label="Payment method">
      {METHODS.map((m) => (
        <button type="button" key={m} className={`pos-button${value === m ? ' selected' : ''}`} aria-pressed={value === m} onClick={() => onChange(m)}>{methodName[m]}</button>
      ))}
    </div>
  );
}

function PaymentForm({ sale, busy, onRecord, request }) {
  const toCollect = sale.money.to_collect;
  const mayPayInParts = sale.channel === 'WEBSITE' || sale.lines.some((l) => l.line_type === 'MADE_TO_ORDER');
  const [method, setMethod] = useState('CASH');
  const [channel, setChannel] = useState(lastChannel);
  const [typed, setAmount] = useState(null); // null: whatever is still to be collected
  const amount = typed ?? toCollect;
  const [tendered, setTendered] = useState('');
  const [reference, setReference] = useState('');
  const [seen, setSeen] = useState(false);
  const [evidence, setEvidence] = useState('');
  const [problem, setProblem] = useState(null);

  const cash = method === 'CASH';
  const card = method === 'CHASE';
  const change = cash && tendered !== '' ? toCents(tendered) - toCents(amount) : 0;

  const reset = () => { setAmount(null); setTendered(''); setReference(''); setSeen(false); setEvidence(''); request.current = null; };

  const submit = async (extra = {}) => {
    const body = {
      method, amount,
      ...(cash ? (change > 0 ? { cash_tendered: tendered } : {}) : { reference }),
      ...(card ? { chase_channel: channel } : {}),
      ...extra,
    };
    setProblem(null);
    const result = await onRecord({ client_request_id: requestIdFor(request, { sale: sale.id, ...body }), ...body }, cash || seen);
    if (!result || result.unanswered) return;
    if (result.problem) { setProblem(result.problem); return; }
    reset();
  };

  const duplicate = problem && problem.code === 'POSSIBLE_DUPLICATE';
  const excess = problem && problem.code === 'AMOUNT_EXCEEDS_BALANCE';
  const extra = evidence ? { duplicate_evidence: evidence } : {};
  return (
    <form className="pos-card" aria-label="Take payment" onSubmit={(e) => { e.preventDefault(); submit(extra); }}>
      <h2>Take payment</h2>
      {mayPayInParts && <p className="pos-muted">For a deposit, change the amount to what was received. The rest stays to be collected.</p>}
      <p className="pos-muted">A reference already on record is refused. The same amount and method again, where either payment has no reference, goes to the owner to decide. Two different references are both accepted, so this does not catch every double entry.</p>
      <MethodPicker value={method} onChange={(m) => { setMethod(m); setProblem(null); }} />
      {card && (
        <div className="pos-methods pos-channels" role="group" aria-label="How was the card taken?">
          <span className="pos-muted">How was the card taken?</span>
          {Object.entries(chaseChannelName).map(([key, label]) => (
            <button type="button" key={key} className={`pos-button${channel === key ? ' selected' : ''}`} aria-pressed={channel === key}
              onClick={() => { setChannel(key); setProblem(null); try { window.localStorage.setItem(CHANNEL_KEY, key); } catch { /* storage unavailable */ } }}>{label}</button>
          ))}
        </div>
      )}
      <div className="pos-row">
        <label className="pos-field">Amount (to collect {money(toCollect)})
          <input type="number" min="0.01" step="0.01" inputMode="decimal" required value={amount} onChange={(e) => { setAmount(e.target.value); setProblem(null); }} />
        </label>
        {cash ? (
          <label className="pos-field">Cash tendered (optional)
            <input type="number" min="0" step="0.01" inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} />
          </label>
        ) : (
          <label className="pos-field">{methodName[method]} reference
            <input required value={reference} maxLength={100} autoCapitalize="characters" onChange={(e) => { setReference(e.target.value); setProblem(null); }} />
          </label>
        )}
      </div>
      {change > 0 && <p className="pos-change">Change due: <strong>{money(centsToText(change))}</strong></p>}
      {change < 0 && <p className="pos-muted">Less cash than the amount. For a partial payment, change the amount to what you were given.</p>}
      {!cash && <label className="pos-check"><input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} /> I have seen this money in the {methodName[method]} account</label>}
      <Notice kind={excess ? 'warning' : 'error'}>{problem && problem.message}</Notice>
      {duplicate && (
        <label className="pos-field">What shows this is a second payment?
          <textarea rows={2} required minLength={10} maxLength={1000} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
        </label>
      )}
      {excess && (
        <button type="button" className="pos-button wide" disabled={busy} onClick={() => submit({ ...extra, record_excess_as_overpayment: true })}>
          Record full amount: {money(problem.excess)} is owed to the customer
        </button>
      )}
      {card && !channel && <p className="pos-muted">Choose how the card was taken.</p>}
      <button type="submit" className="pos-button primary wide" disabled={busy || change < 0 || (card && !channel)}>
        {busy ? 'Working…' : duplicate ? 'Record with this evidence' : cash ? 'Record cash payment' : `Record ${methodName[method]} payment`}
      </button>
    </form>
  );
}

// A small form that opens under a button, for actions that need a reason or a figure.
// `row` names which entry the opening button belongs to, for someone who hears it out of its row.
function Ask({ label, row, confirm, note, fields = [{ name: 'reason', label: 'Reason' }], onDone, busy, kind = '' }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState({});
  if (!open) {
    return <button type="button" className={`pos-link ${kind}`} aria-label={row ? `${label}: ${row}` : undefined} onClick={() => { setValues(Object.fromEntries(fields.map((f) => [f.name, f.value || '']))); setOpen(true); }}>{label}</button>;
  }
  return (
    <form className="pos-ask" onSubmit={async (e) => { e.preventDefault(); if (await onDone(values)) setOpen(false); }}>
      {note && <p className="pos-muted">{note}</p>}
      {fields.filter((f) => !f.showIf || f.showIf(values)).map((f) => (f.type === 'checkbox' ? (
        <label className="pos-check" key={f.name}>
          <input type="checkbox" required={!!f.required} checked={!!values[f.name]} onChange={(e) => setValues({ ...values, [f.name]: e.target.checked })} /> {f.label}
        </label>
      ) : (
        <label className="pos-field" key={f.name}>{f.label}
          {f.options
            ? <select value={values[f.name]} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>{f.options.map((o) => <option key={o} value={o}>{methodName[o] || o}</option>)}</select>
            : <input type={f.type || 'text'} step={f.type === 'number' ? '0.01' : undefined} min={f.type === 'number' ? '0' : undefined} required={!f.optional} value={values[f.name]} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} maxLength={1000} />}
        </label>
      )))}
      <div className="pos-row">
        <button type="submit" className="pos-button primary" disabled={busy}>{confirm || label}</button>
        <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
      </div>
    </form>
  );
}

// What was left out of the website request and why, and what became of the piece kept for the customer.
function RequestRecord({ sale, owner, busy, act }) {
  const record = sale.request_record;
  return (
    <section className="pos-card" aria-label="Website request outcome">
      <h2>Website request #{sale.order_request_id}</h2>
      {record.exclusions.map((x) => (
        <p key={x.item_id}>Not sold, with the customer’s agreement: {x.quantity} × {x.title}. <span className="pos-muted">Reason: {x.reason}</span></p>
      ))}
      {record.exclusions.length > 0 && <p className="pos-muted">The request is not treated as if these had been delivered.</p>}
      {record.follow_on_of && <p>This sale buys the piece kept reserved from <Link to={`${POS}/sales/${record.follow_on_of}`}>sale #{record.follow_on_of}</Link>. That sale and its money are unchanged.</p>}
      {record.follow_on_sales.map((f) => (
        <p key={f.id}>The kept piece was bought later on <Link to={`${POS}/sales/${f.id}`}>sale #{f.id}</Link> ({f.status.toLowerCase()}).</p>
      ))}
      {record.outcome === 'PART_SOLD' && record.request_status === 'CONFIRMED' && !record.follow_on_sales.some((f) => f.status === 'OPEN' || f.status === 'DRAFT') && (
        <>
          <Notice kind="warning">
            Website request #{sale.order_request_id} is <strong>not fulfilled</strong>. {record.kept.length === 1 ? `Piece #${record.kept[0]} is` : `Pieces ${record.kept.map((k) => `#${k}`).join(', ')} are`} kept reserved
            for the customer. It stays reserved, and the request stays open, until the customer buys {record.kept.length === 1 ? 'it' : 'them'} or the owner lets {record.kept.length === 1 ? 'it' : 'them'} go.
          </Notice>
          <Link className="pos-button primary wide" to={`${POS}/requests/${sale.order_request_id}`}>Sell the kept {record.kept.length === 1 ? 'piece' : 'pieces'} to this customer</Link>
          {owner
            ? <Ask label="Let the kept piece go and close the request" confirm="Release it and close the request" busy={busy}
                fields={[{ name: 'note', label: 'Why is it being let go?' }]} onDone={({ note }) => act(() => salesAPI.closeRequest(sale.order_request_id, { note }))} />
            : <p className="pos-muted">Only the owner closes it.</p>}
        </>
      )}
      {record.outcome === 'CLOSED' && <p>Closed by the owner: {record.closed_note}. The kept piece went back on sale.</p>}
    </section>
  );
}

function Payment({ p, sale, owner, user, busy, act, held }) {
  const returned = p.kind === 'REFUND';
  const live = p.status !== 'VOID';
  const mine = p.created_by === user.username;
  // A payment on a refunded sale, or on a sale that has returns or came from a website request, is not voided here: its money went
  // back, or the sale cannot simply be held again. On a completed sale the owner may void a payment entered by mistake, on evidence.
  const onCompleted = p.kind !== 'REFUND' && sale.status === 'COMPLETED';
  const settled = p.kind === 'PAYMENT' && (sale.status === 'REFUNDED' || (onCompleted && (!owner || p.bank_matched || sale.order_request_id || (sale.returns || []).some((r) => !r.reversal_id))));
  // A verified payment of a sale that was ever paid in full is voided as on a completed sale: with what shows nothing arrived.
  const heldPaid = p.kind === 'PAYMENT' && p.status === 'VERIFIED' && !onCompleted && sale.money.paid_in_full_once === true;
  const evidenceNeeded = returned || onCompleted || heldPaid || (p.kind === 'OVERPAYMENT' && p.status === 'VERIFIED');
  const reopens = p.kind === 'PAYMENT' && onCompleted;
  // A refund the bank statement already shows is final; the refunds of a refunded sale are corrected by the owner with the bank record, not here.
  const reconciled = returned && p.bank_matched;
  // Money kept as a deposit on a cancelled sale is dealt with by reversing the kept deposit, not by voiding or returning the payment.
  const keptDone = p.kind === 'PAYMENT' && sale.status === 'CANCELLED' && sale.forfeitures.some((f) => !f.reversal_id);
  const canVoid = live && !settled && !reconciled && !keptDone && (owner || (!returned && p.status === 'RECORDED' && mine));
  // No further refund is offered while an earlier one is not known to be saved or not.
  const canReturn = !held && owner && !returned && !keptDone && p.status === 'VERIFIED' && !(sale.status === 'COMPLETED' && p.kind === 'PAYMENT') && sale.status !== 'REFUNDED';
  const state = p.status === 'RECORDED' ? 'Not verified' : p.status === 'VERIFIED' ? 'Verified' : 'Voided';
  const row = `${money(p.amount)} ${methodLabel(p)}, payment #${p.id}`;
  return (
    <li className={live ? '' : 'pos-void'}>
      <div className="pos-line-head">
        <span>
          {returned ? 'Money returned' : p.kind === 'OVERPAYMENT' ? 'Above the total (owed to the customer)' : 'Payment'} · {methodLabel(p)}
          <small>{[p.reference, state, `by ${p.created_by}`, when(p.received_at)].filter(Boolean).join(' · ')}</small>
          {p.change_given && <small>Change given: {money(p.change_given)}</small>}
          {returned && p.refund_reason && <small>Why: {p.refund_reason}{p.for_return ? ' · returned for goods' : ''}{toCents(p.refund_tax_amount) > 0 ? ` · includes ${money(p.refund_tax_amount)} sales tax` : ''}</small>}
          {returned && p.refund_method_exception && <small>Returned another way than it came (the owner’s exception): {p.refund_method_exception}</small>}
          {p.status === 'VOID' && <small>Voided (entered by mistake{returned ? ': the money was not sent' : ': no money was received'}): {p.void_reason}{p.void_evidence ? ` · Evidence: ${p.void_evidence}` : ''}{returned ? ' · Its receipt is kept for the record but is not to be given to the customer.' : ''}</small>}
          {reconciled && live && <small>Matched to a bank statement line, so it cannot be voided.</small>}
          {owner && live && (p.fee_estimated || p.fee_actual) && (
            <small>Fee: {p.fee_estimated ? `estimated ${money(p.fee_estimated)}` : 'no estimate'}{p.fee_actual ? `, actual ${money(p.fee_actual)}` : ''}</small>
          )}
        </span>
        <strong>{returned ? '−' : ''}{money(p.amount)}</strong>
      </div>
      {keptDone && live && <small className="pos-muted">This money was retained as a deposit. If that was a mistake, reverse the retained deposit above.</small>}
      {canVoid && live && returned && <small className="pos-muted">Void is only for a refund entered by mistake, when no money was sent. The money is then owed again{sale.status === 'REFUNDED' ? ', and the sale is completed again' : ''}.</small>}
      {canVoid && live && reopens && <small className="pos-muted">Void is only for a payment entered by mistake, when no money was received. The sale is then held again and unpaid, and its piece is held for it until it is paid. The receipt it was printed on is kept for the record but is not to be given to the customer.</small>}
      {(canVoid || canReturn) && live && !returned && !onCompleted && (
        <small className="pos-muted">
          {canVoid && 'Void is only for an entry made by mistake: no money moved. '}
          {canReturn && 'If money was given back to the customer, use Record refund.'}
          {canVoid && heldPaid && ' This sale was paid in full, so voiding the entry also requires evidence that no money arrived.'}
        </small>
      )}
      <div className="pos-row">
        {p.status === 'RECORDED' && <button type="button" className="pos-button" disabled={busy} aria-label={`Confirm payment received: ${row}`} onClick={() => act(() => salesAPI.verify(p.id), { done: `Verified: ${money(p.amount)} ${methodLabel(p)}.` })}>Confirm payment received</button>}
        {canVoid && (evidenceNeeded
          ? <Ask row={row} label={returned ? 'Void: no money was sent' : 'Void: no money was received'} confirm={returned ? 'Void this refund' : reopens ? 'Void this payment and hold the sale again' : 'Void this payment'} busy={busy}
              fields={[
                { name: 'reason', label: 'What was wrong with this entry?' },
                { name: 'evidence', label: returned ? 'What shows that no money moved? (for example, the account shows nothing sent)' : 'What shows that no money was received? (for example, the account shows nothing arrived)' },
                { name: 'confirm', type: 'checkbox', required: true, label: returned ? 'I confirm that no money was actually sent for this refund' : 'I confirm that no money was actually received for this payment' },
              ]}
              onDone={({ reason, evidence, confirm }) => act(() => salesAPI.voidPayment(p.id, reason, { evidence, confirm_no_money_moved: !!confirm }), { done: `Voided: the entry of ${money(p.amount)} ${methodLabel(p)}. No money moved.` })} />
          : <Ask row={row} label={returned ? 'Void refund' : 'Void payment'} confirm="Void this entry" busy={busy}
              fields={[
                { name: 'reason', label: 'What was wrong with this entry?' },
                // Without these two the entry still counts as money paid when deposit terms are judged.
                ...(owner ? [
                  { name: 'evidence', optional: true, label: 'If no money arrived at all: what shows that? (optional)' },
                  { name: 'confirm', type: 'checkbox', label: 'No money arrived: do not count this as paid for deposit terms (optional)' },
                ] : []),
              ]}
              onDone={({ reason, evidence, confirm }) => act(() => salesAPI.voidPayment(p.id, reason, { ...(evidence ? { evidence } : {}), ...(confirm ? { confirm_no_money_moved: true } : {}) }), { done: `Voided: the entry of ${money(p.amount)} ${methodLabel(p)}. No money moved.` })} />)}
        {canReturn && (
          <Ask row={row} label="Record refund" confirm="Record this refund" busy={busy}
            note="Record a refund only after you have paid the customer. This action does not send money."
            fields={[
              { name: 'method', label: `Returned by (it came by ${methodName[p.method] || p.method}, and goes back the same way)`, options: METHODS, value: p.method },
              { name: 'method_exception', label: 'Why is it being returned another way than it came? (your exception, kept in the record)', showIf: (v) => v.method !== p.method },
              { name: 'amount', label: 'Amount', type: 'number', value: p.amount },
              { name: 'refunded_date', label: 'Date the money was sent', type: 'date', value: new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }) },
              { name: 'reference', label: 'Reference (Zelle or Chase): one reference per real transfer', optional: true },
              { name: 'reason', label: 'Why is it being returned? (kept in the record)' },
              { name: 'note', label: 'Note', optional: true },
              ...(sale.deposit_terms === 'NON_REFUNDABLE' ? [{ name: 'override', type: 'checkbox', label: 'This deposit was agreed as non-refundable; I am returning it as my own decision' }] : []),
            ]}
            onDone={({ override, method_exception: exception, ...v }) => act((attempt) => salesAPI.refund(p.id, {
              client_request_id: attempt.requestId, entries_seen: sale.entry_count, ...v,
              ...(v.method !== p.method ? { method_exception: exception } : {}), ...(override ? { override_non_refundable: true } : {}),
            }), { done: `Refund recorded and verified: ${money(v.amount)} by ${methodName[v.method] || v.method}.`, refund: { method: v.method, amount: v.amount } })} />
        )}
        {owner && live && (!returned || p.method !== 'CHASE') && (
          <Ask row={row} label="Fees" confirm="Save fees" busy={busy}
            fields={[
              { name: 'fee_estimated', label: 'Expected fee', type: 'number', optional: true, value: p.fee_estimated || '' },
              { name: 'fee_actual', label: 'Fee on the statement', type: 'number', optional: true, value: p.fee_actual || '' },
            ]}
            onDone={(v) => act(() => salesAPI.setFees(p.id, v), { done: 'Fees saved.' })} />
        )}
      </div>
    </li>
  );
}

export default function PosSalePage() {
  const { ready, owner, user } = useRequireSeller();
  const { id } = useParams();
  const navigate = useNavigate();
  const arrived = useLocation().state;
  const [sale, setSale] = useState(null);
  const [places, setPlaces] = useState([]);
  const [placeId, setPlaceId] = useState('');
  const [error, setError] = useState(arrived && arrived.problem ? arrived.problem : null);
  const [info, setInfo] = useState(null);
  const [history, setHistory] = useState(null);
  const [handedOver, setHandedOver] = useState(false);
  const [preview, setPreview] = useState(null);
  const [busy, run] = useAction();
  const [unsure, setUnsure] = useState(null); // a payment sent and not yet known to be saved or not
  const [unanswered, setUnanswered] = useState(null); // why the last check could not settle it
  const [outcome, setOutcome] = useState(null); // what became of the last payment entered, shown beside Take payment
  const [listNote, setListNote] = useState(null); // what an action in the payments list did, shown beside it
  const paymentRequest = useRef(null);
  const [depositAsked, setDepositAsked] = useState(false); // a kept deposit was unanswered when the sale was opened
  const [listPending, setListPending] = useState(null); // a refund from the payments list, not known to be saved or not

  // Asks what became of a refund that got no answer. Until the server says, it stays unknown.
  const settleRefund = useCallback(async (note) => {
    try {
      const found = await askAfter(id, 'refund', salesAPI.paymentOutcome);
      setListPending(null);
      if (!found) return false;
      setSale(found.sale);
      setListNote(attemptMessage('refund', found, note));
      return found.state === 'recorded';
    } catch {
      setListPending(pendingStore.read(id, 'refund'));
      return false;
    }
  }, [id]);

  // Asks the server what became of an unanswered payment. Until it says, no other payment is offered.
  const check = useCallback(async (sent, texts = {}) => {
    setError(null); setInfo(null); setUnanswered(null);
    let found;
    try {
      found = await salesAPI.paymentOutcome(id, sent.requestId);
    } catch (e) {
      const problem = failure(e);
      // Whatever went wrong with the check, the payment stays unknown. The server's "nothing was changed" is about the check.
      setUnsure(sent);
      setUnanswered({
        text: problem.code === 'NO_ANSWER' ? 'Still no answer. Check the connection, then check the payment again.'
          : problem.code === 'SERVER_ERROR' ? 'Still no answer. The server could not check it. Try the check again.' : `The check did not go through: ${problem.message}`,
      });
      return;
    }
    setUnsure(null);
    setSale(found.sale);
    if (found.outcome === 'NOT_RECORDED') {
      // Not there yet is not the same as never: the attempt and its request id are kept until something is recorded under
      // it, or until the sale has moved past everything any sending of it had seen, which the server refuses.
      if (!(found.sale.entry_count > sent.seen)) { setOutcome({ state: 'absent', sent }); return; }
      // Sent again while this was being asked: that sending may still arrive, and has not been judged.
      const now = unsureStore.read(id);
      if (now && now.sends !== sent.sends) { setOutcome({ state: 'absent', sent: now }); return; }
      unsureStore.clear(id, sent.requestId);
      paymentRequest.current = null;
      setOutcome({ state: 'gone', sent });
      return;
    }
    unsureStore.clear(id, sent.requestId);
    // The attempt is settled, so its id is spent: the same figures entered again are another payment, not this one repeated.
    paymentRequest.current = null;
    const saved = found.recorded || sent;
    // Waiting for the owner or refused by the owner, the same holds: only what the id holds went anywhere.
    const others = found.recorded ? everSent(sent).filter((t) => otherFigures(t, saved)) : [];
    const gone = found.outcome === 'RECORDED' ? 'Not recorded' : 'Not sent or recorded';
    setOutcome({
      state: found.outcome === 'RECORDED' ? 'recorded' : found.outcome === 'WAITING_FOR_OWNER' ? 'waiting' : 'rejected',
      lead: STOP,
      text: [texts[found.outcome] || OUTCOME[found.outcome], `(${paid(saved)})`,
        others.length ? `${gone}: ${others.map(paid).join(' or ')}. If that money was also received, check the list, then enter it.` : null,
        sent.sends > 1 && !texts[found.outcome] ? ONE_SAVED : null].filter(Boolean).join(' '),
    });
  }, [id]);

  const load = useCallback(async () => {
    try {
      const fresh = await salesAPI.get(id);
      setSale(fresh);
      return fresh;
    } catch (e) {
      setError(failure(e).message);
      return null;
    }
  }, [id]);

  // Reads the sale again. A payment still unaccounted for is asked about every time, whatever caused the reading: it may
  // have arrived late, and the screen must not go on saying it is not there.
  const refresh = useCallback(async () => {
    await load();
    const waiting = unsureStore.read(id);
    if (waiting) await check(waiting);
    else setOutcome((o) => (o && o.state === 'absent' ? null : o));
  }, [id, load, check]);

  // The sale, and then anything sent earlier that never got an answer.
  const open = useCallback(async () => {
    const sent = unsureStore.read(id);
    const fresh = await load();
    if (sent) await check(sent);
    if (fresh && owner && !hasReturnsPanel(fresh) && pendingStore.read(id, 'refund')) {
      setListPending(pendingStore.read(id, 'refund'));
      await settleRefund();
    }
  }, [id, load, check, settleRefund, owner]);

  useEffect(() => {
    if (!ready) return;
    setSale(null); setHistory(null); setPreview(null); setOutcome(null); setUnanswered(null); setListNote(null); setListPending(null);
    setUnsure(unsureStore.read(id));
    setDepositAsked(!!pendingStore.read(id, 'forfeit'));
    open();
    salesAPI.locations().then((d) => setPlaces(d.locations || [])).catch(() => {});
  }, [ready, open, id]);

  const unknown = unsure && (
    <Outcome kind="warning" label="Payment not confirmed" lead={STOP} watch={unanswered || unsure.requestId}>
      <p>Not known yet: {money(unsure.amount)} {methodLabel(unsure)} may or may not have been saved. Check the status before doing anything else.</p>
      {unanswered && <p>{unanswered.text}</p>}
      <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(() => check(unsureStore.read(id) || unsure))}>{busy ? 'Checking…' : 'Check payment status'}</button>
    </Outcome>
  );

  if (!ready) return null;
  if (!sale) {
    return (
      <PosShell title={`Sale #${id}`}>
        {unknown}
        <Notice>{error}</Notice>
        {error ? <button type="button" className="pos-button" onClick={() => { setError(null); open(); }}>Try again</button> : <p className="pos-muted">Loading…</p>}
        {error && <Link className="pos-link" to={`${POS}/sales`}>Back to sales</Link>}
      </PosShell>
    );
  }

  // Runs one action and shows the sale as it is afterwards, whether it worked or not.
  // `note.done` is said beside the payments list. `note.refund` names a refund, which is written down before it is sent so
  // that an unclear answer, a reload or a closed browser is followed by asking the server, not by assuming.
  const act = (work, note = {}) => run(async () => {
    setError(null); setInfo(null); setListNote(null);
    setOutcome((o) => (o && o.state === 'absent' ? o : null));
    const had = new Set(sale.payments.map((p) => p.id));
    const attempt = note.refund ? beginAttempt(sale, 'refund', note.refund) : null;
    try {
      const answer = await work(attempt);
      if (attempt) { attempt.saved(); setListPending(null); }
      await refresh();
      setHistory(null); setPreview(null);
      // The same request can only be answered with what it made the first time.
      if (attempt && answer?.payments && answer.payments.every((p) => had.has(p.id))) setListNote({ kind: 'warning', lead: 'Nothing new was added.', text: `This refund was already on record: ${attemptName('refund', note.refund)}. Check the list.` });
      else if (note.done) setListNote({ text: `${note.done}${attempt ? replacedBy('refund', attempt, note.refund) : ''}` });
      return true;
    } catch (e) {
      const problem = failure(e);
      await refresh();
      const conflict = attempt?.earlier && problem.code === 'IDEMPOTENCY_CONFLICT';
      if (attempt && (uncertain(problem) || conflict)) { attempt.unanswered(); return settleRefund(conflict ? EARLIER : null); }
      attempt?.refused();
      setError(problem.message);
      return false;
    }
  });

  const record = (body, verifyNow) => run(async () => {
    setError(null); setInfo(null); setUnanswered(null);
    setOutcome((o) => (o && o.state === 'absent' ? o : null));
    const before = new Set(sale.payments.map((p) => p.id));
    const earlier = unsureStore.read(sale.id);
    const requestId = earlier ? earlier.requestId : body.client_request_id;
    const mine = entered(body);
    const sent = {
      requestId,
      // The most entries any sending of it has seen: a screen that is behind must not make an earlier one look impossible.
      seen: Math.max(sale.entry_count, earlier?.seen ?? 0),
      sends: (earlier?.sends || 0) + 1,
      ...mine,
      tried: [...(earlier?.tried || []).filter((t) => differs(t, mine)), mine],
    };
    unsureStore.write(sale.id, sent);
    let after;
    try {
      after = await salesAPI.pay(sale.id, { ...body, client_request_id: requestId, entries_seen: sale.entry_count });
    } catch (e) {
      const problem = failure(e);
      const unanswered = uncertain(problem);
      // The earlier attempt took this request id first: show it, and record nothing more.
      const taken = earlier && ['IDEMPOTENCY_CONFLICT', 'DUPLICATE_REJECTED'].includes(problem.code);
      if (unanswered || taken) {
        if (!unsureStore.read(sale.id)) unsureStore.write(sale.id, sent);
        setOutcome(null);
        setUnsure(sent);
        await check(sent, problem.code === 'IDEMPOTENCY_CONFLICT' ? { RECORDED: 'An earlier submission was recorded. This entry was not added. Review the payment list below.' } : {});
        return { unanswered: true };
      }
      // Refused outright: this sending left nothing. An earlier one may still be on its way, so it is kept as it was.
      const now = unsureStore.read(sale.id);
      if (now?.requestId === requestId && now.sends === sent.sends) {
        if (earlier) unsureStore.write(sale.id, earlier); else unsureStore.clear(sale.id, requestId);
      }
      await refresh();
      return { problem };
    }
    unsureStore.clear(sale.id, requestId);
    setSale(after); // what the server has now, even if reading it again fails
    const what = `${money(sent.amount)} ${methodLabel(sent)}`;
    if (after.pending_approvals.length > sale.pending_approvals.length) {
      setOutcome({ state: 'waiting', lead: STOP, text: `Sent to the owner to decide: ${what}. Nothing is recorded until then.` });
      return { waiting: true };
    }
    const others = earlier ? everSent(earlier).filter((t) => differs(t, mine)) : [];
    const replaced = others.length
      ? ` The earlier attempt for ${others.map(paid).join(' and for ')} was not recorded as well. If that money was also received, check the list, then enter it.`
      : earlier ? ' An earlier attempt got no answer: only this one entry is recorded. Check the list.' : '';
    const made = after.payments.find((p) => !before.has(p.id) && p.status === 'RECORDED');
    let verified = false;
    let unverified = null;
    if (made && verifyNow) {
      try { await salesAPI.verify(made.id); verified = true; } catch (e) {
        const problem = failure(e);
        unverified = uncertain(problem) ? 'The payment is saved. No answer came back on verifying it: check below whether it shows as verified.'
          : `The payment is recorded but not verified: ${problem.message}`;
      }
    }
    await load();
    if (after.payments.every((p) => before.has(p.id))) {
      setOutcome({ state: 'recorded', lead: STOP, text: `This was already on record: ${what}. Nothing new was added. Check the list below.` });
      return {};
    }
    setOutcome(unverified
      ? { state: 'unverified', lead: STOP, text: `Recorded: ${what}.${replaced} ${unverified}` }
      : { state: 'recorded', lead: replaced ? STOP : null, text: `Recorded${verified ? ' and verified' : ', not verified yet'}: ${what}.${replaced}` });
    return {};
  });

  const { money: m, status } = sale;
  const held = status === 'OPEN';
  const kept = sale.forfeitures.some((f) => !f.reversal_id); // a deposit was kept (and not reversed): the sale can only be cancelled now
  const changed = sale.tax_rate_changed;
  const canComplete = !unsure && held && !kept && toCents(m.to_collect) === 0 && toCents(m.unverified) === 0
    && !sale.pending_approvals.length && toCents(m.verified) >= toCents(sale.total);
  const taxNote = sale.tax_status === 'ESTIMATE' ? 'an estimate until the sale is held'
    : sale.tax_status === 'NOT_CONFIGURED' ? 'not worked out yet: choose a location with a tax rate' : null;
  const place = places.find((p) => p.id === sale.tax_location_id);

  return (
    <PosShell title={`Sale #${sale.id}`}>
      <p className="pos-sale-date" data-testid="sale-dates">{saleDates(sale)}</p>
      <p className="pos-badges">
        <span className={`pos-badge ${status}`}>{statusName[status]}</span>
        {held && sale.payment_state && <span className="pos-badge">{paymentState[sale.payment_state]}</span>}
        <span className="pos-muted">
          {[sale.channel === 'EXHIBITION' ? 'Exhibition' : sale.channel === 'STORE' ? 'Store' : sale.channel === 'WEBSITE' ? null : 'Past sale', sale.channel !== 'WEBSITE' && place && place.name,
            sale.channel === 'WEBSITE' && place && place.name, `by ${sale.created_by}`].filter(Boolean).join(' · ')}
          {sale.order_request_id && <> · <Link to={owner ? `/ckk-secure-admin/order-requests?open=${sale.order_request_id}` : `${POS}/requests/${sale.order_request_id}`}>Website request #{sale.order_request_id}</Link></>}
        </span>
      </p>
      <Notice>{error}</Notice>
      <Notice kind="info">{info}</Notice>
      {status === 'COMPLETED' && (
        <Notice kind="success">
          Sale completed. {money(sale.total)} received.{sale.returns.length > 0 ? ` Returns came to ${money(sale.money.refund_due)}. Refunded: ${money(sale.money.refunded_for_returns)}. Still owed to the customer: ${money(sale.money.refund_still_owed)}.` : ''}
          {sale.request_record && sale.request_record.outcome === 'PART_SOLD' && sale.request_record.request_status === 'CONFIRMED'
            ? ` Website request #${sale.order_request_id} is not fulfilled yet: ${sale.request_record.kept.length === 1 ? `piece #${sale.request_record.kept[0]} is` : 'the kept pieces are'} still reserved for the customer.`
            : sale.request_record && sale.request_record.outcome === 'FULFILLED' ? ` Website request #${sale.order_request_id} is fulfilled.` : ''}
        </Notice>
      )}
      {status === 'REFUNDED' && <Notice kind="info">Everything on this sale was returned and refunded. {money(m.refunded_for_returns)} went back to the customer, including {money(m.tax_refunded)} sales tax. The original records and receipts are unchanged.</Notice>}
      {status === 'OPEN' && sale.reopened_at && (
        <Notice kind="warning">
          This sale was completed on {dayText(sale.sale_date)} and is held again because a payment was entered by mistake. It keeps that date and its sales tax.
          Collect the right payment and complete it. If the customer still has the artwork, leave the sale held: it is cancelled only after the artwork is back.
        </Notice>
      )}
      {status === 'CANCELLED' && (
        <Notice kind="info">
          This sale was cancelled{sale.cancel_reason ? `: ${sale.cancel_reason}` : ''}.{' '}
          {sale.lines.some((l) => l.was_reserved_by_request)
            ? `The pieces website request #${sale.order_request_id} had reserved stay reserved for it; any others are free to sell.`
            : sale.recovery_confirmed_by ? `The pieces were confirmed back by ${sale.recovery_confirmed_by} (${sale.recovery_note}) and wait for inspection before they can be sold.` : 'Its pieces are free to sell.'}
          {sale.channel === 'WEBSITE' && <> <Link to={`${POS}/requests/${sale.order_request_id}`}>Record the request again</Link></>}
        </Notice>
      )}
      {toCents(m.owed_back) > 0 && <Notice kind="warning">{money(m.owed_back)} is owed to the customer.{owner ? '' : ' The owner returns it.'}</Notice>}
      {sale.pending_approvals.map((a) => (
        <Notice kind="warning" key={a.id}>
          Waiting for the owner: {money(a.amount)} {methodName[a.method]} looks like a payment already recorded ({a.requested_by}: “{a.evidence}”). The sale cannot be completed until it is decided.
          {owner && <> <Link to={`${POS}/owner`}>Decide</Link></>}
        </Notice>
      ))}

      {sale.request_record && (sale.request_record.exclusions.length > 0 || sale.request_record.outcome === 'PART_SOLD' || sale.request_record.outcome === 'CLOSED'
        || sale.request_record.follow_on_of || sale.request_record.follow_on_sales.length > 0) && (
        <RequestRecord sale={sale} owner={owner} busy={busy} act={act} />
      )}

      {(status === 'COMPLETED' || status === 'REFUNDED') && <SaleReceipts sale={sale} />}

      <div className="pos-columns">
        <section className="pos-card" aria-label="Items">
          <ul className="pos-lines">
            {sale.lines.map((l) => (
              <li key={l.id}>
                <div className="pos-line-head">
                  <span>{l.title}
                    <small>{[l.size_label, l.physical_inventory_id ? `piece #${l.physical_inventory_id}` : null, l.quantity > 1 ? `${l.quantity} × ${money(l.unit_price)}` : null, l.line_type === 'MADE_TO_ORDER' ? 'made to order' : null].filter(Boolean).join(' · ')}</small>
                    {l.order_request_item_id && l.list_price !== null && l.list_price !== l.unit_price && <small>Agreed price; catalogue price {money(l.list_price)}</small>}
                    {l.line_type === 'DELIVERY' && !sale.tax_exempt && <small>{l.taxable ? 'Delivery is taxed with the artwork' : 'Delivery is not taxed at this location (a recorded exception)'}</small>}
                    {toCents(l.discount_amount) > 0 && <small>Discount {money(l.discount_amount)}: {l.discount_reason}</small>}
                    {(l.returned_quantity > 0 || toCents(l.returned_goods) > 0) && (
                      <small className="pos-returned">{l.returned_quantity > 0 ? `${l.returned_quantity} of ${l.quantity} returned` : 'Part of the price refunded'}{l.returned_at ? ' (all)' : ''}
                        {l.unit_status && l.physical_inventory_id && l.returned_quantity > 0 ? ` · piece #${l.physical_inventory_id}: ${l.unit_status === 'INSPECTION_REQUIRED' ? 'waiting for inspection, not for sale' : l.unit_status.toLowerCase().replace(/_/g, ' ')}` : ''}</small>
                    )}
                  </span>
                  <strong>{money(centsToText(toCents(l.unit_price) * l.quantity - toCents(l.discount_amount)))}</strong>
                </div>
              </li>
            ))}
          </ul>
          <dl className="pos-totals">
            {toCents(sale.discount_total) > 0 && <><dt>Discount included</dt><dd>{money(sale.discount_total)}</dd></>}
            <dt>Subtotal before tax</dt><dd>{money(centsToText(toCents(sale.total) - toCents(sale.tax_total)))}</dd>
            <dt>Sales tax{sale.tax_exempt ? ' (exempt)' : ''}</dt>
            <dd>{sale.tax_status === 'NOT_CONFIGURED' ? '—' : money(sale.tax_total)}</dd>
            <dt className="total">{held || status === 'DRAFT' ? 'Total to pay' : 'Total'}</dt><dd className="total">{money(sale.total)}</dd>
            {(held || toCents(m.recorded) > 0) && <><dt>Payments recorded</dt><dd>{money(m.recorded)}</dd><dt>Payments verified</dt><dd>{money(m.verified)}</dd></>}
            {held && !kept && <><dt className="due">Still to collect</dt><dd className="due">{money(m.to_collect)}</dd></>}
            {kept && <><dt>Deposit retained</dt><dd>{money(sale.forfeitures.filter((f) => !f.reversal_id).reduce((a, f) => centsToText(toCents(a) + toCents(f.amount)), '0.00'))}</dd></>}
            {kept && <><dt className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>Refund due to customer</dt><dd className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>{money(m.kept_to_return)}</dd></>}
          </dl>
          {taxNote && <p className="pos-muted">Sales tax is {taxNote}.</p>}
          {sale.customer_name || sale.customer_phone || sale.customer_email
            ? <p className="pos-muted">Customer: {[sale.customer_name, sale.customer_phone, sale.customer_email].filter(Boolean).join(' · ')}</p> : null}
          {sale.ship_to_state && <p className="pos-muted">Delivery to {[sale.ship_to_state, sale.ship_to_postal].filter(Boolean).join(' ')}</p>}
          {owner && sale.tax_flags.map((f) => <p className="pos-muted" key={f}>{flagName[f] || f}</p>)}
        </section>

        <div>
          {changed && (
            <section className="pos-card" aria-label="Tax rate changed">
              <h2>The tax rate changed</h2>
              {!owner && <p>The rate changed since this sale was held. Only the owner can complete it. Payments can still be taken.</p>}
              {owner && (
                <>
                  <p>Keep the figures the sale was held at, or apply today’s rate. Money already taken is not changed.</p>
                  {!preview && <button type="button" className="pos-button" disabled={busy} onClick={() => run(async () => {
                    try { setPreview(await salesAPI.reprice(sale.id, { preview: true })); } catch (e) { setError(failure(e).message); }
                  })}>Compare the two</button>}
                  {preview && <Comparison preview={preview} />}
                  <div className="pos-row">
                    {preview && !preview.below_collected && <Ask label="Apply today’s rate" busy={busy} onDone={({ reason }) => act(() => salesAPI.reprice(sale.id, { reason }))} />}
                    {!canComplete && <p className="pos-muted">Once paid and verified, it can be completed at the held rate.</p>}
                    {canComplete && <Ask label="Complete at the held rate" busy={busy} onDone={({ reason }) => act(() => salesAPI.complete(sale.id, { accept_held_tax_rate: true, reason }))} />}
                  </div>
                </>
              )}
            </section>
          )}

          {status === 'DRAFT' && (
            <section className="pos-card" aria-label="Draft">
              <h2>Draft: not reserved yet</h2>
              <p>Next, hold the pieces. That reserves them, fixes the sales tax and shows the total to pay; then you take the money. No payment can be recorded before that.</p>
              {!sale.tax_location_id && <p>First choose the sales location: it decides the tax.</p>}
              {!sale.tax_location_id && (
                <label className="pos-field">Sales location
                  <select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
                    <option value="">Choose…</option>
                    {places.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
              )}
              <button type="button" className="pos-button primary wide" disabled={busy || (!sale.tax_location_id && !placeId)}
                onClick={() => act(() => salesAPI.hold(sale.id, { version: sale.version, ...(sale.tax_location_id ? {} : { tax_location_id: Number(placeId) }) }))}>
                Hold pieces and take payment
              </button>
              <button type="button" className="pos-button wide" onClick={() => navigate(`${POS}?draft=${sale.id}`)}>Change the cart</button>
            </section>
          )}

          {(status === 'COMPLETED' || status === 'REFUNDED' || sale.returns.length > 0) && (
            <ReturnsPanel sale={sale} owner={owner} busy={busy} run={run} reload={async () => { await refresh(); setHistory(null); }} />
          )}
          {unknown}
          {!unsure && outcome && (
            <Outcome
              kind={outcome.state === 'recorded' ? 'success' : 'warning'}
              label="Payment result"
              lead={outcome.state === 'absent' || outcome.state === 'gone' ? (held && !kept && toCents(m.to_collect) > 0 ? CHECK_MONEY : STOP) : outcome.lead}
              watch={outcome}
            >
              {outcome.state === 'absent' || outcome.state === 'gone' ? (
                <p>{notThere(outcome, held, kept, toCents(m.to_collect))}</p>
              ) : <p>{outcome.text}</p>}
              {outcome.state === 'recorded' && held && !kept && <p>{toCents(m.to_collect) > 0 ? `Still to collect: ${money(m.to_collect)}.` : 'Nothing more to collect.'}{toCents(m.owed_back) > 0 ? ` ${money(m.owed_back)} is owed to the customer.` : ''}</p>}
            </Outcome>
          )}
          {held && !kept && !unsure && toCents(m.to_collect) > 0 && <PaymentForm key={sale.id} sale={sale} busy={busy} onRecord={record} request={paymentRequest} />}

          {held && !changed && !kept && (
            <section className="pos-card">
              {sale.fulfilment_needed && (
                <label className="pos-check">
                  <input type="checkbox" checked={handedOver} onChange={(e) => setHandedOver(e.target.checked)} />
                  {sale.fulfilment_needed.made_to_order && sale.fulfilment_needed.delivered ? 'The made-to-order artwork is finished and the order has been delivered to the customer'
                    : sale.fulfilment_needed.made_to_order ? 'The made-to-order artwork is finished and the customer has it'
                      : 'The order has been delivered to the customer'}
                </label>
              )}
              <button type="button" className="pos-button primary wide" disabled={busy || !canComplete || (!!sale.fulfilment_needed && !handedOver)}
                onClick={() => act(() => salesAPI.complete(sale.id, sale.fulfilment_needed ? { fulfilment_confirmed: true } : {}))}>Complete sale</button>
              {sale.channel === 'WEBSITE' && (sale.request_record && sale.request_record.reserved_decisions.some((d) => d.decision === 'KEEP')
                ? <p className="pos-muted pos-hint">Completing this sale does not fulfil website request #{sale.order_request_id}: {sale.request_record.reserved_decisions.filter((d) => d.decision === 'KEEP').map((d) => `piece #${d.physical_inventory_id}`).join(', ')} stays reserved for the customer and the request stays open until it is bought or the owner closes it.</p>
                : <p className="pos-muted pos-hint">Completing marks website request #{sale.order_request_id} fulfilled. Complete it when the customer has the artwork.</p>)}
              {canComplete && sale.fulfilment_needed && !handedOver && <p className="pos-muted pos-hint">Confirm the hand-over above first.</p>}
              {!canComplete && <p className="pos-muted pos-hint">
                {unsure ? 'Check the unconfirmed payment first.' : toCents(m.to_collect) > 0 ? `${money(m.to_collect)} is still to be collected.` : sale.pending_approvals.length ? 'Waiting for the owner’s decision.' : 'Confirm first that the payments were received.'}
              </p>}
            </section>
          )}

          {(held || sale.forfeitures.length > 0 || depositAsked) && (
            <DepositPanel sale={sale} owner={owner} busy={busy} run={run} reload={async () => { await refresh(); setHistory(null); }} />
          )}

          {sale.payments.length > 0 && (
            <section className="pos-card" aria-label="Payments">
              <h2>Payments</h2>
              {listPending && (
                <Outcome kind="warning" label="Refund not confirmed" lead="Do not send the refund again." watch={listPending}>
                  <p>We couldn’t confirm whether the refund of {attemptName('refund', listPending)} was saved.</p>
                  <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(async () => { await settleRefund(); await refresh(); })}>Check refund status</button>
                </Outcome>
              )}
              {listNote && <Outcome kind={listNote.kind || 'success'} label="Payments result" lead={listNote.lead} watch={listNote}><p>{listNote.text}</p></Outcome>}
              <ul className="pos-lines">
                {sale.payments.map((p) => <Payment key={p.id} p={p} sale={sale} owner={owner} user={user} busy={busy} act={act} held={!!listPending} />)}
              </ul>
            </section>
          )}

          {status !== 'DRAFT' && status !== 'COMPLETED' && status !== 'REFUNDED' && !unsure && <SaleReceipts sale={sale} />}

          {(status === 'COMPLETED' || status === 'CANCELLED' || status === 'REFUNDED') && <Link className="pos-button primary wide" to={POS}>New sale</Link>}

          {held && toCents(m.recorded) > toCents(m.forfeited) && (
            <p className="pos-muted pos-hint">To cancel, the money recorded must first be dealt with: the owner uses Record refund for money given back to the customer,{toCents(m.to_collect) > 0 && (!m.paid_in_full_once || sale.deposit_terms === 'NON_REFUNDABLE') ? ' Retain the deposit if you are keeping it under the terms or the customer’s agreement,' : ''} or Void for an entry made by mistake.</p>
          )}
          <div className="pos-row spread">
            {!unsure && (status === 'DRAFT' || held) && !(sale.reopened_at && sale.lines.some((l) => l.physical_inventory_id)) && <Ask kind="danger" label="Cancel sale" confirm="Cancel this sale" busy={busy} onDone={({ reason }) => act(() => salesAPI.cancel(sale.id, reason))} />}
            {!unsure && held && sale.reopened_at && sale.lines.some((l) => l.physical_inventory_id) && (owner
              ? <Ask kind="danger" label="Cancel sale: the artwork is back" confirm="Cancel this sale" busy={busy}
                  fields={[
                    { name: 'reason', label: 'Reason' },
                    { name: 'recovery_note', label: 'How and when did the artwork come back?' },
                    { name: 'confirm', type: 'checkbox', required: true, label: 'I have the artwork back. It will wait for inspection before it can be sold.' },
                  ]}
                  onDone={({ reason, recovery_note: note, confirm }) => act(() => salesAPI.cancel(sale.id, reason, { recovery_note: note, confirm_pieces_recovered: !!confirm }))} />
              : <small className="pos-muted">Only the owner can cancel this sale, after the artwork is back.</small>)}
            {owner && !history && <button type="button" className="pos-link" onClick={() => run(async () => {
              try { setHistory((await salesAPI.history(sale.id)).history); } catch (e) { setError(failure(e).message); }
            })}>Show history</button>}
          </div>
          {history && (
            <section className="pos-card" aria-label="History">
              <h2>History</h2>
              <ul className="pos-lines">
                {history.map((h, i) => (
                  <li key={i}><span>{actionName(h.action)}<small>{h.by} · {when(h.at)}{h.details && h.details.reason ? ` · ${h.details.reason}` : ''}{h.details && (h.details.supporting_evidence || h.details.agreement_evidence) ? ` · Evidence: ${h.details.supporting_evidence || h.details.agreement_evidence}` : ''}{usConfirmed(h.details && h.details.us_sale_confirmed_for_connection_in)}{discountNote(history, i)}</small></span></li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </PosShell>
  );
}
