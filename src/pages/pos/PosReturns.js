// ARCH-POS-01 (POS-9): returns, refunds and kept deposits on one sale. Owner only. The shop sends refunds by hand
// (cash, Zelle, Chase); this screen records what really happened, once, and never moves money itself.
// Every figure is the server's: a preview before a return is recorded, the sale as the server has it afterwards.
import React, { useEffect, useRef, useState } from 'react';
import { salesAPI } from '../../services/api';
import { Notice, Outcome, money, toCents, centsToText, failure, uncertain, requestIdFor, methodName, methodLabel } from './posShared';
import { pendingStore, beginAttempt, askAfter, attemptMessage, attemptName, replacedBy } from './pendingMoney';

const METHODS = ['CASH', 'ZELLE', 'CHASE'];
const KINDS = {
  RETURN: 'Pieces come back',
  ALLOWANCE: 'Price refund only (nothing comes back; the customer keeps the piece)',
  CORRECTION: 'Cancel the whole sale (it was entered wrongly)',
};
const businessDay = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const businessToday = () => businessDay(Date.now());
const dayText = (value) => (value ? new Date(`${String(value).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { dateStyle: 'medium', timeZone: 'UTC' }) : '');
const kindWords = { RETURN: 'Return', ALLOWANCE: 'Price refund only (nothing came back)', CORRECTION: 'Whole sale reversed' };
const unitWords = {
  INSPECTION_REQUIRED: 'waiting for inspection: not for sale',
  INSPECTED: 'inspected: not yet made available',
  DAMAGED: 'marked damaged',
  AVAILABLE: 'made available again by the owner',
  SOLD: 'sold',
};

// Money already returned against each verified payment, so that the form never offers more than the payment holds.
const remainingOn = (sale, p) => toCents(p.amount) - sale.payments
  .filter((x) => x.kind === 'REFUND' && x.status !== 'VOID' && x.refunds_payment_id === p.id).reduce((a, x) => a + toCents(x.amount), 0);

function Preview({ shown }) {
  return (
    <div className="pos-card" aria-label="What this return comes to">
      <h3>This comes to</h3>
      <ul className="pos-lines">
        {shown.lines.map((l) => (
          <li key={l.line_id}>
            <div className="pos-line-head">
              <span>{l.title}<small>{l.quantity === 0 ? 'price refund only: nothing comes back' : `${l.quantity} back${l.is_piece ? ' · the piece goes to inspection' : ''}`} · price {money(l.goods)} · sales tax {money(l.tax)}</small></span>
              <strong>{money(centsToText(toCents(l.goods) + toCents(l.tax)))}</strong>
            </div>
          </li>
        ))}
      </ul>
      <dl className="pos-totals">
        <dt>Price</dt><dd>{money(shown.goods)}</dd>
        <dt>Sales tax with it</dt><dd>{money(shown.tax)}</dd>
        <dt className="total">Refund owed to the customer</dt><dd className="total">{money(shown.refund_due)}</dd>
      </dl>
    </div>
  );
}

function ReturnForm({ sale, busy, run, reload, say, settle }) {
  const lines = sale.lines.filter((l) => !l.returned_at);
  const [kind, setKind] = useState('RETURN');
  const [amounts, setAmounts] = useState({});
  const [date, setDate] = useState(businessToday());
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [shown, setShown] = useState(null);
  const [problem, setProblem] = useState(null);

  const left = (l) => l.quantity - (l.returned_quantity || 0);
  const items = kind === 'CORRECTION' ? [] : lines
    .filter((l) => Number(amounts[l.id]) > 0)
    .map((l) => (kind === 'ALLOWANCE' ? { line_id: l.id, amount: amounts[l.id] } : { line_id: l.id, quantity: Number(amounts[l.id]) }));
  const ready = kind === 'CORRECTION' ? confirmed : items.length > 0;
  const base = { kind, returned_on: date, items };
  const change = (fn) => (e) => { fn(e); setShown(null); setProblem(null); };

  const look = () => run(async () => {
    setProblem(null);
    try { setShown(await salesAPI.previewReturn(sale.id, base)); } catch (e) { setShown(null); setProblem(failure(e)); }
  });
  const record = () => run(async () => {
    setProblem(null); say(null);
    const body = { ...base, reason: reason.trim(), ...(kind === 'CORRECTION' ? { confirm: true } : {}) };
    // Written down before it is sent, so that a reload or a closed browser asks about it.
    const attempt = beginAttempt(sale, 'return', { kind });
    try {
      const after = await salesAPI.recordReturn(sale.id, { client_request_id: attempt.requestId, entries_seen: sale.entry_count, ...body });
      attempt.saved(); setAmounts({}); setShown(null); setReason(''); setConfirmed(false);
      const owed = after?.money?.refund_still_owed;
      const what = kind === 'ALLOWANCE' ? 'Price refund recorded as owed' : kind === 'CORRECTION' ? 'Whole sale reversed' : 'Return recorded';
      await reload();
      say({ mark: stateOf(after), text: `${what}.${owed === undefined ? '' : ` ${money(owed)} is now owed to the customer. No money has moved.`}${replacedBy('return', attempt, { kind })}` });
      return;
    } catch (e) {
      const found = failure(e);
      // Asked and answered beside the list: this form is replaced when the list of returns changes, and would forget.
      if (uncertain(found)) { attempt.unanswered(); await settle(); }
      else if (attempt.earlier && found.code === 'IDEMPOTENCY_CONFLICT') { attempt.unanswered(); await settle(EARLIER); }
      else {
        attempt.refused();
        say({ kind: 'warning', lead: 'Nothing was recorded.', text: `Not recorded: ${attemptName('return', { kind })}. ${found.message}` });
      }
    }
    await reload();
  });

  if (!lines.length) return null;
  return (
    <form className="pos-card" aria-label="Record a return" onSubmit={(e) => { e.preventDefault(); if (shown || kind === 'CORRECTION') record(); else look(); }}>
      <h3>Record a return</h3>
      <p className="pos-muted">{kind === 'ALLOWANCE'
        ? 'This records a refund of part of the price. Nothing comes back: the customer keeps the piece. The refund is owed until the money has really been sent; record the money below afterwards.'
        : 'This records what came back. The money is returned afterwards, below, once it has really been sent.'}</p>
      <div className="pos-methods pos-stack" role="group" aria-label="What is happening">
        {Object.entries(KINDS).map(([key, label]) => (
          <button type="button" key={key} className={`pos-button${kind === key ? ' selected' : ''}`} aria-pressed={kind === key}
            onClick={() => { setKind(key); setAmounts({}); setShown(null); setProblem(null); setConfirmed(false); }}>{label}</button>
        ))}
      </div>
      {kind !== 'CORRECTION' && (
        <ul className="pos-lines">
          {lines.map((l) => (
            <li key={l.id}>
              <div className="pos-line-head">
                <span>{l.title}<small>{l.line_type === 'DELIVERY' ? 'Delivery charge: return it only if it is also being refunded' : `${left(l)} of ${l.quantity} with the customer`}{l.returned_quantity ? ` · ${l.returned_quantity} already back` : ''}</small></span>
              </div>
              <label className="pos-field">{kind === 'ALLOWANCE' ? 'Price to refund, before tax ($)' : `How many come back (up to ${left(l)})`}
                <input type="number" inputMode={kind === 'ALLOWANCE' ? 'decimal' : 'numeric'} min="0" step={kind === 'ALLOWANCE' ? '0.01' : '1'} max={kind === 'ALLOWANCE' ? undefined : left(l)}
                  value={amounts[l.id] || ''} onChange={change((e) => setAmounts({ ...amounts, [l.id]: e.target.value }))} />
              </label>
            </li>
          ))}
        </ul>
      )}
      {kind === 'CORRECTION' && (
        <>
          <p>Every piece still on this sale comes back for inspection and the whole price and sales tax are owed to the customer. Use this only when the sale should not have been made as entered.</p>
          <label className="pos-check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> This sale was entered wrongly and is being reversed as a whole</label>
        </>
      )}
      <div className="pos-row">
        <label className="pos-field">{kind === 'ALLOWANCE' ? 'Date of the price refund' : 'Date it came back'}
          <input type="date" required max={businessToday()} min={sale.sale_date || undefined} value={date} onChange={change((e) => setDate(e.target.value))} />
        </label>
      </div>
      <label className="pos-field">Why (kept in the record; not printed on the receipt)
        <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {problem && <Notice>{problem.message}</Notice>}
      {shown && <Preview shown={shown} />}
      {!shown && kind !== 'CORRECTION' && <button type="submit" className="pos-button primary wide" disabled={busy || !ready}>See what this comes to</button>}
      {(shown || kind === 'CORRECTION') && (
        <button type="submit" className="pos-button primary wide" disabled={busy || !ready || reason.trim().length < 5}>
          {kind === 'CORRECTION' ? 'Reverse the whole sale' : kind === 'ALLOWANCE' ? 'Record the price refund owed' : 'Record the return'}
        </button>
      )}
      {shown && kind !== 'ALLOWANCE' && <p className="pos-muted">Pieces that come back are held for inspection. They are never offered for sale until the owner has inspected them.</p>}
      {shown && kind === 'ALLOWANCE' && <p className="pos-muted">No piece moves and no stock changes: the customer keeps what they bought.</p>}
    </form>
  );
}

function RefundForm({ sale, busy, run, reload, say, settle }) {
  const m = sale.money;
  const payments = sale.payments.filter((p) => p.kind === 'PAYMENT' && p.status === 'VERIFIED' && remainingOn(sale, p) > 0);
  const [paymentId, setPaymentId] = useState('');
  const chosen = payments.find((p) => String(p.id) === String(paymentId)) || payments[0];
  const [method, setMethod] = useState(null);
  const [typed, setTyped] = useState(null);
  const [reference, setReference] = useState('');
  const [date, setDate] = useState(businessToday());
  const [reason, setReason] = useState('');
  const [exception, setException] = useState('');
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState(null);
  if (!chosen) return <Notice kind="warning">{money(m.refund_still_owed)} is owed to the customer, but no verified payment is left to return it against. Tell the owner.</Notice>;

  const way = method || chosen.method;
  const suggested = centsToText(Math.min(toCents(m.refund_still_owed), remainingOn(sale, chosen)));
  const amount = typed ?? suggested;
  const needsReference = way !== 'CASH';
  const another = way !== chosen.method;
  const body = { method: way, amount, reference: needsReference ? reference.trim() : undefined, refunded_date: date, reason: reason.trim(),
    ...(another ? { method_exception: exception.trim() } : {}) };

  const submit = () => run(async () => {
    setProblem(null); say(null);
    const what = `${money(amount)} by ${methodName[way]}`;
    const attempt = beginAttempt(sale, 'refund', { method: way, amount });
    const replaced = replacedBy('refund', attempt, { method: way, amount });
    try {
      const after = await salesAPI.refund(chosen.id, { client_request_id: attempt.requestId, entries_seen: sale.entry_count, ...body });
      attempt.saved(); setTyped(null); setReference(''); setReason(''); setException(''); setSent(false);
      const owed = after?.money?.refund_still_owed;
      await reload();
      if (after.payments.every((p) => sale.payments.some((x) => x.id === p.id))) {
        say({ mark: stateOf(after), kind: 'warning', lead: 'Nothing new was added.', text: `This refund was already on record: ${what}. Check the payments list.` });
        return;
      }
      say({ mark: stateOf(after), text: `Refund recorded and verified: ${what}.${owed === undefined ? '' : ` Still owed to the customer: ${money(owed)}.`}${replaced}` });
      return;
    } catch (e) {
      const found = failure(e);
      // A server error or a lost answer is no proof that nothing was saved: ask the server before anything else is done.
      if (uncertain(found)) { attempt.unanswered(); await settle(); }
      else if (attempt.earlier && found.code === 'IDEMPOTENCY_CONFLICT') { attempt.unanswered(); await settle(EARLIER); }
      else {
        attempt.refused();
        say({ kind: 'warning', lead: 'Nothing was recorded.', text: `Not recorded: ${what}. ${found.message}` });
      }
    }
    await reload();
  });

  return (
    <form className="pos-card" aria-label="Record money returned" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h3>Record the money returned</h3>
      <p>{money(m.refund_still_owed)} is still owed to the customer for the returns above. Send it first (cash, Zelle or Chase), then record what you sent. This screen does not send money.</p>
      {payments.length > 1 && (
        <label className="pos-field">Returned against
          <select value={chosen.id} onChange={(e) => { setPaymentId(e.target.value); setTyped(null); }}>
            {payments.map((p) => <option key={p.id} value={p.id}>{methodLabel(p)}{p.reference ? ` ${p.reference}` : ''} · {money(p.amount)} paid · {money(centsToText(remainingOn(sale, p)))} can still go back</option>)}
          </select>
        </label>
      )}
      <div className="pos-methods" role="group" aria-label="How it was returned">
        {METHODS.map((k) => (
          <button type="button" key={k} className={`pos-button${way === k ? ' selected' : ''}`} aria-pressed={way === k} onClick={() => setMethod(k)}>{methodName[k]}{k === chosen.method ? ' (as it came)' : ''}</button>
        ))}
      </div>
      <div className="pos-row">
        <label className="pos-field">Amount returned ($)
          <input type="number" inputMode="decimal" min="0.01" step="0.01" required value={amount} onChange={(e) => { setTyped(e.target.value); setProblem(null); }} />
        </label>
        <label className="pos-field">Date it was sent
          <input type="date" required max={businessToday()} min={businessDay(chosen.received_at)} value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </div>
      {another && (
        <>
          <Notice kind="warning">This money came in by {methodName[chosen.method]}. It goes back the same way. Returning it another way is your exception, and it is kept in the record with your reason.</Notice>
          <label className="pos-field">Why is it being returned another way?
            <input required minLength={5} maxLength={500} value={exception} onChange={(e) => setException(e.target.value)} />
          </label>
        </>
      )}
      {needsReference && (
        <label className="pos-field">{methodName[way]} reference of the money sent
          <input required maxLength={100} autoCapitalize="characters" value={reference} onChange={(e) => setReference(e.target.value)} />
          <small className="pos-muted">One reference records one real transfer. It can be used again only for another payment of this same sale (a transfer that returned money for both). The same reference on another sale, or twice for one payment, is refused.</small>
        </label>
      )}
      <label className="pos-field">Note about this refund (kept in the record; not printed on the receipt)
        <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label className="pos-check"><input type="checkbox" checked={sent} onChange={(e) => setSent(e.target.checked)} /> I have sent this money to the customer</label>
      {problem && <Notice>{problem.message}</Notice>}
      <button type="submit" className="pos-button primary wide" disabled={busy || !sent || reason.trim().length < 5 || (another && exception.trim().length < 5)}>Record {money(amount)} returned</button>
    </form>
  );
}

// A return or a kept deposit entered by mistake is reversed: the original stays, nothing is deleted, and no money moves.
function Reverse({ label, warning, send, busy, run, reload, sale, id, request }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [problem, setProblem] = useState(null);
  if (!open) return <button type="button" className="pos-link" onClick={() => setOpen(true)}>{label}</button>;
  const body = { reason: reason.trim(), evidence: evidence.trim(), confirm: true };
  const go = () => run(async () => {
    setProblem(null);
    try {
      await send(id, { client_request_id: requestIdFor(request, { id, ...body }), entries_seen: sale.entry_count, ...body });
      request.current = null; setOpen(false);
    } catch (e) { setProblem(failure(e)); }
    await reload();
  });
  return (
    <form className="pos-ask" aria-label={label} onSubmit={(e) => { e.preventDefault(); go(); }}>
      <Notice kind="warning">{warning}</Notice>
      <label className="pos-field">Why was it a mistake?
        <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <label className="pos-field">What shows it was a mistake? (kept in the record)
        <input required minLength={10} maxLength={500} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
      </label>
      <label className="pos-check"><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I confirm this was entered by mistake</label>
      {problem && <Notice>{problem.message}</Notice>}
      <div className="pos-row">
        <button type="submit" className="pos-button primary" disabled={busy || !confirmed || reason.trim().length < 5 || evidence.trim().length < 10}>Reverse it</button>
        <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
      </div>
    </form>
  );
}

function ReturnList({ sale, owner, busy, run, reload }) {
  const request = useRef(null);
  return (
    <ul className="pos-lines" aria-label="Returns recorded">
      {sale.returns.map((r) => (
        <li key={r.id} className={r.reversal_id ? 'pos-void' : ''}>
          <div className="pos-line-head">
            <span>{kindWords[r.kind]} · {dayText(r.returned_on)}
              <small>{r.lines.map((l) => `${l.title}${l.quantity ? ` × ${l.quantity}` : ' (part of the price)'}`).join(', ')}</small>
              <small>Price {money(r.goods_amount)} · sales tax {money(r.tax_amount)} · recorded by {r.created_by}</small>
              <small>Why: {r.reason}</small>
              {!r.reversal_id && r.lines.filter((l) => l.line_type === 'UNIT' && l.quantity > 0).map((l) => (
                <small key={l.sale_line_id}>Piece #{l.physical_inventory_id}: {unitWords[l.unit_status] || l.unit_status}</small>
              ))}
              {r.reversal_id && (
                <>
                  <small>Reversed: entered by mistake ({r.reversal_reason}) · by {r.reversed_by}, {dayText(r.reversed_at)}. It no longer counts, and no money was moved.</small>
                  <small>Evidence kept: {r.reversal_evidence}</small>
                  {r.units_restored && r.units_restored.length > 0 && <small>{r.units_restored.length === 1 ? `Piece #${r.units_restored[0]} is` : `Pieces ${r.units_restored.map((u) => `#${u}`).join(', ')} are`} back on this sale.</small>}
                  {r.units_not_restored && r.units_not_restored.length > 0 && <small>{r.units_not_restored.length === 1 ? `Piece #${r.units_not_restored[0]} was` : `Pieces ${r.units_not_restored.map((u) => `#${u}`).join(', ')} were`} <strong>not</strong> put back: {r.units_not_restored.length === 1 ? 'it has' : 'they have'} been sold again, moved or inspected since. Check where {r.units_not_restored.length === 1 ? 'it is' : 'they are'}.</small>}
                </>
              )}
            </span>
            <strong>{r.reversal_id ? <s>{money(r.refund_due)}</s> : money(r.refund_due)}</strong>
          </div>
          {owner && !r.reversal_id && (sale.status === 'COMPLETED' || (sale.status === 'REFUNDED' && !sale.payments.some((p) => p.kind === 'REFUND' && p.for_return && p.status !== 'VOID'))) && (
            <Reverse label="This return was entered by mistake: reverse it" sale={sale} id={r.id} send={salesAPI.reverseReturn} busy={busy} run={run} reload={reload} request={request}
              warning="The return stays in the record and is marked reversed. Pieces still waiting for inspection exactly as this return left them go back on the sale; a piece that was sold again or moved is left alone and listed. No money is moved. If money was already returned for it, that cannot be undone here: if the refund entry was a mistake and no money was sent, void that refund first." />
          )}
        </li>
      ))}
    </ul>
  );
}

