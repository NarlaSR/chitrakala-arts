// ARCH-POS-01 (POS-10): the profitability report. A provisional figure is never shown as final.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { POS, Notice, money, failure, useAction, requestIdFor } from './posShared';
import { signedMoney, minus, inCurrency, categoryName, natureName, Field, RangeButtons } from './financeShared';
import { reviewName, leftAsName } from './bankShared';

const monthStart = (day) => `${day.slice(0, 7)}-01`;
const percentText = (value) => (value === null || value === undefined ? '—' : `${value}%`);
const methodName = { CASH: 'cash', ZELLE: 'Zelle' };
// A figure made of what is known. With nothing known at all it is unknown, not zero.
const known = (value, someUnknown, someKnown) => (someUnknown && !someKnown ? 'Unknown' : minus(value));

function costText(g) {
  if (!g.missing_cost_lines) return `cost ${signedMoney(g.cogs)} · margin ${percentText(g.gross_margin_percent)}`;
  return `${g.costed_lines ? `known cost ${signedMoney(g.cogs)}` : 'cost unknown'} · ${g.missing_cost_lines} without a cost`;
}

const Row = ({ label, value, className, note }) => (
  <>
    <dt className={className}>{label}{note && <small>{note}</small>}</dt>
    <dd className={className}>{value}</dd>
  </>
);

