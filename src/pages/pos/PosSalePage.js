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
  methodName, methodLabel, chaseChannelName, statusName,
} from './posShared';

const METHODS = ['CASH', 'ZELLE', 'CHASE'];
const when = (value) => (value ? new Date(value).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const paymentState = {
  UNPAID: 'Not paid', PARTIALLY_PAID: 'Part paid', AWAITING_VERIFICATION: 'Waiting to be verified', PAID: 'Paid in full',
};
const flagName = {
  MISSING_LOCATION: 'No tax location recorded', MISSING_COUNTY: 'No county recorded',
  RATE_CHANGED_ACCEPTED: 'Completed at the held rate after the rate changed', RATE_CHANGE_APPLIED: 'Current rate applied after the rate changed',
};
const CHANNEL_KEY = 'posChaseChannel'; // the card type used last on this device
const lastChannel = () => { try { const v = window.localStorage.getItem(CHANNEL_KEY); return chaseChannelName[v] ? v : ''; } catch { return ''; } };
// A payment sent and not yet known to be recorded, kept on the device so that a reload or a closed tab cannot forget it.
// Its request id is used for whatever is entered next on the sale, so the first request and the retry cannot both be saved.
const unsureKey = (id) => `posUnconfirmed:${id}`;
const unsureStore = {
  read: (id) => { try { return JSON.parse(window.localStorage.getItem(unsureKey(id))); } catch { return null; } },
  write: (id, value) => { try { window.localStorage.setItem(unsureKey(id), JSON.stringify(value)); } catch { /* storage unavailable */ } },
  clear: (id, requestId) => { try { if (unsureStore.read(id)?.requestId === requestId) window.localStorage.removeItem(unsureKey(id)); } catch { /* storage unavailable */ } },
};
const entered = (body) => ({ method: body.method, chase_channel: body.chase_channel || null, amount: body.amount, reference: body.reference || null });
const differs = (a, b) => a.method !== b.method || a.chase_channel !== b.chase_channel || toCents(a.amount) !== toCents(b.amount) || a.reference !== b.reference;
const OUTCOME = {
  RECORDED: 'The payment was saved. Do not take it again; check it in the list below and verify it.',
  WAITING_FOR_OWNER: 'It was sent to the owner to decide. Do not take it again.',
  REJECTED: 'The owner decided this was not a separate payment. Nothing more was recorded.',
};
const actionName = (a) => a.charAt(0) + a.slice(1).toLowerCase().replace(/_/g, ' ');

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
          <label className="pos-field">Cash handed over (optional)
            <input type="number" min="0" step="0.01" inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} />
          </label>
        ) : (
          <label className="pos-field">{methodName[method]} reference
            <input required value={reference} maxLength={100} autoCapitalize="characters" onChange={(e) => { setReference(e.target.value); setProblem(null); }} />
          </label>
        )}
      </div>
      {change > 0 && <p className="pos-change">Change to give back: <strong>{money(centsToText(change))}</strong></p>}
      {change < 0 && <p className="pos-muted">Less cash than the amount. For a part payment, change the amount to what you were given.</p>}
      {!cash && <label className="pos-check"><input type="checkbox" checked={seen} onChange={(e) => setSeen(e.target.checked)} /> I have seen this money in the {methodName[method]} account</label>}
      <Notice>{problem && problem.message}</Notice>
      {duplicate && (
        <label className="pos-field">What shows this is a second payment?
          <textarea rows={2} required minLength={10} maxLength={1000} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
        </label>
      )}
      {excess && (
        <button type="button" className="pos-button wide" disabled={busy} onClick={() => submit({ ...extra, record_excess_as_overpayment: true })}>
          Record all of it: {money(problem.excess)} is owed back to the customer
        </button>
      )}
      {card && !channel && <p className="pos-muted">Choose how the card was taken.</p>}
      <button type="submit" className="pos-button primary wide" disabled={busy || change < 0 || (card && !channel)}>
        {busy ? 'Working…' : duplicate ? 'Send with this evidence' : cash ? 'Cash received' : `Record ${methodName[method]} payment`}
      </button>
    </form>
  );
}