// A retry reached the server after the attempt it replaces had been saved under the same request id.
const EARLIER = 'The earlier attempt had arrived after all, so what you just entered was not recorded. Check the list.';

// The figures a message about a return or a refund speaks of.
const stateOf = (s) => (s?.money ? [s.status, s.money.refund_due, s.money.refunded_for_returns].join('|') : undefined);

/** Returns, and the money that goes back for them. */
export function ReturnsPanel({ sale, owner, busy, run, reload }) {
  const m = sale.money;
  const may = sale.status === 'COMPLETED';
  const anyLive = sale.returns.some((r) => !r.reversal_id);
  const owing = toCents(m.refund_still_owed) > 0;
  const [done, say] = useState(null); // what was just recorded, said beside the forms
  // What was sent and is not yet known to be saved, also after a reload or a closed browser.
  const [pending, setPending] = useState(() => (owner ? pendingStore.read(sale.id, 'refund') : null));
  const [pendingReturn, setPendingReturn] = useState(() => (owner ? pendingStore.read(sale.id, 'return') : null));
  const now = stateOf(sale);
  useEffect(() => {
    say((d) => {
      if (!d || !d.mark) return d;
      if (d.mark === now) return d.seen ? d : { ...d, seen: true };
      return d.seen ? null : d; // not yet read back: keep it
    });
  }, [now, done]);
  const settleSlot = async (slot, ask, keep, note) => {
    say(null);
    try {
      const found = await askAfter(sale.id, slot, ask);
      keep(null);
      if (!found) return;
      say({ mark: stateOf(found.sale), ...attemptMessage(slot, found, note) });
    } catch {
      keep(pendingStore.read(sale.id, slot));
    }
  };
  const settle = (note) => settleSlot('refund', salesAPI.paymentOutcome, setPending, note);
  const settleReturn = (note) => settleSlot('return', salesAPI.returnOutcome, setPendingReturn, note);
  // Anything left unanswered is asked about as soon as the sale is opened.
  useEffect(() => {
    if (!owner) return;
    const ask = async () => {
      if (pendingStore.read(sale.id, 'return')) await settleReturn();
      if (pendingStore.read(sale.id, 'refund')) await settle();
      await reload();
    };
    if (pendingStore.read(sale.id, 'return') || pendingStore.read(sale.id, 'refund')) ask();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!may && !sale.returns.length) return null;
  return (
    <section className="pos-card" aria-label="Returns and refunds">
      <h2>Returns and refunds</h2>
      {sale.returns.length > 0 && <ReturnList sale={sale} owner={owner} busy={busy} run={run} reload={reload} />}
      {sale.returns.length > 0 && (
        <dl className="pos-totals">
          <dt>Refunds owed to the customer for returns</dt><dd>{money(m.refund_due)}</dd>
          <dt>Money actually returned so far</dt><dd>{money(m.refunded_for_returns)}</dd>
          <dt>Sales tax returned with it</dt><dd>{money(m.tax_refunded)}</dd>
          <dt className={owing ? 'due' : ''}>Still to return to the customer</dt><dd className={owing ? 'due' : ''}>{money(m.refund_still_owed)}</dd>
        </dl>
      )}
      {!owner && <p className="pos-muted">Only the owner records returns and refunds. A customer who wants to return something should be told the owner will deal with it.</p>}
      {pending && (
        <Outcome kind="warning" label="Refund not confirmed" lead="Do not send the money again." watch={pending}>
          <p>Not known yet: the refund of {attemptName('refund', pending)} may or may not have been saved.</p>
          <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(async () => { await settle(); await reload(); })}>Check what was recorded</button>
        </Outcome>
      )}
      {pendingReturn && (
        <Outcome kind="warning" label="Return not confirmed" lead="Do not enter it again yet." watch={pendingReturn}>
          <p>Not known yet: {attemptName('return', pendingReturn)} may or may not have been saved.</p>
          <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(async () => { await settleReturn(); await reload(); })}>Check what was recorded</button>
        </Outcome>
      )}
      {done && <Outcome kind={done.kind || 'success'} label="Returns result" lead={done.lead} watch={done}><p>{done.text}</p></Outcome>}
      {owner && owing && !pending && <RefundForm key={sale.entry_count} sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settle} />}
      {owner && may && !pendingReturn && <ReturnForm key={`return-${sale.returns.length}`} sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settleReturn} />}
      {owner && sale.status === 'REFUNDED' && <p className="pos-muted">Everything on this sale has been returned and refunded. The records and the receipts stay as they were.</p>}
      {owner && may && sale.returns.length > 0 && !anyLive && <p className="pos-muted">Every return recorded on this sale has been reversed. Nothing is owed to the customer.</p>}
    </section>
  );
}

