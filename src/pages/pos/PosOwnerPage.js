// ARCH-POS-01 (POS-6): the owner's decisions: possible duplicate payments, held sales whose tax rate changed, and the
// processing-fee rates used for estimates.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { salesAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import Comparison from './Comparison';
import { POS, PosShell, Notice, Outcome, recordingInto, money, toCents, failure, useAction, useRequireSeller, methodName, methodLabel, chaseChannelName, dayText } from './posShared';
import { businessDateTime } from '../../utils/businessTime';

const when = businessDateTime;
const noRate = { method: 'CHASE', chase_channel: '', percent: '', fixed_amount: '', effective_from: '', source_note: '' };

function Duplicate({ r, busy, act }) {
  const [note, setNote] = useState('');
  const [excess, setExcess] = useState(false);
  return (
    <li className="pos-card">
      <div className="pos-line-head">
        <span><Link to={`${POS}/sales/${r.sale_id}`}>Sale #{r.sale_id}</Link> · total {money(r.sale_total)}{r.customer_name ? ` · ${r.customer_name}` : ''}
          <small>Asked by {r.requested_by}, {when(r.requested_at)}</small></span>
        <strong>{money(r.amount)}</strong>
      </div>
      <p>Second payment? {methodName[r.method]}{r.reference ? `, reference ${r.reference}` : ', no reference'}. Evidence: “{r.evidence}”</p>
      <p className="pos-muted">Looks like:</p>
      <ul>
        {r.matched.map((e) => <li key={e.id}>{money(e.amount)} {methodName[e.method]}{e.reference ? ` ${e.reference}` : ''}, {e.status === 'RECORDED' ? 'not verified' : e.status.toLowerCase()}, by {e.created_by}, {when(e.received_at)}</li>)}
        {r.matches.filter((x) => x.source === 'request').map((x) => <li key={`request-${x.id}`}>another request waiting for you</li>)}
      </ul>
      <label className="pos-field">Your note (required)<input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} /></label>
      <label className="pos-check"><input type="checkbox" checked={excess} onChange={(e) => setExcess(e.target.checked)} /> If it is more than is still due, record the rest as owed to the customer</label>
      <div className="pos-row">
        <button type="button" className="pos-button primary" disabled={busy || !note.trim()}
          onClick={() => act(() => salesAPI.approveDuplicate(r.id, { note, record_excess_as_overpayment: excess }), 'Approved and recorded.', 'duplicates')}>Approve: record it</button>
        <button type="button" className="pos-button" disabled={busy || !note.trim()}
          onClick={() => act(() => salesAPI.rejectDuplicate(r.id, { note }), 'Rejected. Nothing was recorded.', 'duplicates')}>Reject</button>
      </div>
    </li>
  );
}

function Changed({ sale, busy, act, run, setError }) {
  const [preview, setPreview] = useState(null);
  const [reason, setReason] = useState('');
  return (
    <li className="pos-card">
      <div className="pos-line-head">
        <span><Link to={`${POS}/sales/${sale.id}`}>Sale #{sale.id}</Link>{sale.customer_name ? ` · ${sale.customer_name}` : ''}
          <small>Held by {sale.created_by} · collected {money(sale.money.recorded)}</small></span>
        <strong>{money(sale.total)}</strong>
      </div>
      {!preview
        ? (
          <button type="button" className="pos-button" disabled={busy} onClick={() => run(async () => {
            try { setPreview(await salesAPI.reprice(sale.id, { preview: true })); } catch (e) { setError(failure(e).message); }
          })}>Compare held and today’s rate</button>
        )
        : (
          <>
            <Comparison preview={preview} />
            {!preview.below_collected && (
              <>
                <label className="pos-field">Reason<input value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></label>
                <button type="button" className="pos-button primary" disabled={busy || !reason.trim()}
                  onClick={() => act(() => salesAPI.reprice(sale.id, { reason }), `Today’s rate applied to sale #${sale.id}.`, 'changed')}>Apply today’s rate</button>
              </>
            )}
            <p className="pos-muted">To keep the held rate instead, open the sale and complete it at the held rate.</p>
          </>
        )}
    </li>
  );
}