// A small form that opens under a button, for actions that need a reason or a figure.
function Ask({ label, confirm, fields = [{ name: 'reason', label: 'Reason' }], onDone, busy, kind = '' }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState({});
  if (!open) {
    return <button type="button" className={`pos-link ${kind}`} onClick={() => { setValues(Object.fromEntries(fields.map((f) => [f.name, f.value || '']))); setOpen(true); }}>{label}</button>;
  }
  return (
    <form className="pos-ask" onSubmit={async (e) => { e.preventDefault(); if (await onDone(values)) setOpen(false); }}>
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

function Payment({ p, sale, owner, user, busy, act }) {
  const returned = p.kind === 'REFUND';
  const live = p.status !== 'VOID';
  const mine = p.created_by === user.username;
  // A payment on a refunded sale, or on a sale that has returns or came from a website request, is not voided here: its money went
  // back, or the sale cannot simply be held again. On a completed sale the owner may void a payment entered by mistake, on evidence.
  const onCompleted = p.kind !== 'REFUND' && sale.status === 'COMPLETED';
  const settled = p.kind === 'PAYMENT' && (sale.status === 'REFUNDED' || (onCompleted && (!owner || p.bank_matched || sale.order_request_id || (sale.returns || []).some((r) => !r.reversal_id))));
  const evidenceNeeded = returned || onCompleted || (p.kind === 'OVERPAYMENT' && p.status === 'VERIFIED');
  const reopens = p.kind === 'PAYMENT' && onCompleted;
  // A refund the bank statement already shows is final; the refunds of a refunded sale are corrected by the owner with the bank record, not here.
  const reconciled = returned && p.bank_matched;
  // Money kept as a deposit on a cancelled sale is dealt with by reversing the kept deposit, not by voiding or returning the payment.
  const keptDone = p.kind === 'PAYMENT' && sale.status === 'CANCELLED' && sale.forfeitures.some((f) => !f.reversal_id);
  const canVoid = live && !settled && !reconciled && !keptDone && (owner || (!returned && p.status === 'RECORDED' && mine));
  const canReturn = owner && !returned && !keptDone && p.status === 'VERIFIED' && !(sale.status === 'COMPLETED' && p.kind === 'PAYMENT') && sale.status !== 'REFUNDED';
  const refundRequest = useRef(null);
  const state = p.status === 'RECORDED' ? 'Not verified' : p.status === 'VERIFIED' ? 'Verified' : 'Voided';
  return (
    <li className={live ? '' : 'pos-void'}>
      <div className="pos-line-head">
        <span>
          {returned ? 'Money returned' : p.kind === 'OVERPAYMENT' ? 'Above the total (owed back)' : 'Payment'} · {methodLabel(p)}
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
      {keptDone && live && <small className="pos-muted">This money was kept as a deposit. If that was a mistake, reverse the kept deposit above.</small>}
      {canVoid && live && returned && <small className="pos-muted">Void is only for a refund entered by mistake, when no money was sent. The money is then owed again{sale.status === 'REFUNDED' ? ', and the sale is completed again' : ''}.</small>}
      {canVoid && live && reopens && <small className="pos-muted">Void is only for a payment entered by mistake, when no money was received. The sale is then held again and unpaid, and its piece is held for it until it is paid. The receipt it was printed on is kept for the record but is not to be given to the customer.</small>}
      {(canVoid || canReturn) && live && !returned && !onCompleted && (
        <small className="pos-muted">
          {canVoid && 'Void is only for an entry made by mistake: no money moved. '}
          {canReturn && 'If money was given back to the customer, use Return money.'}
        </small>
      )}
      <div className="pos-row">
        {p.status === 'RECORDED' && <button type="button" className="pos-button" disabled={busy} onClick={() => act(() => salesAPI.verify(p.id))}>Verify: I have the money</button>}
        {canVoid && (evidenceNeeded
          ? <Ask label={returned ? 'Void: no money was sent' : 'Void: no money was received'} confirm={returned ? 'Void this refund' : reopens ? 'Void this payment and hold the sale again' : 'Void this payment'} busy={busy}
              fields={[
                { name: 'reason', label: 'What was wrong with this entry?' },
                { name: 'evidence', label: returned ? 'What shows that no money moved? (for example, the account shows nothing sent)' : 'What shows that no money was received? (for example, the account shows nothing arrived)' },
                { name: 'confirm', type: 'checkbox', required: true, label: returned ? 'I confirm that no money was actually sent for this refund' : 'I confirm that no money was actually received for this payment' },
              ]}
              onDone={({ reason, evidence, confirm }) => act(() => salesAPI.voidPayment(p.id, reason, { evidence, confirm_no_money_moved: !!confirm }))} />
          : <Ask label="Void" confirm="Void this entry" busy={busy} fields={[{ name: 'reason', label: 'What was wrong with this entry?' }]} onDone={({ reason }) => act(() => salesAPI.voidPayment(p.id, reason))} />)}
        {canReturn && (
          <Ask label="Return money" confirm="Record money returned" busy={busy}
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
            onDone={({ override, method_exception: exception, ...v }) => act(() => salesAPI.refund(p.id, {
              client_request_id: requestIdFor(refundRequest, { id: p.id, ...v, exception: v.method !== p.method ? exception : '', override: !!override }), entries_seen: sale.entry_count, ...v,
              ...(v.method !== p.method ? { method_exception: exception } : {}), ...(override ? { override_non_refundable: true } : {}),
            }))} />
        )}
        {owner && live && (!returned || p.method !== 'CHASE') && (
          <Ask label="Fees" confirm="Save fees" busy={busy}
            fields={[
              { name: 'fee_estimated', label: 'Expected fee', type: 'number', optional: true, value: p.fee_estimated || '' },
              { name: 'fee_actual', label: 'Fee on the statement', type: 'number', optional: true, value: p.fee_actual || '' },
            ]}
            onDone={(v) => act(() => salesAPI.setFees(p.id, v))} />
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
  const [unsure, setUnsure] = useState(null);
  const [missing, setMissing] = useState(null); // an earlier attempt the server does not have
  const paymentRequest = useRef(null);

  // Asks the server what became of an unanswered payment. Until it says, no other payment is offered.
  const check = useCallback(async (sent) => {
    setError(null); setInfo(null); setMissing(null);
    let found;
    try {
      found = await salesAPI.paymentOutcome(id, sent.requestId);
    } catch (e) {
      const problem = failure(e);
      setError(problem.code === 'NO_ANSWER' ? 'Still no answer. Check the connection, then check the payment again.' : problem.message);
      return;
    }
    setUnsure(null);
    setSale(found.sale);
    // Not there yet is not the same as never: the attempt and its request id are kept until something is recorded under it.
    if (found.outcome === 'NOT_RECORDED') { setMissing(sent); return; }
    unsureStore.clear(id, sent.requestId);
    setInfo(OUTCOME[found.outcome]);
  }, [id]);

  const load = useCallback(async () => {
    try {
      setSale(await salesAPI.get(id));
    } catch (e) {
      setError(failure(e).message);
    }
  }, [id]);

  useEffect(() => {
    if (!ready) return;
    setSale(null); setHistory(null); setPreview(null); setMissing(null);
    const sent = unsureStore.read(id);
    setUnsure(sent);
    load().then(() => { if (sent) check(sent); });
    salesAPI.locations().then((d) => setPlaces(d.locations || [])).catch(() => {});
  }, [ready, load, check, id]);

  if (!ready) return null;
  if (!sale) {
    return (
      <PosShell title={`Sale #${id}`}>
        <Notice>{error}</Notice>
        {error ? <button type="button" className="pos-button" onClick={() => { setError(null); load(); }}>Try again</button> : <p className="pos-muted">Loading…</p>}
      </PosShell>
    );
  }

  // Runs one action and shows the sale as it is afterwards, whether it worked or not.
  const act = (work) => run(async () => {
    setError(null); setInfo(null);
    try {
      await work();
      await load();
      setHistory(null); setPreview(null);
      return true;
    } catch (e) {
      await load();
      setError(failure(e).message);
      return false;
    }
  });

  const record = (body, verifyNow) => run(async () => {
    setError(null); setInfo(null);
    const before = new Set(sale.payments.map((p) => p.id));
    const earlier = unsureStore.read(sale.id);
    const requestId = earlier ? earlier.requestId : body.client_request_id;
    const sent = { requestId, first: earlier ? earlier.first : entered(body), ...entered(body) };
    unsureStore.write(sale.id, sent);
    let after;
    try {
      after = await salesAPI.pay(sale.id, { ...body, client_request_id: requestId, entries_seen: sale.entry_count });
    } catch (e) {
      const problem = failure(e);
      if (problem.code === 'NO_ANSWER') { setUnsure(sent); await check(sent); return { unanswered: true }; }
      // The earlier attempt took this request id first: show it, and record nothing more.
      if (earlier && ['IDEMPOTENCY_CONFLICT', 'DUPLICATE_REJECTED'].includes(problem.code)) {
        setUnsure(sent);
        await check(sent);
        if (problem.code === 'IDEMPOTENCY_CONFLICT') setInfo('The earlier attempt had arrived after all, so what you just entered was not recorded. Do not charge the customer again; check the list below.');
        return { unanswered: true };
      }
      // Refused outright: a first attempt leaves nothing behind; an earlier one may still be on its way.
      if (!earlier) unsureStore.clear(sale.id, requestId);
      await load();
      return { problem };
    }
    unsureStore.clear(sale.id, requestId);
    setMissing(null);
    const replaced = earlier && differs(earlier.first, sent)
      ? `Recorded. The earlier attempt for ${money(earlier.first.amount)} ${methodLabel(earlier.first)} was not recorded as well. If that money was also received, check the list, then enter it.`
      : null;
    if (after.pending_approvals.length > sale.pending_approvals.length) {
      setSale(after);
      setInfo('Sent to the owner to decide. Nothing is recorded until then.');
      return { waiting: true };
    }
    setInfo(replaced);
    const made = after.payments.find((p) => !before.has(p.id) && p.status === 'RECORDED');
    if (made && verifyNow) {
      try { await salesAPI.verify(made.id); } catch (e) {
        const problem = failure(e);
        setError(problem.code === 'NO_ANSWER' ? 'The payment is saved. No answer came back on verifying it: check below whether it shows as verified.' : `The payment is recorded but not verified: ${problem.message}`);
      }
    }
    await load();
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
      <p className="pos-badges">
        <span className={`pos-badge ${status}`}>{statusName[status]}</span>
        {held && sale.payment_state && <span className="pos-badge">{paymentState[sale.payment_state]}</span>}
        <span className="pos-muted">
          {[sale.channel === 'EXHIBITION' ? 'Exhibition' : sale.channel === 'STORE' ? 'Store' : sale.channel === 'WEBSITE' ? null : 'Past sale', sale.channel !== 'WEBSITE' && place && place.name,
            sale.channel === 'WEBSITE' && place && place.name, sale.sale_date, `by ${sale.created_by}`].filter(Boolean).join(' · ')}
          {sale.order_request_id && <> · <Link to={owner ? `/ckk-secure-admin/order-requests?open=${sale.order_request_id}` : `${POS}/requests/${sale.order_request_id}`}>Website request #{sale.order_request_id}</Link></>}
        </span>
      </p>
      <Notice>{error}</Notice>
      <Notice kind="info">{info}</Notice>
      {missing && (
        <Notice kind="warning">
          {held
            ? `Not recorded so far: ${money(missing.amount)} ${methodLabel(missing)}. Do not charge the customer again. First check whether the money has already arrived (cash in hand, or the Zelle or Chase account). If it has, enter it below. If it has not, collect it, then enter it. It can be recorded only once.`
            : `Not recorded: ${money(missing.amount)} ${methodLabel(missing)}. Do not charge the customer again. If the money was received, tell the owner.`}
        </Notice>
      )}
      {unsure && (
        <section className="pos-card pos-unsure" aria-label="Payment not confirmed">
          <h2>Payment not confirmed</h2>
          <p>No answer came back for {money(unsure.amount)} {methodLabel(unsure)}, so it may or may not have been saved. Do not charge the customer again. Check the status first.</p>
          <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(() => check(unsure))}>Check payment status</button>
        </section>
      )}
      {status === 'COMPLETED' && (
        <Notice kind="success">
          Sale completed. {money(sale.total)} received.{sale.returns.length > 0 ? ` ${money(sale.money.refund_due)} of it is owed back for returns; ${money(sale.money.refunded_for_returns)} has been returned.` : ''}
          {sale.request_record && sale.request_record.outcome === 'PART_SOLD' && sale.request_record.request_status === 'CONFIRMED'
            ? ` Website request #${sale.order_request_id} is not fulfilled yet: ${sale.request_record.kept.length === 1 ? `piece #${sale.request_record.kept[0]} is` : 'the kept pieces are'} still reserved for the customer.`
            : sale.request_record && sale.request_record.outcome === 'FULFILLED' ? ` Website request #${sale.order_request_id} is fulfilled.` : ''}
        </Notice>
      )}
      {status === 'REFUNDED' && <Notice kind="info">Everything on this sale was returned and refunded. {money(m.refunded_for_returns)} went back to the customer, including {money(m.tax_refunded)} sales tax. The original records and receipts are unchanged.</Notice>}
      {status === 'OPEN' && sale.reopened_at && (
        <Notice kind="warning">
          This sale was completed on {sale.sale_date} and is held again because a payment was entered by mistake. It keeps that date and its sales tax.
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
      {toCents(m.owed_back) > 0 && <Notice kind="warning">{money(m.owed_back)} is owed back to the customer.{owner ? '' : ' The owner returns it.'}</Notice>}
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
                    {l.order_request_item_id && l.list_price !== null && l.list_price !== l.unit_price && <small>Website request price; catalogue price {money(l.list_price)}</small>}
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
            {(held || toCents(m.recorded) > 0) && <><dt>Money recorded</dt><dd>{money(m.recorded)}</dd><dt>Money verified</dt><dd>{money(m.verified)}</dd></>}
            {held && !kept && <><dt className="due">Still to collect</dt><dd className="due">{money(m.to_collect)}</dd></>}
            {kept && <><dt>Deposit kept by you</dt><dd>{money(sale.forfeitures.filter((f) => !f.reversal_id).reduce((a, f) => centsToText(toCents(a) + toCents(f.amount)), '0.00'))}</dd></>}
            {kept && <><dt className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>Still to return to the customer</dt><dd className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>{money(m.kept_to_return)}</dd></>}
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
            <ReturnsPanel sale={sale} owner={owner} busy={busy} run={run} reload={async () => { await load(); setHistory(null); }} />
          )}
          {(held || sale.forfeitures.length > 0) && (
            <DepositPanel sale={sale} owner={owner} busy={busy} run={run} reload={async () => { await load(); setHistory(null); }} />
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
                {unsure ? 'Check the unconfirmed payment first.' : toCents(m.to_collect) > 0 ? `${money(m.to_collect)} is still to be collected.` : sale.pending_approvals.length ? 'Waiting for the owner’s decision.' : 'Verify the payments first.'}
              </p>}
            </section>
          )}

          {sale.payments.length > 0 && (
            <section className="pos-card" aria-label="Payments">
              <h2>Payments</h2>
              <ul className="pos-lines">
                {sale.payments.map((p) => <Payment key={p.id} p={p} sale={sale} owner={owner} user={user} busy={busy} act={act} />)}
              </ul>
            </section>
          )}

          {status !== 'DRAFT' && status !== 'COMPLETED' && status !== 'REFUNDED' && !unsure && <SaleReceipts sale={sale} />}

          {(status === 'COMPLETED' || status === 'CANCELLED' || status === 'REFUNDED') && <Link className="pos-button primary wide" to={POS}>New sale</Link>}

          {held && toCents(m.recorded) > toCents(m.forfeited) && (
            <p className="pos-muted pos-hint">To cancel, the money recorded must first be dealt with: the owner uses Return money for money given back to the customer, Keep the deposit if it is being kept, or Void for an entry made by mistake.</p>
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
                  <li key={i}><span>{actionName(h.action)}<small>{h.by} · {when(h.at)}{h.details && h.details.reason ? ` · ${h.details.reason}` : ''}</small></span></li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </PosShell>
  );
}