/** What the customer was told about a deposit, and the owner's decision to keep one. */
export function DepositPanel({ sale, owner, busy, run, reload }) {
  const [form, setForm] = useState(null); // one deposit form at a time: 'terms' or 'keep'
  const [done, say] = useState(null);
  const [pending, setPending] = useState(() => (owner ? pendingStore.read(sale.id, 'forfeit') : null));
  const settle = async (note) => {
    say(null);
    try {
      const found = await askAfter(sale.id, 'forfeit', salesAPI.returnOutcome);
      setPending(null);
      if (found) say(attemptMessage('forfeit', found, note));
    } catch {
      setPending(pendingStore.read(sale.id, 'forfeit'));
    }
  };
  useEffect(() => {
    if (owner && pendingStore.read(sale.id, 'forfeit')) settle().then(reload);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const m = sale.money;
  const money_ = toCents(m.verified);
  const forfeitures = sale.forfeitures || [];
  // What was sent and is not known to be saved, or what became of it: said whether or not the rest of the panel is shown.
  const said = (
    <>
      {pending && (
        <Outcome kind="warning" label="Deposit not confirmed" lead="Do not enter it again yet." watch={pending}>
          <p>Not known yet: {attemptName('forfeit', pending)} may or may not have been saved.</p>
          <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(async () => { await settle(); await reload(); })}>Check what was recorded</button>
        </Outcome>
      )}
      {done && <Outcome kind={done.kind || 'success'} label="Deposit result" lead={done.lead} watch={done}><p>{done.text}</p></Outcome>}
    </>
  );
  // Paid in full is no longer a part payment waiting on the customer: what was said about it stays visible, without the deposit
  // actions. Once paid in full, returning some of it does not turn the sale back into an ordinary part payment (the server says so).
  const paidInFull = sale.status === 'OPEN' && !forfeitures.some((f) => !f.reversal_id) && money_ > 0 && toCents(m.to_collect) === 0;
  const everPaidInFull = paidInFull || (m.paid_in_full_once === true && !forfeitures.some((f) => !f.reversal_id));
  const nothingToShow = (sale.status !== 'OPEN' && !forfeitures.length)
    || (sale.status === 'OPEN' && money_ <= 0 && !forfeitures.length && !sale.deposit_terms)
    || (sale.status !== 'OPEN' && sale.status !== 'CANCELLED')
    || (paidInFull && !sale.deposit_terms && !forfeitures.length);
  if (nothingToShow) return pending || done ? <section className="pos-card" aria-label="Deposit"><h2>Deposit</h2>{said}</section> : null;
  const terms = sale.deposit_terms;
  const termsName = { REFUNDABLE: 'Refundable', NON_REFUNDABLE: 'Non-refundable' };
  const live = forfeitures.filter((f) => !f.reversal_id);
  const history = sale.deposit_terms_history || [];
  const keptNow = live.reduce((a, f) => a + toCents(f.amount), 0);
  return (
    <section className="pos-card" aria-label="Deposit">
      <h2>Deposit</h2>
      {said}
      <p>{terms ? <>The customer was told: <strong>{termsName[terms]}</strong>{sale.deposit_terms_agreed_on ? ` (agreed ${dayText(sale.deposit_terms_agreed_on)})` : ''}. <span className="pos-muted">{sale.deposit_terms_note}{sale.deposit_terms_by ? ` (${sale.deposit_terms_by})` : ''}</span></> : 'No deposit terms are recorded for this sale.'}</p>
      {history.length > 1 && (
        <ul className="pos-lines" aria-label="What the customer was told, over time">
          {history.map((h, i) => (
            <li key={i}><span>{h.before ? `${termsName[h.before]} → ${termsName[h.after]}` : termsName[h.after]}
              <small>Agreed {dayText(h.agreed_on)} · {h.note}{h.evidence ? ` · Evidence: ${h.evidence}` : ''} · recorded by {h.by}{h.money_held && toCents(h.money_held) > 0 ? ` · ${money(h.money_held)} was already paid` : ''}</small></span></li>
          ))}
        </ul>
      )}
      {live.length > 0 && (
        <dl className="pos-totals" aria-label="Deposit kept">
          <dt>Money kept by you</dt><dd>{money(centsToText(keptNow))}</dd>
          <dt className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>Still to return to the customer</dt><dd className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>{money(m.kept_to_return)}</dd>
          <dt>Sale</dt><dd>{sale.status === 'OPEN' ? 'Not cancelled yet: it can only be cancelled' : sale.status === 'CANCELLED' ? 'Cancelled; the pieces were released' : sale.status.toLowerCase()}</dd>
        </dl>
      )}
      {live.length > 0 && sale.status === 'OPEN' && <Notice kind="warning">A deposit was kept, so no more money is taken on this sale and nothing is left to collect. {toCents(m.kept_to_return) > 0 ? `${money(m.kept_to_return)} of the money held is still to be returned or voided before the sale can be cancelled. ` : ''}Cancelling the sale releases its pieces.</Notice>}
      {sale.status === 'OPEN' && owner && !live.length && !everPaidInFull && form !== 'keep' && <TermsForm sale={sale} busy={busy} run={run} reload={reload} open={form === 'terms'} setOpen={(on) => setForm(on ? 'terms' : null)} />}
      {forfeitures.map((f) => <Forfeiture key={f.id} f={f} sale={sale} owner={owner} busy={busy} run={run} reload={reload} />)}
      {sale.status === 'OPEN' && everPaidInFull && !paidInFull && terms !== 'NON_REFUNDABLE' && (
        <p className="pos-muted">This sale was paid in full before money was returned, so none of it can be kept: the customer was not told it is non-refundable. Take the balance and complete the sale, or return the rest and cancel it.</p>
      )}
      {sale.status === 'OPEN' && owner && !pending && money_ > 0 && form !== 'terms' && (!everPaidInFull || terms === 'NON_REFUNDABLE') && (
        terms === 'NON_REFUNDABLE' && !everPaidInFull
          ? <KeepForm sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settle} open={form === 'keep'} setOpen={(on) => setForm(on ? 'keep' : null)} />
          : (
            <details className="pos-more">
              <summary>The customer is not going ahead?</summary>
              <p className="pos-muted">{paidInFull ? 'This sale is paid in full. Complete it, or return the money and cancel it. Because the customer was told the money is non-refundable, keeping it is also possible.' : everPaidInFull ? 'This sale was paid in full before money was returned. Because the customer was told the money is non-refundable, keeping what is held is possible.' : 'A part payment is not by itself a deposit you may keep. Return money is under Payments.'}</p>
              <KeepForm sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settle} open={form === 'keep'} setOpen={(on) => setForm(on ? 'keep' : null)} />
            </details>
          )
      )}
      {sale.status === 'OPEN' && !owner && <p className="pos-muted">Only the owner returns a deposit or keeps it.</p>}
    </section>
  );
}