function Breakdown({ title, rows }) {
  if (!rows.length) return null;
  return (
    <details>
      <summary>{title} ({rows.length})</summary>
      <ul className="pos-lines">
        {rows.map((g) => (
          <li key={g.key}>
            <div className="pos-line-head">
              <span>{g.label}
                <small>Sales {signedMoney(g.net_sales)} · {costText(g)}</small>
              </span>
              <strong>{g.missing_cost_lines ? 'Incomplete' : signedMoney(g.gross_profit)}</strong>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

function Summary({ report }) {
  const s = report.sales;
  const o = report.operating;
  const kept = report.kept_deposits;
  const incomplete = s.missing_cost_lines > 0;
  // Not one sold work has a recorded cost: any profit or margin would be made of nothing, so none is shown. A cost recorded
  // as zero is a cost, and counts as recorded.
  const noCost = incomplete && !s.costed_lines;
  const provisional = report.status !== 'FINAL';
  const unrated = Boolean(o?.expenses_without_rate.some((e) => e.nature === 'OPERATING'));
  const unfeed = Boolean(o?.payments_without_fee.length);
  const unvalued = Boolean(o?.losses_without_cost);
  const dead = o?.cancelled_shipments;
  const unconverted = Boolean(dead?.paid_without_rate || dead?.recovered_without_rate);
  const unknown = incomplete || unrated || unfeed || unvalued || unconverted;
  const costNote = [
    incomplete ? `${s.missing_cost_lines} sold line(s) have no known cost and are not in this figure` : null,
    Number(s.cogs_estimated) !== 0 ? `Actual ${signedMoney(s.cogs_actual)}, estimated ${signedMoney(s.cogs_estimated)}` : null,
  ].filter(Boolean).join('. ') || null;
  const keptNote = o ? [
    Number(kept.tax_held_out) !== 0 ? `After ${money(kept.tax_held_out)} of tax noted on them` : null,
    kept.pending_count ? `${money(kept.pending_amount)} awaiting tax review is not included` : null,
  ].filter(Boolean).join('. ') || null : null;
  return (
    <div className="pos-card" data-testid="profit-summary">
      {incomplete && (
        <Notice kind="warning">
          <strong>Profit cannot be stated yet.</strong> {s.missing_cost_lines} of {s.missing_cost_lines + s.costed_lines} sold line(s) have no cost:{' '}
          {signedMoney(s.missing_cost_net_sales)} of {signedMoney(s.net_sales)} net sales have no cost taken off.{' '}
          {noCost ? 'No sold work has a recorded cost, so no profit or margin is worked out. What is known is listed below.' : 'The figures below are part of the picture only.'}
        </Notice>
      )}
      <dl className="pos-totals">
        <Row label="Gross sales" value={signedMoney(s.gross_sales)} />
        <Row label="Discounts" value={minus(s.discounts)} />
        <Row label="Returns and allowances" value={minus(s.returns_and_allowances)} />
        {Number(s.corrections) !== 0 && <Row label="Sales entered wrongly, reversed" value={minus(s.corrections)} />}
        <Row className="due" label="Net sales" note="Sales tax is not included" value={signedMoney(s.net_sales)} />
        <Row label={incomplete ? 'Known cost of goods sold' : 'Cost of goods sold'} note={costNote} value={known(s.cogs, incomplete, s.costed_lines > 0)} />
        <Row className="due" label={incomplete && !noCost ? 'Gross profit before missing costs' : 'Gross profit'} value={noCost ? 'Unavailable' : signedMoney(s.gross_profit)}
          note={noCost ? 'Needs the cost of the sold work' : incomplete ? `Not a profit figure: ${signedMoney(s.missing_cost_net_sales)} of these sales have no cost taken off` : null} />
        <Row label="Gross margin" value={noCost ? 'Unavailable' : incomplete ? 'Not shown' : percentText(s.gross_margin_percent)}
          note={incomplete ? `${s.missing_cost_lines} sold line(s) have no cost` : null} />
        {incomplete && <Row label="Net sales with nothing missing" note="Includes any delivery charges, which carry no cost of goods" value={signedMoney(s.costed_net_sales)} />}
        {o && (
          <>
            <Row label={unrated ? 'Known operating expenses' : 'Operating expenses'} value={known(o.expenses, unrated, o.expenses_by_category.length > 0)} />
            <Row label={unfeed ? 'Known processing fees' : 'Processing fees'} note={Number(o.processing_fees_estimated) !== 0 ? `Actual ${signedMoney(o.processing_fees_actual)}, estimated ${signedMoney(o.processing_fees_estimated)}` : null}
              value={known(o.processing_fees, unfeed, o.payments_with_known_fee > 0)} />
            <Row label={unvalued ? 'Known cost written off' : 'Damaged or lost inventory written off'} note={o.written_off.some((w) => w.recovered) ? 'Less pieces recovered in this period' : null}
              value={known(o.inventory_losses, unvalued, o.losses_with_cost > 0)} />
            {dead && dead.shipments.length > 0 && (
              <Row label={unconverted ? 'Known cancelled-shipment costs' : 'Cancelled-shipment costs'}
                note={`Paid ${signedMoney(dead.paid)}${Number(dead.recovered) !== 0 ? `, less ${signedMoney(dead.recovered)} got back` : ''}${unconverted ? '. Rupee amounts without a rate are not in this figure' : ''}`}
                value={known(o.cancelled_shipment_costs, unconverted, Number(dead.paid) !== 0 || Number(dead.recovered) !== 0)} />
            )}
            {Number(o.use_tax || 0) !== 0 && <Row label="Use tax on the business's own purchases" value={minus(o.use_tax)} />}
            {Number(o.tax_penalties || 0) !== 0 && <Row label="Sales tax penalties and interest" value={minus(o.tax_penalties)} />}
            {Number(o.vendor_compensation || 0) !== 0 && <Row label="Vendor’s compensation kept on filed returns (added)" value={signedMoney(o.vendor_compensation)} />}
            <Row className="due" label={noCost ? 'Operating profit' : unknown ? 'Provisional operating profit, from known figures' : provisional ? 'Provisional operating profit' : 'Operating profit'} value={noCost ? 'Unavailable' : signedMoney(o.operating_profit)} />
            <Row label="Kept deposits, tax reviewed" note={keptNote} value={signedMoney(o.eligible_kept_deposits)} />
            <Row className="total" label={noCost ? 'Overall profit' : unknown ? 'Provisional overall profit, from known figures' : provisional ? 'Provisional overall profit' : 'Overall profit'} value={noCost ? 'Unavailable' : signedMoney(o.overall_profit)} />
          </>
        )}
      </dl>
      {!o && <p className="pos-muted">Expenses, fees and losses belong to the business as a whole, so a narrowed report stops at gross profit.</p>}
    </div>
  );
}

export default function FinanceReport({ openCosts }) {
  const today = businessToday();
  const [query, setQuery] = useState({ from: monthStart(today), to: today, artwork_id: '', category: '', shipment_id: '' });
  const [report, setReport] = useState(null);
  const [choices, setChoices] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [shown, setShown] = useState(null); // what the report on screen was asked for
  const [removing, setRemoving] = useState(null);
  const [busy, run] = useAction();
  const ids = useRef(null);

  const load = useCallback(async (params) => {
    setLoading(true);
    setError(null);
    setShown(params);
    try {
      setReport(await financeAPI.report(Object.fromEntries(Object.entries(params).filter(([, v]) => v !== ''))));
    } catch (e) { setReport(null); setError(failure(e).code === 'NO_ANSWER' ? 'No answer from the server. Nothing is shown rather than an old figure.' : failure(e).message); }
    setLoading(false);
  }, []);
  useEffect(() => {
    load({ from: monthStart(today), to: today });
    financeAPI.choices().then(setChoices).catch(() => {});
  }, [load, today]);

  const set = (key) => (e) => setQuery({ ...query, [key]: e.target.value });
  // The owner confirms it is the same money: the expense is reversed, with that as the recorded reason.
  const removeDuplicate = (e) => run(async () => {
    const reason = e.kind === 'SHIPMENT' ? `Confirmed duplicate of a cost recorded on shipment #${e.shipment_id}`
      : e.kind === 'TAX_PAYMENT' ? 'Confirmed duplicate of tax paid to the state, recorded with its filing'
        : `Confirmed duplicate of a processing fee recorded on ${e.sale_id ? `sale #${e.sale_id}` : 'payments'}`;
    try {
      await financeAPI.reverseExpense(e.id, { client_request_id: requestIdFor(ids, { reverse: e.id, reason }), reason });
      setRemoving(null);
      await load(shown);
    } catch (x) { setError(failure(x).message); }
  });
  const o = report?.operating;
  const open = report?.open_items;
  const review = open?.valuation_review;
  const unfeed = o?.payments_without_fee || [];

  return (
    <>
      <form data-filter className="pos-card" onSubmit={(e) => { e.preventDefault(); load(query); }}>
        <div className="pos-row">
          <Field label="From" small><input type="date" required value={query.from} onChange={set('from')} /></Field>
          <Field label="To" small><input type="date" required value={query.to} onChange={set('to')} /></Field>
          <button type="submit" className="pos-button primary" disabled={loading}>{loading ? 'Loading…' : 'Show'}</button>
        </div>
        <RangeButtons today={today} onPick={(p) => { const next = { ...query, ...p }; setQuery(next); load(next); }} />
        <details>
          <summary>Narrow to an artwork, category or shipment</summary>
          <div className="pos-row">
            <Field label="Artwork"><select value={query.artwork_id} onChange={set('artwork_id')}><option value="">All</option>{(choices?.artworks || []).map((a) => <option key={a.id} value={a.id}>{a.title}</option>)}</select></Field>
            <Field label="Category"><select value={query.category} onChange={set('category')}><option value="">All</option>{(choices?.categories || []).map((c) => <option key={c} value={c}>{c}</option>)}</select></Field>
            <Field label="Shipment"><select value={query.shipment_id} onChange={set('shipment_id')}><option value="">All</option>{(choices?.shipments || []).map((s) => <option key={s.id} value={s.id}>{s.reference_number}</option>)}</select></Field>
          </div>
        </details>
      </form>
      <Notice>{error}</Notice>

      {report && (
        <>
          <p className="pos-muted">{report.period.from} to {report.period.to} (New York time). Each figure counts on its own date: sales on the sale date, returns on the day returned (a sale reversed as entered wrongly on its sale date), expenses on the day spent, processing fees on the payment date, write-offs on the write-off date (a recovery on the day it is recorded), kept deposits on the day kept.{report.filter ? ' Narrowed report.' : ''}</p>
          {report.status === 'FINAL'
            ? <Notice kind="success">Complete for what is recorded: every cost in this period is actual.</Notice>
            : (
              <Notice kind="warning">
                <strong>Provisional. These figures can still change.</strong>
                <ul>{report.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
              </Notice>
            )}
          {review && review.damaged > 0 && (
            <Notice kind="warning">
              <strong>Valuation review needed:</strong> {review.damaged} damaged piece(s) are not written off, so no loss is counted for them.
              {Number(review.damaged_value) !== 0 && <> Recorded cost of these: {signedMoney(review.damaged_value)}.</>}
              {review.damaged_without_cost > 0 && <> {review.damaged_without_cost} without a known cost.</>} Decide each on the Losses tab.
            </Notice>
          )}
          <Summary report={report} />
          {Number(report.costs_recorded_after_period) !== 0 && (
            <p className="pos-muted">Includes {signedMoney(report.costs_recorded_after_period)} of cost recorded after {report.period.to} for sales, write-offs and cancelled shipments dated in this period.</p>
          )}

          {report.missing_costs.length > 0 && (
            <div className="pos-card">
              <h2>Sales without a cost</h2>
              <ul className="pos-lines">
                {report.missing_costs.map((m) => (
                  <li key={m.line_id}>
                    <Link to={`${POS}/sales/${m.sale_id}`}>Sale #{m.sale_id}</Link> · {m.sale_date} · {m.title}{m.unit_id ? ` (piece #${m.unit_id})` : ''}
                    {Number(m.known_part) !== 0 && <small>Known so far: {signedMoney(m.known_part)} (not counted)</small>}
                  </li>
                ))}
              </ul>
              <button type="button" className="pos-button" onClick={openCosts}>Record costs</button>
            </div>
          )}

          {o && (
            <>
              {(o.expenses_by_category.length > 0 || o.expenses_without_rate.length > 0 || report.not_counted_spending.length > 0) && (
                <div className="pos-card">
                  <h2>Spending</h2>
                  <dl className="pos-totals">
                    {o.expenses_by_category.map((c) => <Row key={c.category} label={categoryName[c.category] || c.category} value={signedMoney(c.amount)} />)}
                  </dl>
                  {o.expenses_without_rate.map((e) => <p key={e.id} className="pos-muted">Not counted, no exchange rate: {inCurrency(e.original_amount, e.original_currency)} on {e.expense_date}, {e.description}</p>)}
                  {report.not_counted_spending.length > 0 && (
                    <>
                      <h3>Recorded, not an operating expense</h3>
                      <dl className="pos-totals">{report.not_counted_spending.map((n) => <Row key={n.nature} label={natureName[n.nature]} note={n.nature === 'OWNER_FUNDING' ? 'Money coming in: not spending, sales or profit' : null} value={signedMoney(n.amount)} />)}</dl>
                      <p className="pos-muted">Goods and freight reach profit through the cost of each piece sold.</p>
                    </>
                  )}
                </div>
              )}
              <div className="pos-card">
                <h2>Kept deposits</h2>
                <dl className="pos-totals">
                  <Row label={`${report.kept_deposits.count} kept in this period`} value={money(report.kept_deposits.amount)} />
                  {report.kept_deposits.pending_count > 0 && <Row label={`Awaiting tax review (${report.kept_deposits.pending_count})`} value={money(report.kept_deposits.pending_amount)} />}
                </dl>
                <p className="pos-muted">{report.kept_deposits.note}</p>
                <h2>Money received and returned</h2>
                <dl className="pos-totals">
                  <Row label="Received" value={signedMoney(report.cash.received)} />
                  <Row label="Returned" value={minus(report.cash.returned)} />
                </dl>
                <p className="pos-muted">{report.cash.note}</p>
              </div>
            </>
          )}

          {(report.operating?.cancelled_shipments?.late_changes || []).length > 0 && (
            <Notice kind="warning">
              <strong>Cancelled-shipment costs of these dates were changed afterwards.</strong> The figures show them as they are now.
              <ul>{report.operating.cancelled_shipments.late_changes.map((s) => (
                <li key={s.shipment_id}><Link className="pos-link" to={`/ckk-secure-admin/shipments/${s.shipment_id}`}>Shipment {s.reference}</Link>: {s.changes} cost entry(ies) made or changed after {report.period.to}, last on {s.last_changed_on}</li>
              ))}</ul>
            </Notice>
          )}
          {report.operating?.cancelled_shipments?.shipments.length > 0 && (
            <div className="pos-card" data-testid="cancelled-costs">
              <h2>Cancelled shipments</h2>
              <ul className="pos-lines">
                {report.operating.cancelled_shipments.shipments.map((s) => (
                  <li key={s.shipment_id}>
                    <Link className="pos-link" to={`/ckk-secure-admin/shipments/${s.shipment_id}`}>Shipment {s.reference}</Link> · cancelled {s.cancelled_on}:
                    {' '}paid {signedMoney(s.paid)}, got back {signedMoney(s.recovered)}, not got back {signedMoney(s.not_recovered)} in this period.
                    {s.without_rate > 0 && <small>{s.without_rate} rupee amount(s) have no exchange rate and are not in these figures. Add the rate on the shipment.</small>}
                    {s.unconfirmed > 0 && <small>Provisional: {s.unconfirmed} cost(s) are not confirmed as paid apart from the supplier’s price.</small>}
                    {Number(s.exchange_gain) !== 0 && <small>Exchange gain of {signedMoney(s.exchange_gain)} is not counted in profit: how to account for it is not yet decided.</small>}
                  </li>
                ))}
              </ul>
              <p className="pos-muted">Counted once, here. The pieces of these shipments are not written off as well, and the payments are not operating expenses.</p>
            </div>
          )}

          {report.statements && (report.statements.review.length > 0 || report.statements.unexplained.lines > 0 || report.statements.set_aside_deductions > 0 || report.statements.left_out_rows > 0) && (
            <div className="pos-card" data-testid="statement-open">
              <h2>From your bank and card statements</h2>
              <ul>
                {report.statements.review.map((x) => <li key={x.line_id}>{x.date} · {x.description} · {signedMoney(x.amount)}: {reviewName[x.review]}</li>)}
                {report.statements.unexplained.lines > 0 && (
                  <li>{report.statements.unexplained.lines} other statement line(s) in this period are not explained yet ({signedMoney(report.statements.unexplained.money_in)} in, {signedMoney(report.statements.unexplained.money_out)} out). A charge among them is not counted until it is recorded as an expense.</li>
                )}
                {report.statements.set_aside_deductions > 0 && (
                  <li>
                    {report.statements.set_aside_deductions} line(s) of money out in this period are not counted as a cost:
                    <ul>{report.statements.set_aside.map((x) => <li key={`${x.line_id}-${x.how}`}>{x.date} · {x.description} · {signedMoney(x.amount)} · {leftAsName(x.how)}: {x.reason}</li>)}</ul>
                  </li>
                )}
                {report.statements.left_out_rows > 0 && (
                  <li>
                    {report.statements.left_out_rows} row(s) of the files for this period were left out and are not recorded:
                    <ul>{report.statements.left_out.map((x) => <li key={`${x.import_id}-${x.row}`}>{x.file_name || 'File'}, row {x.row} · {x.text}: {x.reason}</li>)}</ul>
                  </li>
                )}
              </ul>
              <p className="pos-muted">Match them on the Bank tab.</p>
            </div>
          )}

          {(open.reopened_sales.length > 0 || open.returns_to_reconcile > 0 || review.archived > 0 || unfeed.length > 0
            || report.changed_shipment_costs.length > 0 || report.possible_double_counts?.length > 0 || report.possible_resales.length > 0) && (
            <div className="pos-card">
              <h2>Still open</h2>
              <ul className="pos-lines">
                {report.changed_shipment_costs.map((c) => (
                  <li key={c.shipment_id}>Shipment {c.reference}: figures changed after its costs were confirmed ({c.units.length} counted piece(s)). <button type="button" className="pos-link" onClick={openCosts}>Open costs</button></li>
                ))}
                {report.possible_resales.map((w) => (
                  <li key={w.line_id}>“{w.title}” on <Link to={`${POS}/sales/${w.sale_id}`}>sale #{w.sale_id}</Link> looks like work that came back on <Link to={`${POS}/sales/${w.source_sale_id}`}>sale #{w.source_sale_id}</Link>.
                    <small>Its cost may be counted twice. On the Costs tab, {w.unit_id ? `open piece #${w.unit_id}` : 'change its cost'} and say whether it is the returned work.</small></li>
                ))}
                {(report.possible_double_counts || []).map((e) => (
                  <li key={e.id}>Operating expense “{e.description}” of {inCurrency(e.original_amount, e.original_currency)} on {e.expense_date} looks like {e.kind === 'SHIPMENT'
                    ? <>a cost on a <Link to={`/ckk-secure-admin/shipments/${e.shipment_id}`}>shipment</Link></>
                    : e.kind === 'TAX_PAYMENT' ? 'tax paid to the state, which is recorded with its filing,'
                      : <>a processing fee already recorded on {e.sale_id ? <Link to={`${POS}/sales/${e.sale_id}`}>sale #{e.sale_id}</Link> : 'payments'}</>} too.
                    {' '}{removing === e.id ? (
                      <>
                        <button type="button" className="pos-button primary" disabled={busy} onClick={() => removeDuplicate(e)}>Yes, reverse this expense</button>
                        <button type="button" className="pos-link" onClick={() => setRemoving(null)}>Keep it</button>
                      </>
                    ) : <button type="button" className="pos-link danger" onClick={() => setRemoving(e.id)}>It is the same money: remove the duplicate</button>}
                    <small>If it is a different payment, correct it on the Expenses tab and say why.</small>
                  </li>
                ))}
                {open.reopened_sales.map((s) => <li key={s.sale_id}><Link to={`${POS}/sales/${s.sale_id}`}>Sale #{s.sale_id}</Link> {s.status === 'OPEN' ? 'was reopened and is not completed again' : 'was reopened and then cancelled'} · {money(s.total)} · not counted</li>)}
                {unfeed.filter((p) => p.method === 'CHASE').map((p) => <li key={p.payment_id}>No processing fee on a card payment of {money(p.amount)}, <Link className="pos-link" to={`${POS}/sales/${p.sale_id}`}>sale #{p.sale_id}</Link>
                  <small>Record the fee on the sale, or set the card rates on the <Link className="pos-link" to={`${POS}/owner`}>Owner screen</Link>. Until then it is unknown, not zero.</small></li>)}
                {Object.keys(methodName).map((method) => {
                  const list = unfeed.filter((p) => p.method === method);
                  return list.length ? (
                    <li key={method}>{list.length} {methodName[method]} payment(s) from {list[0].paid_on} are not known to be free of fees.
                      <small>If {methodName[method]} costs you nothing, add a {methodName[method]} rate of 0% with no fixed fee on the <Link className="pos-link" to={`${POS}/owner`}>Owner screen</Link>, starting on or before that date. Otherwise record the fee on each sale.</small></li>
                  ) : null;
                })}
                {open.returns_to_reconcile > 0 && <li>{open.returns_to_reconcile} reversed return(s) with a piece to reconcile</li>}
                {review.archived > 0 && <li>{review.archived} archived piece(s) not written off (not counted as a loss)</li>}
              </ul>
            </div>
          )}

          <div className="pos-card">
            <h2>Breakdown (before expenses)</h2>
            <Breakdown title="By artwork" rows={report.by_artwork} />
            <Breakdown title="By category" rows={report.by_category} />
            <Breakdown title="By shipment" rows={report.by_shipment} />
            {!report.by_artwork.length && <p className="pos-muted">No sales in this period.</p>}
          </div>
        </>
      )}
    </>
  );
}
