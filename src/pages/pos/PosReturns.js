// ARCH-POS-01 (POS-9): returns, refunds and kept deposits on one sale. Owner only. The shop sends refunds by hand
// (cash, Zelle, Chase); this screen records what really happened, once, and never moves money itself.
// Every figure is the server's: a preview before a return is recorded, the sale as the server has it afterwards.
import React, { useEffect, useRef, useState } from 'react';
import { salesAPI } from '../../services/api';
import { Notice, Outcome, money, toCents, centsToText, failure, uncertain, requestIdFor, methodName, methodLabel, dayText } from './posShared';
import { pendingStore, beginAttempt, askAfter, attemptMessage, attemptName, replacedBy } from './pendingMoney';

const METHODS = ['CASH', 'ZELLE', 'CHASE'];
const KINDS = {
  RETURN: 'Return of goods (the pieces come back)',
  ALLOWANCE: 'Price adjustment (no return: the customer keeps the piece)',
  CORRECTION: 'Reverse sale (entry error)',
};
const businessDay = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const businessToday = () => businessDay(Date.now());
const kindWords = { RETURN: 'Return', ALLOWANCE: 'Price adjustment (no return)', CORRECTION: 'Whole sale reversed' };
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

// Which piece a line is. Two sizes, or two pieces of one artwork, carry the same title.
const whichPiece = (l) => (!l || l.line_type === 'DELIVERY' ? ''
  : [l.sku, l.size_label, l.physical_inventory_id ? `piece #${l.physical_inventory_id}` : null, toCents(l.discount_amount) > 0 ? `${money(l.unit_price)} each before discount` : `${money(l.unit_price)} each`].filter(Boolean).join(' · '));

function Preview({ shown, sold }) {
  return (
    <div className="pos-card" aria-label="Refund summary">
      <h3>This comes to</h3>
      <ul className="pos-lines">
        {shown.lines.map((l) => (
          <li key={l.line_id}>
            <div className="pos-line-head">
              <span>{l.title}<small>{whichPiece(sold.find((x) => x.id === l.line_id))}</small><small>{l.quantity === 0 ? 'price refund only: nothing comes back' : `${l.quantity} back${l.is_piece ? ' · the piece goes to inspection' : ''}`} · price {money(l.goods)} · sales tax {money(l.tax)}</small></span>
              <strong>{money(centsToText(toCents(l.goods) + toCents(l.tax)))}</strong>
            </div>
          </li>
        ))}
      </ul>
      <dl className="pos-totals">
        <dt>Price</dt><dd>{money(shown.goods)}</dd>
        <dt>Sales tax with it</dt><dd>{money(shown.tax)}</dd>
        <dt className="total">Refund due to customer</dt><dd className="total">{money(shown.refund_due)}</dd>
      </dl>
    </div>
  );
}