function TermsForm({ sale, busy, run, reload, open, setOpen }) {
  const [terms, setTerms] = useState(sale.deposit_terms || 'REFUNDABLE');
  const [note, setNote] = useState('');
  const [agreedOn, setAgreedOn] = useState(businessToday());
  const [agreed, setAgreed] = useState(false);
  const [evidence, setEvidence] = useState('');
  const [problem, setProblem] = useState(null);
  // As the server counts it: an entry voided with only a reason was still money entered.
  const paid = sale.money.money_entered === true;
  const documented = !!sale.deposit_terms || paid;
  // Money already paid becomes non-refundable only with what shows the customer agreed.
  const showEvidence = paid && terms === 'NON_REFUNDABLE';
  const toNon = sale.deposit_terms === 'REFUNDABLE' && terms === 'NON_REFUNDABLE';
  if (!open) return <button type="button" className="pos-link" onClick={() => setOpen(true)}>{sale.deposit_terms ? 'Change what the customer was told' : 'Record what the customer was told'}</button>;
  const save = () => run(async () => {
    setProblem(null);
    try { await salesAPI.setDepositTerms(sale.id, { terms, note: note.trim(), ...(documented ? { agreed_on: agreedOn, confirm_customer_agreed: agreed } : {}), ...(showEvidence ? { evidence: evidence.trim() } : {}) }); setOpen(false); } catch (e) { setProblem(failure(e)); }
    await reload();
  });
  return (
    <form className="pos-ask" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div className="pos-methods" role="group" aria-label="What the customer was told">
        {Object.entries({ REFUNDABLE: 'Refundable', NON_REFUNDABLE: 'Non-refundable' }).map(([k, label]) => (
          <button type="button" key={k} className={`pos-button${terms === k ? ' selected' : ''}`} aria-pressed={terms === k} onClick={() => setTerms(k)}>{label}</button>
        ))}
      </div>
      {documented && (
        <Notice kind="warning">{sale.deposit_terms
          ? 'The customer was already told these terms. A change needs the customer’s agreement: the day they agreed, a new note of what was agreed and how, and your confirmation.'
          : 'Money was already entered on this sale. Recording what the customer was told now needs the day they agreed, a note of what was agreed, and your confirmation.'}
          {toNon && ' Do not make a refundable deposit non-refundable unless the customer agreed to it.'}</Notice>
      )}
      <label className="pos-field">{documented ? 'What did the customer agree to, and how was it agreed?' : 'What was the customer told, and when?'}
        <input required maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      {documented && (
        <>
          <label className="pos-field">Day the customer agreed
            <input type="date" required max={businessToday()} value={agreedOn} onChange={(e) => setAgreedOn(e.target.value)} />
          </label>
          {showEvidence && (
            <label className="pos-field">What shows the customer agreed? (for example, their message or signed note)
              <input required minLength={10} maxLength={1000} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
            </label>
          )}
          <label className="pos-check"><input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} /> The customer agreed to this</label>
        </>
      )}
      {problem && <Notice>{problem.message}</Notice>}
      <div className="pos-row">
        <button type="submit" className="pos-button primary" disabled={busy || (documented && !agreed)}>Save</button>
        <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
      </div>
    </form>
  );
}