// Returned pieces wait here until they have been inspected; the refund report lists money returned, returns and deposits kept.
const pieceState = { INSPECTION_REQUIRED: 'Waiting for inspection', INSPECTED: 'Inspected, not made available', DAMAGED: 'Marked damaged' };
function ReturnedPieces({ pieces }) {
  return (
    <>
      <h2>Returned pieces{pieces && pieces.length ? ` (${pieces.length})` : ''}</h2>
      <p className="pos-muted">A returned piece is never offered for sale until you have inspected it and made it available in the physical inventory.</p>
      {pieces && !pieces.length && <p className="pos-muted">None waiting.</p>}
      <ul className="pos-sales">
        {(pieces || []).map((p) => (
          <li key={p.id} className="pos-card">
            <div className="pos-line-head">
              <span>Piece #{p.id} · {p.title}<small>{pieceState[p.status] || p.status} · came back from <Link to={`${POS}/sales/${p.sale_id}`}>sale #{p.sale_id}</Link>, {when(p.returned_at)}</small></span>
              <Link className="pos-button" to="/ckk-secure-admin/physical-inventory">Inspect</Link>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

export function RefundReport() {
  const [from, setFrom] = useState(() => `${businessToday().slice(0, 7)}-01`); // the business’s month, as "To" is
  const [to, setTo] = useState(() => businessToday());
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [busy, run] = useAction();
  const show = (e) => {
    if (e) e.preventDefault();
    return run(async () => {
      setError(null);
      try { setReport(await salesAPI.refundReport({ from, to })); } catch (err) { setReport(null); setError(failure(err).message); }
    });
  };
  return (
    <section aria-label="Refunds report">
      <h2>Refunds and returns report</h2>
      <p className="pos-muted">Refunds paid, by the day each was sent, with the sales tax in it. A voided refund was not paid. It is not counted in any total, and is listed below for the date it was recorded for and the date it was voided. Returns and retained deposits that were reversed are marked and no longer count.</p>
      <form data-filter className="pos-row" onSubmit={show}>
        <label className="pos-field">From<input type="date" required value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="pos-field">To<input type="date" required value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button type="submit" className="pos-button" disabled={busy}>Show</button>
      </form>
      <Notice>{error}</Notice>
      {report && (
        <>
          <dl className="pos-totals">
            <dt>Refunds paid</dt><dd>{money(report.totals.refunded)}</dd>
            <dt>of which sales tax</dt><dd>{money(report.totals.tax_refunded)}</dd>
            <dt>of which price</dt><dd>{money(report.totals.goods_refunded)}</dd>
            {Object.entries(report.totals.by_method).map(([k, v]) => <React.Fragment key={k}><dt>{methodName[k] || k}</dt><dd>{money(v)}</dd></React.Fragment>)}
            <dt>Deposits retained (not reversed)</dt><dd>{money(report.totals.kept)}</dd>
          </dl>
          {report.totals.voided_from_period > 0 && (
            <Notice kind="warning">
              {report.totals.voided_from_period === 1
                ? `A refund of ${money(report.totals.voided_from_period_amount)} recorded for these dates was voided later because no money moved. It is not in the totals. A total you saw before it was voided may have included it.`
                : `${report.totals.voided_from_period} refunds totalling ${money(report.totals.voided_from_period_amount)} recorded for these dates were voided later because no money moved. They are not in the totals. A total you saw before they were voided may have included them.`}
            </Notice>
          )}
          <h3>Bank matching</h3>
          <dl className="pos-totals" aria-label="Bank matching">
            <dt>Cash refunds (no bank transaction expected)</dt><dd>{report.totals.cash_refunds}</dd>
            <dt>Zelle and Chase refunds (the bank should show them)</dt><dd>{report.totals.bank_expected}</dd>
            <dt>of which matched to a bank transaction</dt><dd>{report.totals.matched_to_bank}</dd>
            <dt className={report.totals.unmatched_to_bank > 0 ? 'due' : ''}>of which not yet matched</dt><dd className={report.totals.unmatched_to_bank > 0 ? 'due' : ''}>{report.totals.unmatched_to_bank}</dd>
            {report.totals.other_method_refunds > 0 && <><dt>Returned another way than the money came (owner’s exception)</dt><dd>{report.totals.other_method_refunds}</dd></>}
          </dl>
          <h3>Net of refunds, for these dates</h3>
          <dl className="pos-totals" aria-label="Net of refunds">
            <dt>Money received (verified)</dt><dd>{money(report.net.money_received)}</dd>
            <dt>Refunds paid</dt><dd>−{money(report.net.money_returned)}</dd>
            <dt className="total">Net receipts</dt><dd className="total">{money(report.net.net_money)}</dd>
            <dt>Sales completed</dt><dd>{report.net.sales} · {money(report.net.sales_total)}</dd>
            <dt>Sales tax charged</dt><dd>{money(report.net.sales_tax_charged)}</dd>
            <dt>Sales tax returned with refunds</dt><dd>−{money(report.net.sales_tax_refunded)}</dd>
            <dt className="total">Net sales tax charged</dt><dd className="total">{money(report.net.net_sales_tax)}</dd>
          </dl>
          <p className="pos-muted">These are the shop’s own records of the dates chosen, not a tax return. The basis on which sales tax is reported, and the tax on deposits that are retained, are still to be confirmed with the Georgia Department of Revenue.</p>
          {report.totals.tax_reviews_pending > 0 && <Notice kind="warning">{report.totals.tax_reviews_pending} retained {report.totals.tax_reviews_pending === 1 ? 'deposit has' : 'deposits have'} no sales tax review yet.</Notice>}
          {report.reopened_sales.some((x) => x.status !== 'COMPLETED' && x.status !== 'REFUNDED') && (
            <Notice kind="warning">
              Sales dated in these days that were reopened and are not completed again, so they are not in the figures above:{' '}
              {report.reopened_sales.filter((x) => x.status !== 'COMPLETED' && x.status !== 'REFUNDED').map((x) => `#${x.sale_id} (${dayText(x.sale_date)}, ${money(x.total)}, tax ${money(x.tax_total)}, ${x.status === 'CANCELLED' ? 'cancelled' : 'held'})`).join('; ')}.
            </Notice>
          )}
          {report.totals.tax_adjustment_reviews_pending > 0 && <Notice kind="warning">{report.totals.tax_adjustment_reviews_pending} reversed {report.totals.tax_adjustment_reviews_pending === 1 ? 'deposit needs its' : 'deposits need their'} tax adjustment reviewed again.</Notice>}
          {(report.totals.returns_reversed > 0 || report.totals.kept_reversed > 0) && <p className="pos-muted">Reversed in these dates: {report.totals.returns_reversed} {report.totals.returns_reversed === 1 ? 'return' : 'returns'}, {report.totals.kept_reversed} kept {report.totals.kept_reversed === 1 ? 'deposit' : 'deposits'}. No money moved with a reversal.</p>}
          <ul className="pos-sales">
            {report.refunds.map((r) => (
              <li key={r.id} className="pos-card">
                <div className="pos-line-head">
                  <span>{dayText(r.refunded_on)} · <Link to={`${POS}/sales/${r.sale_id}`}>Sale #{r.sale_id}</Link>{r.customer_name ? ` · ${r.customer_name}` : ''}
                    <small>{[methodName[r.method], r.reference, r.for_return ? 'goods returned' : r.against === 'OVERPAYMENT' ? 'overpayment' : 'deposit', r.receipt_number, `sales tax ${money(r.tax)}`].filter(Boolean).join(' · ')}{r.bank_expected ? (r.bank_matched ? ' · matched to the bank' : ' · not yet matched to the bank') : ' · cash'}{r.method_exception ? ' · returned another way: owner’s exception' : ''}</small>
                    <small>{r.reason}</small></span>
                  <strong>{money(r.amount)}</strong>
                </div>
              </li>
            ))}
            {report.voided_refunds.map((v) => (
              <li key={`void-${v.id}`} className="pos-card pos-void">
                <div className="pos-line-head">
                  <span>Voided refund · <Link to={`${POS}/sales/${v.sale_id}`}>Sale #{v.sale_id}</Link> · no money moved
                    <small>Recorded for {dayText(v.refunded_on)} · voided {dayText(v.voided_on)}</small>
                    <small>{[methodName[v.method], v.reference, v.receipt_number ? `receipt ${v.receipt_number} kept, not for the customer` : null].filter(Boolean).join(' · ')}</small>
                    <small>Refund reason: {v.refund_reason || 'not recorded'} · recorded by {v.created_by}</small>
                    <small>Voided by {v.voided_by}: {v.reason} · evidence: {v.evidence}</small></span>
                  <strong><s>{money(v.amount)}</s></strong>
                </div>
              </li>
            ))}
            {report.kept.map((k) => (
              <li key={`kept-${k.id}`} className={`pos-card${k.reversed ? ' pos-void' : ''}`}>
                <div className="pos-line-head">
                  <span>{dayText(k.forfeited_on)} · <Link to={`${POS}/sales/${k.sale_id}`}>Sale #{k.sale_id}</Link> · deposit retained{k.reversed ? ' · reversed' : ''}
                    <small>{k.reason} · approved by {k.approved_by} · tax review {k.tax_review === 'PENDING' ? 'not done' : 'done'}{k.tax_adjustment_review === 'PENDING' ? ' · reversed: tax adjustment to be reviewed again' : ''}</small></span>
                  <strong>{money(k.amount)}</strong>
                </div>
              </li>
            ))}
          </ul>
          {!report.refunds.length && !report.kept.length && !report.voided_refunds.length && <p className="pos-muted">No money was returned or retained in these dates.</p>}
        </>
      )}
    </section>
  );
}

// The owner's decision that sales are recorded here. Permanent: from then on a US website request is fulfilled only through a sale.
function Activation({ state, busy, act, said }) {
  const [note, setNote] = useState('');
  const [sure, setSure] = useState(false);
  if (!state) return null;
  const into = recordingInto();
  const where = <Notice kind={into.live ? 'error' : 'warning'}><strong>{into.text}</strong> Server: {into.host}</Notice>;
  if (state.active) {
    return (
      <section className="pos-card" aria-label="Point of Sale activation">
        <h2>Point of Sale is active</h2>
        {where}
        {said}
        <p>Turned on by {state.activated_by}, {when(state.activated_at)}: “{state.note}”.</p>
        <p className="pos-muted">US website requests are fulfilled only by recording their sale. Requests quoted for another country keep the older way. This cannot be switched off.</p>
      </section>
    );
  }
  return (
    <section className="pos-card" aria-label="Point of Sale activation">
      <h2>Point of Sale is not active yet</h2>
      {where}
      <p>Until you turn it on, website requests are fulfilled the older way, without a sale. Turn it on when you are ready to write every US sale and payment down here.</p>
      <p>Once on, a confirmed US website request can be fulfilled only by recording its sale.</p>
      {!state.tax_ready && <Notice kind="warning">First set up a sales location with a tax rate in force today.</Notice>}
      <p><Link className="pos-link" to="/ckk-secure-admin/sales-tax">Set up sales tax locations and rates</Link></p>
      <p className="pos-muted">{state.open_us_requests === 0 ? 'No confirmed US request is open.'
        : `${state.open_us_requests} confirmed US ${state.open_us_requests === 1 ? 'request is still open. It' : 'requests are still open. Each'} will need its sale recorded (or a past sale entered) once this is on.`}</p>
      <label className="pos-field">What you checked before turning it on
        <input value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} placeholder="For example: tax rates and payment methods verified" />
      </label>
      <label className="pos-check"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> I understand this cannot be switched off</label>
      <button type="button" className="pos-button primary" disabled={busy || !state.tax_ready || !sure || note.trim().length < 10}
        onClick={() => act(() => salesAPI.activate({ confirm: true, note: note.trim() }), 'Point of Sale activated. It cannot be switched off.', 'activation')}>Activate Point of Sale</button>
      {said}
    </section>
  );
}

export default function PosOwnerPage() {
  const { ready } = useRequireSeller({ ownerOnly: true });
  const [requests, setRequests] = useState(null);
  const [changed, setChanged] = useState(null);
  const [rates, setRates] = useState(null);
  const [activation, setActivation] = useState(null);
  const [pieces, setPieces] = useState(null);
  const [rate, setRate] = useState(noRate);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null); // what the last action did, said where it was done
  const [busy, run] = useAction();

  const load = useCallback(async () => {
    try {
      const [d, u, f, a, p] = await Promise.all([salesAPI.duplicates(), salesAPI.unfinished(), salesAPI.feeRates(), salesAPI.activation(), salesAPI.returnedPieces()]);
      setActivation(a);
      setPieces(p.pieces);
      setRequests(d.requests);
      setChanged(u.sales.filter((s) => s.tax_rate_changed));
      setRates(f.rates);
    } catch (e) { setError(failure(e).message); }
  }, []);

  useEffect(() => {
    if (!ready) return;
    load();
    setRate((r) => ({ ...r, effective_from: r.effective_from || businessToday() }));
  }, [ready, load]);

  const act = (work, done, where) => run(async () => {
    setError(null); setResult(null);
    try { await work(); await load(); setResult({ where, kind: 'success', text: done }); return true; } catch (e) { await load(); setResult({ where, kind: 'error', text: failure(e).message }); return false; }
  });
  const said = (where) => (result && result.where === where ? <Outcome kind={result.kind} label="Result" watch={result}><p>{result.text}</p></Outcome> : null);

  if (!ready) return null;
  const waiting = (requests || []).filter((r) => r.status === 'PENDING');
  const decided = (requests || []).filter((r) => r.status !== 'PENDING').slice(0, 10);
  const unrated = rates ? Object.entries(chaseChannelName).filter(([key]) => !rates.some((r) => r.in_force && r.chase_channel === key)).map(([, label]) => label) : [];

  return (
    <PosShell title="Owner">
      <Notice>{error}</Notice>
      {error && <button type="button" className="pos-button" onClick={() => { setError(null); load(); }}>Try again</button>}

      <Activation state={activation} busy={busy} act={act} said={said('activation')} />

      <h2>Possible duplicate payments{waiting.length ? ` (${waiting.length})` : ''}</h2>
      {said('duplicates')}
      {requests && !waiting.length && <p className="pos-muted">Nothing is waiting.</p>}
      <ul className="pos-sales">{waiting.map((r) => <Duplicate key={r.id} r={r} busy={busy} act={act} />)}</ul>
      {decided.length > 0 && (
        <details>
          <summary>Already decided</summary>
          <ul>{decided.map((r) => <li key={r.id}>Sale #{r.sale_id}: {money(r.amount)} {methodName[r.method]}, {r.status.toLowerCase()} by {r.decided_by}{r.decision_note ? `: ${r.decision_note}` : ''}</li>)}</ul>
        </details>
      )}

      <h2>Held sales with a changed tax rate{changed && changed.length ? ` (${changed.length})` : ''}</h2>
      {said('changed')}
      {changed && !changed.length && <p className="pos-muted">None.</p>}
      <ul className="pos-sales">{(changed || []).map((s) => <Changed key={`${s.id}-${s.total}`} sale={s} busy={busy} act={act} run={run} setError={setError} />)}</ul>

      <ReturnedPieces pieces={pieces} />

      <RefundReport />

      <h2>Processing fee rates</h2>
      <p className="pos-muted">Used to estimate the fee when a payment is recorded. Chase has a separate rate for each way of taking a card. The fee on the statement is entered on the payment itself. A correction is a new entry.</p>
      {rates && !rates.length && <p className="pos-muted">No rate entered, so no fee is estimated.</p>}
      {unrated.length > 0 && rates?.length > 0 && <p className="pos-muted">No Chase rate in force for: {unrated.join(', ')}. No fee is estimated for these.</p>}
      <ul className="pos-sales">
        {(rates || []).map((r) => (
          <li key={r.id} className="pos-card">
            <div className="pos-line-head">
              <span>{methodLabel(r)} {r.in_force ? <span className="pos-badge COMPLETED">In force</span> : null}<small>From {dayText(r.effective_from)} · {r.source_note}</small></span>
              <strong>{r.percent}%{toCents(r.fixed_amount) ? ` + ${money(r.fixed_amount)}` : ''}</strong>
            </div>
          </li>
        ))}
      </ul>
      <form className="pos-card" aria-label="Add a fee rate" onSubmit={(e) => {
        e.preventDefault();
        const { chase_channel, ...entry } = rate;
        act(() => salesAPI.addFeeRate(rate.method === 'CHASE' ? rate : entry), 'Fee rate added.', 'rate').then((ok) => { if (ok) setRate({ ...noRate, effective_from: businessToday() }); });
      }}>
        <h3>Add a rate</h3>
        <div className="pos-row">
          <label className="pos-field">Method
            <select value={rate.method} onChange={(e) => setRate({ ...rate, method: e.target.value })}>
              {Object.entries(methodName).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          {rate.method === 'CHASE' && (
            <label className="pos-field">Card taken by
              <select required value={rate.chase_channel} onChange={(e) => setRate({ ...rate, chase_channel: e.target.value })}>
                <option value="">Choose…</option>
                {Object.entries(chaseChannelName).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
          )}
          <label className="pos-field">Percent<input required inputMode="decimal" value={rate.percent} onChange={(e) => setRate({ ...rate, percent: e.target.value })} /></label>
          <label className="pos-field">Fixed fee ($)<input type="number" min="0" step="0.01" inputMode="decimal" value={rate.fixed_amount} onChange={(e) => setRate({ ...rate, fixed_amount: e.target.value })} /></label>
          <label className="pos-field">Applies from<input type="date" required value={rate.effective_from} onChange={(e) => setRate({ ...rate, effective_from: e.target.value })} /></label>
        </div>
        <label className="pos-field">Where the rate comes from<input required maxLength={500} value={rate.source_note} onChange={(e) => setRate({ ...rate, source_note: e.target.value })} /></label>
        <button type="submit" className="pos-button primary" disabled={busy}>Add rate</button>
        {said('rate')}
      </form>
    </PosShell>
  );
}