function ReturnForm({ sale, busy, run, reload, say, settle, open, setOpen }) {
  const lines = sale.lines.filter((l) => !l.returned_at);
  const [kind, setKind] = useState('RETURN');
  const [amounts, setAmounts] = useState({});
  const [date, setDate] = useState(businessToday());
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [shown, setShown] = useState(null);
  const [problem, setProblem] = useState(null);
  // Focus follows the button that was pressed: to the form when it opens, back to the button when it is closed.
  const heading = useRef(null);
  const opener = useRef(null);
  const moveTo = useRef(null);
  useEffect(() => {
    moveTo.current?.current?.focus();
    moveTo.current = null;
  }, [open]);
  const show = () => { moveTo.current = heading; setOpen(true); };
  const close = () => {
    moveTo.current = opener;
    setKind('RETURN'); setAmounts({}); setDate(businessToday()); setReason(''); setConfirmed(false); setShown(null); setProblem(null);
    setOpen(false);
  };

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
  if (!open) return <button type="button" ref={opener} className="pos-button wide" onClick={show}>Record a return or correction</button>;
  return (
    <form className="pos-card" aria-label="Record a return or correction" onSubmit={(e) => { e.preventDefault(); if (shown || kind === 'CORRECTION') record(); else look(); }}>
      <h3 ref={heading} tabIndex={-1}>Record a return or correction</h3>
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
                <span>{l.title}{whichPiece(l) && <small id={`return-line-${l.id}`}>{whichPiece(l)}</small>}<small>{l.line_type === 'DELIVERY' ? 'Delivery charge: return it only if it is also being refunded' : `${left(l)} of ${l.quantity} with the customer`}{l.returned_quantity ? ` · ${l.returned_quantity} already back` : ''}</small></span>
              </div>
              <label className="pos-field">{kind === 'ALLOWANCE' ? 'Price to refund, before tax ($)' : `How many come back (up to ${left(l)})`}
                <input type="number" inputMode={kind === 'ALLOWANCE' ? 'decimal' : 'numeric'} min="0" step={kind === 'ALLOWANCE' ? '0.01' : '1'} max={kind === 'ALLOWANCE' ? undefined : left(l)}
                  aria-describedby={whichPiece(l) ? `return-line-${l.id}` : undefined}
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
      {shown && <Preview shown={shown} sold={sale.lines} />}
      {!shown && kind !== 'CORRECTION' && <button type="submit" className="pos-button primary wide" disabled={busy || !ready}>Preview refund</button>}
      {(shown || kind === 'CORRECTION') && (
        <button type="submit" className="pos-button primary wide" disabled={busy || !ready || reason.trim().length < 5}>
          {kind === 'CORRECTION' ? 'Reverse the whole sale' : kind === 'ALLOWANCE' ? 'Record price adjustment' : 'Record the return'}
        </button>
      )}
      {shown && kind !== 'ALLOWANCE' && shown.lines.some((l) => l.is_piece) && <p className="pos-muted">Pieces that come back are held for inspection. They are never offered for sale until the owner has inspected them.</p>}
      {shown && kind !== 'ALLOWANCE' && shown.lines.some((l) => ['MADE_TO_ORDER', 'CUSTOM'].includes(sale.lines.find((x) => x.id === l.line_id)?.line_type))
        && <p className="pos-muted">Made-to-order and custom work is not added to stock when it comes back. If you sell it again, record the new sale, then on the Costs tab under <strong>Returned work sold again?</strong> choose it, so its cost is not counted twice.</p>}
      {shown && kind === 'ALLOWANCE' && <p className="pos-muted">No piece moves and no stock changes: the customer keeps what they bought.</p>}
      <button type="button" className="pos-link" disabled={busy} onClick={close}>Close without recording</button>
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

  const paymentWords = (p) => `${methodLabel(p)}${p.reference ? ` ${p.reference}` : ''} · ${money(p.amount)} paid · ${money(centsToText(remainingOn(sale, p)))} can still go back`;

  return (
    <form className="pos-card" aria-label="Record a refund" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <h3>Record a refund</h3>
      <p>Refund due to customer for the returns above: {money(m.refund_still_owed)}. Record a refund only after you have paid the customer (cash, Zelle or Chase). This action does not send money.</p>
      {payments.length > 1 && (
        <>
          <label className="pos-field">Returned against
            <select value={chosen.id} onChange={(e) => { setPaymentId(e.target.value); setTyped(null); }}>
              {payments.map((p) => <option key={p.id} value={p.id}>{paymentWords(p)}</option>)}
            </select>
          </label>
          {/* A phone cuts the closed list short: the chosen payment is also written out. */}
          <p className="pos-muted">{paymentWords(chosen)}</p>
        </>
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
      <button type="submit" className="pos-button primary wide" disabled={busy || !sent || reason.trim().length < 5 || (another && exception.trim().length < 5)}>Record refund of {money(amount)}</button>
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
const EARLIER = 'An earlier submission was recorded. This entry was not added. Review the list.';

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
  // Kept here, so that the form is still open when an attempt that got no answer turns out not to be recorded.
  const [returning, setReturning] = useState(false);
  useEffect(() => { setReturning(false); }, [sale.returns.length]);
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
          <dt>Refunds due to customer for returns</dt><dd>{money(m.refund_due)}</dd>
          <dt>Money actually returned so far</dt><dd>{money(m.refunded_for_returns)}</dd>
          <dt>Sales tax returned with it</dt><dd>{money(m.tax_refunded)}</dd>
          <dt className={owing ? 'due' : ''}>Refund due to customer</dt><dd className={owing ? 'due' : ''}>{money(m.refund_still_owed)}</dd>
        </dl>
      )}
      {!owner && <p className="pos-muted">Only the owner records returns and refunds. A customer who wants to return something should be told the owner will deal with it.</p>}
      {pending && (
        <Outcome kind="warning" label="Refund not confirmed" lead="Do not send the refund again." watch={pending}>
          <p>We couldn’t confirm whether the refund of {attemptName('refund', pending)} was saved.</p>
          <button type="button" className="pos-button primary wide" disabled={busy} onClick={() => run(async () => { await settle(); await reload(); })}>Check refund status</button>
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
      {owner && may && !pendingReturn && <ReturnForm key={`return-${sale.returns.length}`} sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settleReturn} open={returning} setOpen={setReturning} />}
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
  const refundable = centsToText(money_ - toCents(m.forfeited));
  const history = sale.deposit_terms_history || [];
  const keptNow = live.reduce((a, f) => a + toCents(f.amount), 0);
  return (
    <section className="pos-card" aria-label="Deposit">
      <h2>Deposit</h2>
      {said}
      <p>{terms ? <>The customer was told: <strong>{termsName[terms]}</strong>{sale.deposit_terms_agreed_on ? ` (agreed ${dayText(sale.deposit_terms_agreed_on)})` : ''}. <span className="pos-muted">{sale.deposit_terms_note}{sale.deposit_terms_by ? ` (${sale.deposit_terms_by})` : ''}</span></> : 'No deposit terms are recorded for this sale.'}</p>
      {sale.status === 'OPEN' && !live.length && toCents(refundable) > 0 && sale.keep_needs_agreement && (
        <p>Refund due to the customer if this sale is cancelled: <strong>{money(refundable)}</strong>. Non-refundable terms were not agreed before payment.{(sale.payments || []).some((p) => p.status === 'RECORDED') && ' Unconfirmed payments are not included.'}</p>
      )}
      {history.length > 1 && (
        <ul className="pos-lines" aria-label="What the customer was told, over time">
          {history.map((h, i) => (
            <li key={i}><span>{h.before ? `${termsName[h.before]} → ${termsName[h.after]}` : termsName[h.after]}
              <small>Agreed {dayText(h.agreed_on)} · {h.note}{h.evidence ? ` · Evidence: ${h.evidence}` : ''} · recorded by {h.by}{h.money_held && toCents(h.money_held) > 0 ? ` · ${money(h.money_held)} was already paid` : ''}</small></span></li>
          ))}
        </ul>
      )}
      {live.length > 0 && (
        <dl className="pos-totals" aria-label="Deposit retained">
          <dt>Deposit retained</dt><dd>{money(centsToText(keptNow))}</dd>
          <dt className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>Refund due to customer</dt><dd className={toCents(m.kept_to_return) > 0 ? 'due' : ''}>{money(m.kept_to_return)}</dd>
          <dt>Sale</dt><dd>{sale.status === 'OPEN' ? 'Not cancelled yet: it can only be cancelled' : sale.status === 'CANCELLED' ? 'Cancelled; the pieces were released' : sale.status.toLowerCase()}</dd>
        </dl>
      )}
      {live.length > 0 && sale.status === 'OPEN' && <Notice kind="warning">A deposit was retained, so no more money is taken on this sale and nothing is left to collect. {toCents(m.kept_to_return) > 0 ? `A refund of ${money(m.kept_to_return)} is due to the customer. Return it, or void an entry made by mistake, before the sale can be cancelled. ` : ''}Cancelling the sale releases its pieces.</Notice>}
      {sale.status === 'OPEN' && owner && !live.length && !everPaidInFull && form !== 'keep' && <TermsForm sale={sale} busy={busy} run={run} reload={reload} open={form === 'terms'} setOpen={(on) => setForm(on ? 'terms' : null)} />}
      {forfeitures.map((f) => <Forfeiture key={f.id} f={f} sale={sale} owner={owner} busy={busy} run={run} reload={reload} />)}
      {sale.status === 'OPEN' && everPaidInFull && !paidInFull && terms !== 'NON_REFUNDABLE' && (
        <p className="pos-muted">This sale was paid in full before money was returned, so none of it can be retained: the customer was not told it is non-refundable. Take the balance and complete the sale, or return the rest and cancel it.</p>
      )}
      {sale.status === 'OPEN' && owner && !pending && money_ > 0 && form !== 'terms' && (!everPaidInFull || terms === 'NON_REFUNDABLE') && (
        terms === 'NON_REFUNDABLE' && !everPaidInFull
          ? <KeepForm sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settle} open={form === 'keep'} setOpen={(on) => setForm(on ? 'keep' : null)} />
          : (
            <details className="pos-more">
              <summary>The customer is not going ahead?</summary>
              <p className="pos-muted">{paidInFull ? 'This sale is paid in full. Complete it, or return the money and cancel it. Because the customer was told the money is non-refundable, retaining it is also possible.' : everPaidInFull ? 'This sale was paid in full before money was returned. Because the customer was told the money is non-refundable, retaining what is held is possible.' : 'A partial payment is not by itself a deposit you may retain. To give money back, use Record refund under Payments.'}</p>
              <KeepForm sale={sale} busy={busy} run={run} reload={reload} say={say} settle={settle} open={form === 'keep'} setOpen={(on) => setForm(on ? 'keep' : null)} />
            </details>
          )
      )}
      {sale.status === 'OPEN' && !owner && <p className="pos-muted">Only the owner returns a deposit or retains it.</p>}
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
  // A confirmation belongs to the sale and to what was on the form when it was ticked.
  useEffect(() => setAgreed(false), [sale.entry_count, sale.deposit_terms, terms, note, agreedOn, evidence]);
  if (!open) return <button type="button" className="pos-link" onClick={() => setOpen(true)}>{sale.deposit_terms ? 'Change what the customer was told' : 'Record what the customer was told'}</button>;
  const save = () => run(async () => {
    setProblem(null);
    try { await salesAPI.setDepositTerms(sale.id, { entries_seen: sale.entry_count, terms, note: note.trim(), ...(documented ? { agreed_on: agreedOn, confirm_customer_agreed: agreed } : {}), ...(showEvidence ? { evidence: evidence.trim() } : {}) }); setOpen(false); } catch (e) { setProblem(failure(e)); }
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

// F-03: the form and the record state only what is known about the deposit terms.
const approvingAs = (terms) => ({
  NON_REFUNDABLE: 'The non-refundable terms were recorded after money was paid. I approve retaining this money',
  REFUNDABLE: 'This deposit is recorded as refundable. I approve retaining this money despite those terms',
}[terms] || 'No deposit terms are recorded for this sale. I approve retaining this money');
const retainedBecause = (f) => {
  if (f.terms === 'NON_REFUNDABLE') {
    return f.overrides_terms ? 'non-refundable terms were recorded after payment; retained on the owner’s approval' : 'the customer was told it is non-refundable';
  }
  return f.terms === 'REFUNDABLE' ? 'recorded as refundable; retained on the owner’s approval, despite those terms'
    : 'no deposit terms were recorded; retained on the owner’s approval';
};
// D-1: how the customer agreed to the amount retained.
const agreedBy = { IN_PERSON: 'In person', PHONE: 'Phone', TEXT_MESSAGE: 'Text message', EMAIL: 'Email', SIGNED_NOTE: 'Signed note', OTHER: 'Another way' };

const NO_AGREEMENT = { agreed_on: '', channel: '', amount: '', words: '', evidence_reference: '' };

function KeepForm({ sale, busy, run, reload, say, settle, open, setOpen }) {
  const m = sale.money;
  const available = centsToText(toCents(m.verified) - toCents(m.forfeited));
  const [amount, setAmount] = useState(null);
  const [date, setDate] = useState(businessToday());
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [override, setOverride] = useState(false);
  const [problem, setProblem] = useState(null);
  // D-1: non-refundable terms were not agreed before the money was paid, so the customer's agreement to the amount is recorded.
  const exceptional = sale.keep_needs_agreement !== false;
  const [agreement, setAgreement] = useState(NO_AGREEMENT);
  // What is already retained under the customer's agreement: a further amount needs their agreement to the new total.
  const agreedAlready = (sale.forfeitures || []).filter((f) => !f.reversal_id && f.customer_agreement).reduce((a, f) => a + toCents(f.amount), 0);
  const agreed = (field) => (e) => setAgreement((a) => ({ ...a, [field]: e.target.value }));
  // F-14: what was ticked was ticked about the sale as it then stood. If it has changed, it is read and ticked again.
  useEffect(() => { setOverride(false); setConfirmed(false); }, [sale.entry_count, sale.deposit_terms]);
  if (toCents(available) <= 0) return null;
  if (!open) return <button type="button" className="pos-button wide" onClick={() => setOpen(true)}>Retain the deposit</button>;
  const body = {
    amount: amount ?? available, forfeited_on: date, reason: reason.trim(), confirm: true,
    ...(exceptional && override ? { override_terms: true } : {}),
    ...(exceptional ? { customer_agreement: { ...agreement, words: agreement.words.trim(), evidence_reference: agreement.evidence_reference.trim() } } : {}),
  };
  const keep = () => run(async () => {
    setProblem(null); say(null);
    const attempt = beginAttempt(sale, 'forfeit', { amount: body.amount });
    try {
      await salesAPI.forfeit(sale.id, { client_request_id: attempt.requestId, entries_seen: sale.entry_count, ...body });
      attempt.saved(); setOpen(false);
      // Nothing of one retention is offered again for the next.
      setAgreement(NO_AGREEMENT); setAmount(null); setReason('');
      if (attempt.earlier) say({ text: `Saved: ${attemptName('forfeit', { amount: body.amount })}.${replacedBy('forfeit', attempt, { amount: body.amount })}` });
    } catch (e) {
      const found = failure(e);
      if (uncertain(found)) { attempt.unanswered(); await settle(); setOpen(false); }
      else if (attempt.earlier && found.code === 'IDEMPOTENCY_CONFLICT') { attempt.unanswered(); await settle('An earlier submission was recorded. This entry was not added.'); setOpen(false); }
      else { attempt.refused(); setProblem(found); }
    }
    await reload();
  });
  return (
    <form className="pos-ask" aria-label="Retain the deposit" onSubmit={(e) => { e.preventDefault(); keep(); }}>
      <Notice kind="warning">Retaining a deposit needs your approval and is recorded with your name. It does not change any sales tax by itself: the tax treatment is reviewed afterwards. The sale can then only be cancelled.</Notice>
      <label className="pos-field">Amount retained ($, up to {money(available)})
        <input type="number" inputMode="decimal" min="0.01" step="0.01" required value={amount ?? available} onChange={(e) => setAmount(e.target.value)} />
      </label>
      <label className="pos-field">Date
        <input type="date" required max={businessToday()} value={date} onChange={(e) => setDate(e.target.value)} />
      </label>
      <label className="pos-field">Reason for retaining the deposit
        <input required minLength={5} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      {exceptional && (
        <fieldset className="pos-decision">
          <legend>The customer’s agreement to the amount retained</legend>
          <p className="pos-muted">Needed because non-refundable terms were not agreed before payment. Without it, {money(available)} is due back to the customer if this sale is cancelled.</p>
          <label className="pos-field">Date the customer agreed
            <input type="date" required max={businessToday()} value={agreement.agreed_on} onChange={agreed('agreed_on')} />
          </label>
          <label className="pos-field">How the customer agreed
            <select required value={agreement.channel} onChange={agreed('channel')}>
              <option value="">Choose…</option>
              {Object.entries(agreedBy).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </label>
          {agreedAlready > 0 && <p className="pos-muted">{money(centsToText(agreedAlready))} is already retained with the customer’s agreement. Enter the total they now agree to, including that amount.</p>}
          <label className="pos-field">Amount the customer agreed to ($)
            <input type="number" inputMode="decimal" min="0.01" step="0.01" required value={agreement.amount} onChange={agreed('amount')} />
          </label>
          <label className="pos-field">What the customer said (in their words)
            <input required={!agreement.evidence_reference.trim()} minLength={10} maxLength={1000} value={agreement.words} onChange={agreed('words')} />
          </label>
          <label className="pos-field">Where the evidence is (for example, the date of their email or the name of a saved file)
            <input required={!agreement.words.trim()} minLength={10} maxLength={500} value={agreement.evidence_reference} onChange={agreed('evidence_reference')} />
            <small className="pos-muted">Enter their words, where the evidence is, or both. Your own note that they agreed is not enough by itself.</small>
          </label>
        </fieldset>
      )}
      {exceptional && (
        <label className="pos-check"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> {approvingAs(sale.deposit_terms)}</label>
      )}
      <label className="pos-check"><input type="checkbox" required checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I am retaining this money</label>
      {problem && <Notice>{problem.message}</Notice>}
      <div className="pos-row">
        <button type="submit" className="pos-button primary" disabled={busy || !confirmed || (exceptional && !override)}>Retain {money(amount ?? available)}</button>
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
    <div className="pos-card" aria-label="Deposit retained">
      {f.reversal_id && <Notice kind="info">Reversed: this deposit was retained by mistake ({f.reversal_reason}) · by {f.reversed_by}, {dayText(f.reversed_at)}. The money is held for the customer again. No money moved and no tax was changed. Evidence kept: {f.reversal_evidence}</Notice>}
      <p className={f.reversal_id ? 'pos-void' : ''}><strong>Deposit retained: {money(f.amount)}</strong> on {dayText(f.forfeited_on)} · approved by {f.approved_by}
        {(f.terms === 'NON_REFUNDABLE' || f.overrides_terms) && <small className="pos-muted"> · {retainedBecause(f)}</small>}</p>
      <p className="pos-muted">Reason: {f.reason}</p>
      {f.customer_agreement && (
        <p className="pos-muted">The customer agreed to {money(f.customer_agreement.amount)} on {dayText(f.customer_agreement.agreed_on)} ({agreedBy[f.customer_agreement.channel].toLowerCase()}).
          {f.customer_agreement.words ? ` Their words: “${f.customer_agreement.words}”` : ''}{f.customer_agreement.evidence_reference ? ` Evidence: ${f.customer_agreement.evidence_reference}` : ''}</p>
      )}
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
              <p className="pos-muted">Record what you decided about the tax adjustment now that the deposit is not retained, and the amount of any adjustment you make in your own tax records. This can be done once.</p>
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
        <Reverse label="This deposit was retained by mistake: reverse it" sale={sale} id={f.id} send={salesAPI.reverseForfeiture} busy={busy} run={run} reload={reload} request={request}
          warning="The record that it was retained stays and is marked reversed. The money is held for the customer again: return it, or take the sale on as normal. No money moves and no sales tax is changed; any tax review already recorded stays for you to look at again." />
      )}
    </div>
  );
}