function KeepForm({ sale, busy, run, reload, say, settle, open, setOpen }) {
  const m = sale.money;
  const available = centsToText(toCents(m.verified) - toCents(m.forfeited));
  const [amount, setAmount] = useState(null);
  const [date, setDate] = useState(businessToday());
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [override, setOverride] = useState(false);
  const [problem, setProblem] = useState(null);
  // Terms recorded after the money was paid: only the server knows, and says so; the owner's own decision is then asked for.
  const [late, setLate] = useState(false);
  const [evidence, setEvidence] = useState('');
  const exceptional = sale.deposit_terms !== 'NON_REFUNDABLE' || late;
  // Agreed after payment: the customer's agreement and what shows it are asked for here where they are not on record.
  const agreement = (sale.deposit_terms_history || []).slice(-1)[0];
  const needEvidence = late && !agreement?.evidence;
  // Nothing says the money is non-refundable: the decision to keep it needs what supports it.
  const untold = sale.deposit_terms !== 'NON_REFUNDABLE';
  const needAgreed = late && agreement?.confirmed !== 'true';
  const [customerAgreed, setCustomerAgreed] = useState(false);
  if (toCents(available) <= 0) return null;
  if (!open) return <button type="button" className="pos-button wide" onClick={() => setOpen(true)}>Keep the deposit</button>;
  const body = { amount: amount ?? available, forfeited_on: date, reason: reason.trim(), confirm: true, ...(exceptional && override ? { override_terms: true } : {}), ...(needEvidence || untold ? { evidence: evidence.trim() } : {}), ...(needAgreed ? { confirm_customer_agreed: customerAgreed } : {}) };
  const keep = () => run(async () => {
    setProblem(null); say(null);
    const attempt = beginAttempt(sale, 'forfeit', { amount: body.amount });
    try {
      await salesAPI.forfeit(sale.id, { client_request_id: attempt.requestId, entries_seen: sale.entry_count, ...body });
      attempt.saved(); setOpen(false);
      if (attempt.earlier) say({ text: `Saved: ${attemptName('forfeit', { amount: body.amount })}.${replacedBy('forfeit', attempt, { amount: body.amount })}` });
    } catch (e) {
      const found = failure(e);
      if (uncertain(found)) { attempt.unanswered(); await settle(); setOpen(false); }
      else if (attempt.earlier && found.code === 'IDEMPOTENCY_CONFLICT') { attempt.unanswered(); await settle('The earlier attempt had arrived after all, so what you just entered was not recorded.'); setOpen(false); }
      else { attempt.refused(); if (found.code === 'TERMS_NOT_NON_REFUNDABLE' || found.code === 'AGREEMENT_EVIDENCE_REQUIRED' || found.code === 'AGREEMENT_REQUIRED') setLate(sale.deposit_terms === 'NON_REFUNDABLE'); setProblem(found); }
    }
    await reload();
  });
  return (
    <form className="pos-ask" aria-label="Keep the deposit" onSubmit={(e) => { e.preventDefault(); keep(); }}>
      <Notice kind="warning">Keeping a deposit is the owner’s decision and is recorded with your name. It does not change any sales tax by itself: the tax treatment is reviewed afterwards. The sale can then only be cancelled.</Notice>
      <label className="pos-field">Amount kept ($, up to {money(available)})
        <input type="number" inputMode="decimal" min="0.01" step="0.01" required value={amount ?? available} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label className="pos-field">Date
        <input type="date" required max={businessToday()} value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label className="pos-field">Why it is being kept
        <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {exceptional && (
        <label className="pos-check"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> {late ? 'The terms were recorded after the money was paid; I am keeping it as my own decision' : 'The customer was not told this deposit is non-refundable; I am keeping it as my own decision'}</label>
      )}
      {needEvidence && (
        <label className="pos-field">What shows the customer agreed? (for example, their message or signed note)
          <input required minLength={10} maxLength={1000} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
        </label>
      )}
      {untold && (
        <label className="pos-field">What supports keeping it? (for example, the customer’s message, a signed note, or your dated note of the conversation)
          <input required minLength={10} maxLength={1000} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
          <small className="pos-muted">Needed because nothing here says the customer was told this money is non-refundable. It is kept in the record with your reason.</small>
        </label>
      )}
      {needAgreed && (
        <label className="pos-check"><input type="checkbox" required checked={customerAgreed} onChange={(e) => setCustomerAgreed(e.target.checked)} /> The customer agreed to this</label>
      )}
      <label className="pos-check"><input type="checkbox" required checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I am keeping this money</label>
      {problem && <Notice>{problem.message}</Notice>}
      <div className="pos-row">
        <button type="submit" className="pos-button primary" disabled={busy || !confirmed || (exceptional && !override)}>Keep {money(amount ?? available)}</button>
        <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
      </div>
    </form>
  );
}

