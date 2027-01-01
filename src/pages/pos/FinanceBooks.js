// ARCH-POS-01 (POS-12): one period's profit, tax and money side by side, with whatever is unresolved. Read only.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { POS, Notice, failure, money, dayText, datesInWords } from './posShared';
import { signedMoney, minus, natureName, Field, RangeButtons, counted, feeRow, lossRow, cancelledRow, profitLabel, purchaseTaxRow, notes, taxAmount, withoutUseTax } from './financeShared';
import { classificationName } from './bankShared';
import { TaxBadge, basisName, periodName, Downloads } from './taxShared';

const Row = ({ label, value, className, note }) => (<><dt className={className}>{label}{note && <small>{note}</small>}</dt><dd className={className}>{value}</dd></>);

export default function FinanceBooks() {
  const today = businessToday();
  const [query, setQuery] = useState({ from: `${today.slice(0, 4)}-01-01`, to: today, basis: 'ACCRUAL' });
  const [books, setBooks] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (params) => {
    setLoading(true);
    setError(null);
    try { setBooks(await financeAPI.books(params)); } catch (e) { setBooks(null); setError(failure(e).code === 'NO_ANSWER' ? 'No answer from the server. Nothing is shown rather than an old figure.' : failure(e).message); }
    setLoading(false);
  }, []);
  useEffect(() => { load({ from: `${today.slice(0, 4)}-01-01`, to: monthEndOf(today), basis: 'ACCRUAL' }); }, [load, today]);

  const set = (key) => (e) => setQuery({ ...query, [key]: e.target.value });
  // The tax worksheet covers whole months, so the books do too.
  const show = (e) => {
    e.preventDefault();
    load({ from: `${query.from.slice(0, 7)}-01`, to: monthEndOf(query.to), basis: query.basis });
  };
  const p = books?.profit;
  const cancelled = books?.cancelled_shipments || [];
  const t = books?.tax;
  const incomplete = p && p.missing_cost_lines > 0;
  const scope = books?.profit_scope || {};
  const noCost = incomplete && !scope.costed_lines; // not one sold work has a recorded cost: no profit is shown
  const unrated = scope.operating_without_rate || 0;
  const undecided = scope.use_tax_undecided || 0;
  const missingFigures = Boolean(incomplete || unrated || p?.payments_without_fee || scope.losses_without_cost || undecided > 0 || cancelled.some((s) => s.without_rate > 0));
  const headings = { noCost, missingFigures, provisional: books?.status !== 'FINAL' };

  return (
    <>
      <form data-filter className="pos-card" onSubmit={show}>
        <div className="pos-row">
          <Field label="From" small><input type="date" required value={query.from} onChange={set('from')} /></Field>
          <Field label="To" small><input type="date" required value={query.to} onChange={set('to')} /></Field>
          <Field label="Tax basis" wide><select value={query.basis} onChange={set('basis')}>
            {Object.entries(basisName).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select></Field>
          <button type="submit" className="pos-button primary" disabled={loading}>{loading ? 'Loading…' : 'Show'}</button>
        </div>
        <RangeButtons today={today} onPick={(range) => { setQuery({ ...query, ...range }); load({ from: range.from, to: monthEndOf(range.to), basis: query.basis }); }} />
        <p className="pos-muted">Whole months are shown: the first day of the starting month to the last day of the ending month.</p>
      </form>
      {error && <Notice kind="error">{error}</Notice>}
      {books && (
        <>
          <div className="pos-card" data-testid="books-status">
            <h2>Books for {periodName(books.period.from, books.period.to)}</h2>
            <p><TaxBadge status={books.status} /> <span className="pos-muted">Tax on the {books.basis.toLowerCase()} basis</span></p>
            {books.reasons.length > 0 && <Notice kind="warning"><strong>Unresolved:</strong><ul>{books.reasons.map((r) => <li key={r}>{datesInWords(r)}</li>)}</ul></Notice>}
          </div>
          <div className="pos-columns">
            <div className="pos-card" data-testid="books-profit">
              <h2>Profit</h2>
              {incomplete && (
                <Notice kind="warning">
                  <strong>Profit unavailable until missing costs are recorded.</strong> {counted(p.missing_cost_lines, 'sold item has', 'sold items have')} no cost: {signedMoney(p.missing_cost_net_sales)} of {signedMoney(p.net_sales)} net sales
                  have no cost taken off.{noCost && ' No sold work has a recorded cost, so no profit is worked out. What is known is listed below.'}
                </Notice>
              )}
              <dl className="pos-totals">
                <Row label="Net sales (sales tax not included)" value={signedMoney(p.net_sales)} />
                <Row label={incomplete ? 'Known cost of goods sold' : 'Cost of goods sold'} value={noCost ? 'Unknown' : minus(p.cogs)}
                  note={incomplete ? `${counted(p.missing_cost_lines, 'sold item', 'sold items')} with ${money(p.missing_cost_net_sales)} of sales ${p.missing_cost_lines === 1 ? 'has' : 'have'} no cost yet`
                    : Number(p.cogs_estimated) ? `${money(p.cogs_estimated)} estimated` : scope.estimated_cost_lines ? 'Includes estimated costs' : null} />
                <Row label={unrated && scope.operating_categories ? 'Known operating expenses' : 'Operating expenses'} value={unrated && !scope.operating_categories ? 'Unknown' : minus(p.expenses)}
                  note={unrated ? `${counted(unrated, 'rupee expense')} without an exchange rate ${unrated === 1 ? 'is' : 'are'} not in it` : null} />
                <Row {...feeRow({ total: p.processing_fees, actual: scope.processing_fees_actual, estimated: p.processing_fees_estimated, entries: scope.fee_entries,
                  known: scope.payments_with_known_fee, missing: p.payments_without_fee, missingRefunds: scope.refunds_without_fee,
                  estimates: scope.payments_with_estimated_fee, charged: scope.fees_charged })} />
                <Row {...lossRow({ total: p.inventory_losses, known: scope.losses_with_cost, missing: scope.losses_without_cost, pieces: scope.pieces_without_cost,
                  recovered: scope.pieces_recovered > 0, estimated: scope.pieces_estimated > 0 })} />
                {cancelled.length > 0 && <Row {...cancelledRow({ total: p.cancelled_shipment_costs, shipments: cancelled })} />}
                <Row {...purchaseTaxRow({ total: p.use_tax, undecided })} />
                <Row label="Tax penalties and interest" value={minus(p.tax_penalties)} />
                <Row label="Vendor’s compensation (added)" value={signedMoney(p.vendor_compensation)} />
                <Row className="due" label={profitLabel('operating', headings)} value={noCost ? 'Unavailable' : signedMoney(p.operating_profit)} />
                <Row label="Retained deposits, tax reviewed" value={signedMoney(p.eligible_kept_deposits)} />
                <Row className="total" label={profitLabel('overall', headings)} value={noCost ? 'Unavailable' : signedMoney(p.overall_profit)} />
              </dl>
            </div>
            <div className="pos-card" data-testid="books-tax">
              <h2>Sales and use tax</h2>
              <dl className="pos-totals">
                <Row label="Sales tax charged" value={signedMoney(t.charged)} />
                <Row label="Refunded to customers" value={minus(t.refunded)} />
                <Row label="On reversed sales" value={minus(t.corrected)} />
                {Number(t.kept_on_reversed) !== 0 && <Row label="Collected on reversed sales, not returned by the reversal" value={signedMoney(t.kept_on_reversed)} />}
                {Number(t.returned_on_reversed) !== 0 && <Row label="Of that, returned to customers" value={minus(t.returned_on_reversed)} />}
                <Row className="due" label="Collected, net" value={signedMoney(t.collected)} />
                <Row label="Noted on retained deposits" value={signedMoney(t.kept_deposit_tax)} />
                <Row label="Your adjustments" value={signedMoney(t.adjustments)} />
                <Row {...purchaseTaxRow({ total: t.use_tax, undecided })} />
                <Row className="due" label={`Worksheet estimate, ${periodName(books.period.from, books.period.to)}`} value={undecided && !Number(t.estimated_due) ? 'Unknown' : signedMoney(t.estimated_due)}
                  note={undecided ? `Does not include use tax on ${counted(undecided, 'purchase')} waiting for your decision` : null} />
                <Row label="Paid to the state in these months" value={signedMoney(t.paid_to_state_in_period)} />
                <Row className="due" label="Filed and not yet paid" value={signedMoney(t.filed_outstanding)} />
                {Number(t.filed_overpaid) !== 0 && <Row label="Overpayments on filed returns" note="Not offset against amounts due for other periods" value={signedMoney(t.filed_overpaid)} />}
                <Row label={t.unfiled_undecided && !Number(t.unfiled_estimate) ? 'Estimate for ended months not filed' : `Estimate for ended months not filed (${t.unfiled_months} with tax)`}
                  value={taxAmount(t.unfiled_estimate, t.unfiled_undecided)} note={withoutUseTax(t.unfiled_undecided)} />
                {Number(t.unfiled_credit) !== 0 && <Row label="Unfiled months with a net credit" note="Not offset against amounts due" value={signedMoney(t.unfiled_credit)} />}
                <Row className="total" label="Total outstanding (estimate)" note={notes('Filed returns and ended months only', withoutUseTax(t.unfiled_undecided))} value={taxAmount(t.outstanding_total, t.unfiled_undecided)} />
                {t.open_month && <Row label={`${periodName(t.open_month.period_start, t.open_month.period_end)}: month still open`} note={notes('Estimate so far, not in the total above', withoutUseTax(t.open_month.undecided))} value={taxAmount(t.open_month.estimated_due, t.open_month.undecided)} />}
              </dl>
              <p className="pos-muted">Sales tax collected is a liability to the state and is excluded from sales and profit.</p>
              {t.filed.length > 0 && (
                <ul className="pos-lines">
                  {t.filed.map((f) => <li key={f.period_start}>{periodName(f.period_start, f.period_end)}: filed {money(f.reported)}, paid {money(f.paid)}, outstanding {signedMoney(f.outstanding)}{f.changed_since_filing ? ' · changed since filed' : ''}</li>)}
                </ul>
              )}
            </div>
          </div>
          <div className="pos-card" data-testid="books-money">
            <h2>Money</h2>
            <dl className="pos-totals">
              <Row label="Received on sales" value={signedMoney(books.money.received)} />
              <Row label="Returned to customers" value={minus(books.money.returned)} />
              <Row label="Tax paid to the state" value={minus(books.money.tax_paid)} />
            </dl>
            {books.money.not_expenses.length > 0 && (
              <>
                <h3>Recorded, not an expense</h3>
                <dl className="pos-totals">{books.money.not_expenses.map((n) => <Row key={n.nature} label={natureName[n.nature]} note={n.nature === 'OWNER_FUNDING' ? 'Money coming in: not sales or profit' : null} value={signedMoney(n.amount)} />)}</dl>
              </>
            )}
            {books.money.set_aside.length > 0 && (
              <>
                <h3>On bank statements, neither income nor expense</h3>
                <dl className="pos-totals">{books.money.set_aside.map((n) => <Row key={n.classification} label={classificationName[n.classification]} value={signedMoney(n.total)} />)}</dl>
              </>
            )}
            {(books.tax_bank.unconfirmed_lines.length > 0 || books.tax_bank.unconfirmed_payments.length > 0 || books.tax_bank.unallocated.length > 0) && (
              <>
                <h3>Tax payments to check</h3>
                <ul className="pos-lines">
                  {books.tax_bank.unconfirmed_lines.map((l) => <li key={`line-${l.line_id}`}>Statement line of {dayText(l.date)}, {money(l.amount)}, classified as a tax payment: {l.suggested ? 'possible tax payment match' : 'no matching tax payment found'}</li>)}
                  {books.tax_bank.unconfirmed_payments.map((x) => <li key={`paid-${x.id}`}>Payment of {dayText(x.paid_on)}, {money(x.amount)}, confirmation {x.reference}: not matched to a bank transaction{x.suggested ? ' (possible match found)' : ''}</li>)}
                  {books.tax_bank.unallocated.map((x) => <li key={`part-${x.id}`}>Payment of {dayText(x.paid_on)}, {money(x.total)}, confirmation {x.reference}: {money(x.unallocated)} is recorded against no period</li>)}
                </ul>
                <p className="pos-muted">Confirm a statement line on the Tax tab, under a period the payment paid. None of this adds an expense.</p>
              </>
            )}
            {books.money_differences.length > 0 && (
              <>
                <h3>Sales with payment discrepancies</h3>
                <ul className="pos-lines">
                  {books.money_differences.map((d) => <li key={d.sale_id}><Link to={`${POS}/sales/${d.sale_id}`}>Sale #{d.sale_id}</Link>: recorded {money(d.held)}, expected {money(d.expected)} ({Number(d.difference) > 0 ? 'owed back' : 'short'} {money(Math.abs(Number(d.difference)).toFixed(2))})</li>)}
                </ul>
              </>
            )}
          </div>
          <div className="pos-card" data-testid="books-events">
            <h2>In these months</h2>
            <dl className="pos-totals">
              <Row label={`Past sales entered later (${books.events.past_sales.count})`} value={signedMoney(books.events.past_sales.total)} />
              <Row label="Returns and allowances" value={signedMoney(books.events.returns_and_allowances)} />
              <Row label="Sales reversed as entered wrongly" value={signedMoney(books.events.reversed_sales)} />
              <Row label={`Lost chargebacks recorded (${books.events.chargebacks_recorded.count})`} value={signedMoney(books.events.chargebacks_recorded.total)}
                note={books.events.chargebacks_on_statements_to_review ? `${books.events.chargebacks_on_statements_to_review} more on card statements to review` : null} />
              <Row label={`Retained deposits (${books.events.kept_deposits.count})`} value={signedMoney(books.events.kept_deposits.amount)}
                note={books.events.kept_deposits.waiting_for_tax_review ? `${books.events.kept_deposits.waiting_for_tax_review} waiting for tax review` : null} />
              <Row label="Costs recorded after these months, counted in them" value={signedMoney(books.events.costs_recorded_after_period)} />
            </dl>
            {(books.cancelled_shipment_changes || []).length > 0 && (
              <ul className="pos-lines" aria-label="Cancelled-shipment costs revised after the period">
                {books.cancelled_shipment_changes.map((s) => (
                  <li key={s.shipment_id}><Link to={`/ckk-secure-admin/shipments/${s.shipment_id}`}>Shipment {s.reference}</Link>: {counted(s.changes, 'cost entry', 'cost entries')} made or changed after these months, last on {dayText(s.last_changed_on)}. The figures show them as they are now.</li>
                ))}
              </ul>
            )}
            {books.events.reopened_sales.length > 0 && (
              <ul className="pos-lines">
                {books.events.reopened_sales.map((s) => <li key={s.sale_id}><Link to={`${POS}/sales/${s.sale_id}`}>Sale #{s.sale_id}</Link>: reopened, {s.status === 'OPEN' ? 'not completed again' : 'cancelled'}, {money(s.total)} left out</li>)}
              </ul>
            )}
          </div>
          <div className="pos-card" data-testid="books-tie">
            <h2>Reconciliation</h2>
            <h3>Sales: profit report and tax worksheet</h3>
            <dl className="pos-totals">
              <Row label="Net sales in the profit report" value={signedMoney(books.bridge.profit_net_sales)} />
              <Row label="Returns by their return date, added back" value={signedMoney(books.bridge.add_returns_by_return_date)} />
              <Row label="Returns refunded in these months" value={signedMoney(books.bridge.less_returns_refunded_in_period)} />
              <Row label="Past sales already reported" value={signedMoney(books.bridge.less_already_reported)} />
              <Row label="Sales delivered outside Georgia" value={signedMoney(books.bridge.less_outside_georgia)} />
              <Row className="due" label="Total sales in the tax worksheet" value={signedMoney(books.bridge.worksheet_total_sales)} />
              <Row label="Unexplained difference" value={signedMoney(books.bridge.unexplained)} />
            </dl>
            <h3>Sales tax: records and worksheet</h3>
            <dl className="pos-totals">
              <Row label="Charged on Georgia sales of these months" value={signedMoney(books.tax_bridge.charged_in_records)} />
              <Row label="On sales reversed as entered wrongly" value={signedMoney(books.tax_bridge.less_reversed_sales)} />
              <Row label="Collected on those reversed sales, stays due" value={signedMoney(books.tax_bridge.add_tax_collected_on_reversed_sales)} />
              <Row label="Sales tax inside refunds paid in these months" value={signedMoney(books.tax_bridge.less_refunded_in_period)} />
              <Row label="Refunds not deducted: returned after 90 days" value={signedMoney(books.tax_bridge.add_refunds_not_deducted_late)} />
              <Row className="due" label="Net sales tax in the worksheet" value={signedMoney(books.tax_bridge.worksheet_tax_collected)} />
              <Row label="Unexplained sales tax difference" value={signedMoney(books.tax_bridge.unexplained)} />
            </dl>
            <p className="pos-muted">The worksheet side of both reconciliations is by sale date, whatever basis is chosen above.</p>
          </div>
          <Downloads params={{ from: books.period.from, to: books.period.to, basis: books.basis }} onError={setError} />
        </>
      )}
    </>
  );
}

function monthEndOf(day) {
  return new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10);
}