function Forfeiture({ f, sale, owner, busy, run, reload }) {
  const request = useRef(null);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [adjustment, setAdjustment] = useState('');
  const [problem, setProblem] = useState(null);
  const save = () => run(async () => {
    setProblem(null);
    try {
      const body = { note: note.trim(), ...(adjustment !== '' ? { tax_adjustment: adjustment } : {}) };
      await (f.reversal_id ? salesAPI.reviewReversalTax(f.reversal_id, body) : salesAPI.reviewForfeitureTax(f.id, body));
      setOpen(false);
    } catch (e) { setProblem(failure(e)); }
    await reload();
  });
  return (
    <div className="pos-card" aria-label="Deposit kept">
      {f.reversal_id && <Notice kind="info">Reversed: this deposit was kept by mistake ({f.reversal_reason}) · by {f.reversed_by}, {dayText(f.reversed_at)}. The money is held for the customer again. No money moved and no tax was changed. Evidence kept: {f.reversal_evidence}</Notice>}
      <p className={f.reversal_id ? 'pos-void' : ''}><strong>{money(f.amount)} kept</strong> on {dayText(f.forfeited_on)} · approved by {f.approved_by}
        {(f.terms === 'NON_REFUNDABLE' || f.overrides_terms) && <small className="pos-muted"> · {f.terms === 'NON_REFUNDABLE' ? 'the customer was told it is non-refundable' : 'kept as the owner’s own decision, not as agreed with the customer'}</small>}</p>
      <p className="pos-muted">Why: {f.reason}</p>
      {f.reversal_id && f.tax_review === 'PENDING' ? null : f.tax_review === 'PENDING' ? (
        <>
          <Notice kind="warning">Sales tax on this money has <strong>not been reviewed</strong>. Nothing was changed automatically.</Notice>
          {owner && !open && <button type="button" className="pos-link" onClick={() => setOpen(true)}>Record the tax review</button>}
          {owner && open && (
            <form className="pos-ask" onSubmit={(e) => { e.preventDefault(); save(); }}>
              <p className="pos-muted">Record what you decided about the sales tax on this money, and the amount of any adjustment you make in your own tax records. This can be done once.</p>
              <label className="pos-field">What was decided
                <input required minLength={5} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <label className="pos-field">Tax adjustment you are making ($, optional)
                <input type="number" inputMode="decimal" step="0.01" value={adjustment} onChange={(e) => setAdjustment(e.target.value)} />
              </label>
              {problem && <Notice>{problem.message}</Notice>}
              <div className="pos-row">
                <button type="submit" className="pos-button primary" disabled={busy}>Save the review</button>
                <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
              </div>
            </form>
          )}
        </>
      ) : <p className="pos-muted">Tax reviewed by {f.tax_reviewed_by}: {f.tax_review_note}{f.tax_adjustment ? ` · adjustment ${money(f.tax_adjustment)}` : ''}</p>}
      {f.tax_adjustment_review === 'PENDING' && (
        <>
          <Notice kind="warning">A tax review had been recorded for this money, and the deposit has now been reversed. <strong>The tax adjustment needs your review again.</strong> Nothing was changed automatically; the earlier review stays on record.</Notice>
          {owner && !open && <button type="button" className="pos-link" onClick={() => setOpen(true)}>Record the tax review of the reversal</button>}
          {owner && open && (
            <form className="pos-ask" onSubmit={(e) => { e.preventDefault(); save(); }}>
              <p className="pos-muted">Record what you decided about the tax adjustment now that the deposit is not kept, and the amount of any adjustment you make in your own tax records. This can be done once.</p>
              <label className="pos-field">What was decided
                <input required minLength={5} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <label className="pos-field">Tax adjustment you are making ($, optional)
                <input type="number" inputMode="decimal" step="0.01" value={adjustment} onChange={(e) => setAdjustment(e.target.value)} />
              </label>
              {problem && <Notice>{problem.message}</Notice>}
              <div className="pos-row">
                <button type="submit" className="pos-button primary" disabled={busy}>Save the review</button>
                <button type="button" className="pos-link" onClick={() => setOpen(false)}>Back</button>
              </div>
            </form>
          )}
        </>
      )}
      {f.tax_adjustment_review === 'REVIEWED' && <p className="pos-muted">Tax adjustment after the reversal reviewed by {f.reversal_tax_reviewed_by}: {f.reversal_tax_note}{f.reversal_tax_adjustment ? ` · adjustment ${money(f.reversal_tax_adjustment)}` : ''}</p>}
      {owner && !f.reversal_id && (sale.status === 'OPEN' || sale.status === 'CANCELLED') && (
        <Reverse label="This deposit was kept by mistake: reverse it" sale={sale} id={f.id} send={salesAPI.reverseForfeiture} busy={busy} run={run} reload={reload} request={request}
          warning="The record that it was kept stays and is marked reversed. The money is held for the customer again: return it, or take the sale on as normal. No money moves and no sales tax is changed; any tax review already recorded stays for you to look at again." />
      )}
    </div>
  );
}
