// ARCH-POS-01 (POS-12): the sales and use tax worksheet, the returns the owner filed and what was paid. This screen files
// nothing and pays nothing: the owner files with the Department of Revenue and records it here.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { financeAPI } from '../../services/api';
import { businessToday } from '../AdminSalesTaxPage';
import { POS, Notice, failure, money, dayText, datesInWords } from './posShared';
import { signedMoney, minus, Field, counted, taxAmount, withoutUseTax } from './financeShared';
import { TaxBadge, basisName, periodName, monthEnd, percentOf, Downloads } from './taxShared';
import FinanceTaxFiling from './FinanceTaxFiling';
import FinanceTaxEntries from './FinanceTaxEntries';

const Row = ({ label, value, className, note }) => (<><dt className={className}>{label}{note && <small>{note}</small>}</dt><dd className={className}>{value}</dd></>);
const has = (value) => Number(value || 0) !== 0;

const lastMonth = (today) => {
  const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1));
  return d.toISOString().slice(0, 7);
};

function Worksheet({ report }) {
  const s = report.summary;
  const returned = Number(s.returned_taxable) + Number(s.returned_exempt);
  const corrected = Number(s.corrected_taxable) + Number(s.corrected_exempt);
  // F-22: use tax still waiting for a decision is unknown, not nothing.
  const undecided = report.unresolved.filter((u) => u.type === 'UNDECIDED_PURCHASE').length;
  const useTax = Number(s.use_tax_state) + Number(s.use_tax_local);
  return (
    <div className="pos-card" data-testid="tax-worksheet">
      <h2>Worksheet for {periodName(report.period.from, report.period.to)}</h2>
      <p><TaxBadge status={report.status} /> <span className="pos-muted">{basisName[report.basis]} · a return for this period is due on {dayText(report.period.due_on)}{report.period.due_next_weekday !== report.period.due_on && `, a weekend, so by ${dayText(report.period.due_next_weekday)}`}. A Georgia state holiday moves it to the next business day; holidays are not worked out here.</span></p>
      {report.reasons.length > 0 && <Notice kind="warning"><strong>Not settled yet:</strong><ul>{report.reasons.map((r) => <li key={r}>{datesInWords(r)}</li>)}</ul></Notice>}
      {report.notes.map((n) => <p key={n} className="pos-muted">{n}</p>)}
      <dl className="pos-totals">
        <Row label={`Gross sales (${counted(s.sales_count, 'sale')}, Georgia)`} value={signedMoney(s.gross_sales)}
          note={has(s.delivery_charges) ? `Of which delivery charges: ${money(s.delivery_charges)} (already in this figure)` : null} />
        <Row label="Discounts" value={minus(s.discounts)} />
        {returned !== 0 && <Row label="Returns refunded (taxable and exempt)" value={minus(returned.toFixed(2))} />}
        {corrected !== 0 && <Row label="Sales reversed as entered wrongly" value={minus(corrected.toFixed(2))} />}
        <Row label="Total sales" value={signedMoney(s.total_sales)} />
        <Row label="Exempt sales" value={signedMoney(s.exempt_sales)} />
        <Row className="due" label="Taxable sales" value={signedMoney(s.taxable_sales)} />
        {has(s.taxable_without_rate) && <Row label="Of which past sales with no rate recorded (not checked)" value={signedMoney(s.taxable_without_rate)} />}
        <Row label="Sales tax charged" value={signedMoney(s.tax_charged)} />
        {has(s.tax_refunded) && <Row label="Sales tax refunded to customers" value={minus(s.tax_refunded)} />}
        {has(s.tax_corrected) && <Row label="Sales tax on reversed sales" value={minus(s.tax_corrected)} />}
        {has(s.tax_kept_on_reversed) && <Row label="Collected on reversed sales" note="Stays due until it goes back to the customer" value={signedMoney(s.tax_kept_on_reversed)} />}
        {has(s.tax_returned_on_reversed) && <Row label="Of that, returned to customers in this period" value={minus(s.tax_returned_on_reversed)} />}
        <Row className="due" label="Sales tax collected, net" value={signedMoney(s.tax_collected)} />
        <Row label="Worked out on the period’s totals" value={signedMoney(s.sales_tax_computed)}
          note={has(s.tax_without_rate) ? `Includes ${money(s.tax_without_rate)} of past sales with no rate recorded, as collected` : null} />
        {has(s.reversed_sale_tax) && <Row label={Number(s.reversed_sale_tax) > 0 ? 'Added: tax held on reversed sales' : 'Taken off: tax returned on reversed sales'}
          value={Number(s.reversed_sale_tax) > 0 ? signedMoney(s.reversed_sale_tax) : minus((-Number(s.reversed_sale_tax)).toFixed(2))} />}
        {has(s.excess_collected) && <Row label="Collected above that (excess tax)" value={signedMoney(s.excess_collected)} />}
        {has(s.rounding_shortfall) && <Row label="Collected below that (rounding)" value={signedMoney(s.rounding_shortfall)} />}
        {has(s.kept_deposit_tax) && <Row label="Tax you noted on retained deposits" value={signedMoney(s.kept_deposit_tax)} />}
        {has(s.adjustments) && <Row label="Your adjustments" value={signedMoney(s.adjustments)} />}
        {(has(s.use_tax_state) || has(s.use_tax_local) || undecided > 0) && <Row label={undecided && useTax ? 'Known use tax on your own purchases' : 'Use tax on your own purchases'}
          value={undecided && !useTax ? 'Unknown' : signedMoney(useTax.toFixed(2))}
          note={undecided ? `${counted(undecided, 'purchase is', 'purchases are')} waiting for your use tax decision` : null} />}
        {has(s.late_refund_tax) && <Row label="Tax refunded after 90 days, not deducted" value={signedMoney(s.late_refund_tax)} />}
        <Row className="total" label="Estimated amount due" value={undecided && !has(s.estimated_due) ? 'Unknown' : signedMoney(s.estimated_due)}
          note={undecided ? 'Does not include use tax that is waiting for your decision' : null} />
      </dl>
      <p className="pos-muted">An estimate from your records, before vendor’s compensation, penalty or interest. The return decides the amount.</p>

      {report.jurisdictions.length > 0 && (
        <>
          <h3>By county and rate</h3>
          <ul className="pos-lines">
            {report.jurisdictions.map((j) => (
              <li key={`${j.scope}-${j.state}-${j.county_code}-${j.state_rate}-${j.local_rate}`} data-testid="tax-county">
                <div className="pos-line-head">
                  <span>
                    {j.scope === 'GA' ? `County ${j.county_code}` : j.scope === 'OUTSIDE' ? `Outside Georgia (${j.state})` : 'County not recorded'}
                    {j.locations.length > 0 && ` · ${j.locations.join(', ')}`}
                    <small>{j.local_rate === null ? 'Rate not recorded' : `State ${percentOf(j.state_rate)} + local ${percentOf(j.local_rate)}`}</small>
                    <small>Taxable {signedMoney(j.taxable_sales)} · exempt {signedMoney(j.exempt_sales)}
                      {j.local_tax_computed !== null && j.scope === 'GA' ? ` · local tax on the total ${signedMoney(j.local_tax_computed)}` : ''}</small>
                  </span>
                  <strong>{signedMoney(j.tax_collected)}</strong>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {report.use_tax_lines.length > 0 && (
        <>
          <h3>Use tax lines on the return</h3>
          <dl className="pos-totals">
            {report.use_tax_lines.map((u) => (
              <Row key={`${u.reason_code}-${u.county_code}`} label={u.county_code === '000' ? 'State use tax' : `Local use tax, county ${u.county_code}`} note={`Reason code ${u.reason_code}, jurisdiction ${u.county_code}`} value={signedMoney((Number(u.state_tax) + Number(u.local_tax)).toFixed(2))} />
            ))}
          </dl>
        </>
      )}

      {report.customer_money.length > 0 && (
        <div data-testid="tax-owed-back">
          <h3>Overpayments and corrections</h3>
          <ul className="pos-lines">
            {report.customer_money.map((m) => (
              <li key={m.sale_id}><Link to={`${POS}/sales/${m.sale_id}`}>Sale #{m.sale_id}</Link> of {dayText(m.date)} · unapplied amount {money(m.amount)}
                {m.reversed && ` · reversed sale${Number(m.tax_in_it) ? `, ${money(m.tax_in_it)} of it sales tax still counted as due` : ''}${Number(m.tax_not_counted) ? `, ${money(m.tax_not_counted)} of it tax on a sale this worksheet does not count` : ''}`}</li>
            ))}
          </ul>
          <p className="pos-muted">Return the money, or correct the payment record if it was never received.</p>
        </div>
      )}

      {(report.deposits.held.length > 0 || report.deposits.kept.length > 0) && (
        <>
          <h3>Deposits at the end of the period</h3>
          <p className="pos-muted">Money on sales not completed yet. No sales tax is counted on it. When tax on a deposit is due has not been verified.</p>
          <ul className="pos-lines">
            {report.deposits.held.map((h) => (
              <li key={h.sale_id}><Link to={`${POS}/sales/${h.sale_id}`}>Sale #{h.sale_id}</Link> · {money(h.amount)} held · {h.terms === 'REFUNDABLE' ? 'refundable' : h.terms === 'NON_REFUNDABLE' ? 'non-refundable: tax not verified' : 'terms not recorded'}</li>
            ))}
            {report.deposits.kept.map((k) => (
              <li key={`kept-${k.sale_id}-${k.forfeited_on}`}><Link to={`${POS}/sales/${k.sale_id}`}>Sale #{k.sale_id}</Link> · {money(k.amount)} retained on {dayText(k.forfeited_on)} · {k.tax_review === 'REVIEWED' ? `tax reviewed${k.tax_noted ? `, ${money(k.tax_noted)} noted` : ''}` : 'waiting for your tax review'}</li>
            ))}
          </ul>
        </>
      )}
      {report.left_out.reopened.length > 0 && (
        <>
          <h3>Left out: reopened sales</h3>
          <ul className="pos-lines">{report.left_out.reopened.map((x) => <li key={x.sale_id}><Link to={`${POS}/sales/${x.sale_id}`}>Sale #{x.sale_id}</Link> of {dayText(x.sale_date)} · {money(x.total)}, tax {money(x.tax_total)} · {x.status === 'OPEN' ? 'not completed again' : 'cancelled'}</li>)}</ul>
        </>
      )}
      {report.left_out.late_refunds.length > 0 && (
        <>
          <h3>Not deducted: goods returned after 90 days</h3>
          <ul className="pos-lines">{report.left_out.late_refunds.map((x) => <li key={x.key}><Link to={`${POS}/sales/${x.sale_id}`}>Sale #{x.sale_id}</Link> · refunded {dayText(x.on)} · tax {signedMoney(x.tax)}</li>)}</ul>
        </>
      )}
    </div>
  );
}

export default function FinanceTax() {
  const today = businessToday();
  const [query, setQuery] = useState({ first: lastMonth(today), last: lastMonth(today), basis: 'ACCRUAL' });
  const [shown, setShown] = useState(null);
  const [report, setReport] = useState(null);
  const [periods, setPeriods] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (p) => {
    setLoading(true);
    setError(null);
    setShown(p);
    try {
      const [made, list] = await Promise.all([financeAPI.taxReport(p), financeAPI.taxPeriods({ basis: p.basis })]);
      setReport(made);
      setPeriods(list);
    } catch (e) { setReport(null); setError(failure(e).code === 'NO_ANSWER' ? 'No answer from the server. Nothing is shown rather than an old figure.' : failure(e).message); }
    setLoading(false);
  }, []);
  useEffect(() => { load({ from: `${lastMonth(today)}-01`, to: monthEnd(lastMonth(today)), basis: 'ACCRUAL' }); }, [load, today]);

  const show = (e) => {
    e.preventDefault();
    load({ from: `${query.first}-01`, to: monthEnd(query.last), basis: query.basis });
  };
  const open = (p) => {
    const basis = p.basis || shown.basis;
    setQuery({ first: p.period_start.slice(0, 7), last: p.period_end.slice(0, 7), basis });
    load({ from: p.period_start, to: p.period_end, basis });
  };
  const reload = useCallback(() => load(shown), [load, shown]);

  return (
    <>
      <form data-filter className="pos-card" onSubmit={show}>
        <div className="pos-row">
          <Field label="First month"><input type="month" required max={today.slice(0, 7)} value={query.first} onChange={(e) => setQuery({ ...query, first: e.target.value, last: query.last < e.target.value ? e.target.value : query.last })} /></Field>
          <Field label="Last month"><input type="month" required max={today.slice(0, 7)} min={query.first} value={query.last} onChange={(e) => setQuery({ ...query, last: e.target.value })} /></Field>
          <Field label="Basis" wide><select value={query.basis} onChange={(e) => setQuery({ ...query, basis: e.target.value })}>
            {Object.entries(basisName).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select></Field>
          <button type="submit" className="pos-button primary" disabled={loading}>{loading ? 'Loading…' : 'Show'}</button>
        </div>
        <p className="pos-muted">{periods?.elected_basis
          ? `Your filed returns use the ${periods.elected_basis.toLowerCase()} basis.`
          : 'No return is recorded yet. The basis of the first return is the one the state holds you to; confirm it before you file.'}</p>
      </form>
      {error && <Notice kind="error">{error}</Notice>}
      {report && <Worksheet report={report} />}
      {report && <FinanceTaxFiling key={`${report.period.from}-${report.period.to}-${report.basis}`} report={report} reload={reload} />}
      {report && <FinanceTaxEntries key={`${report.period.from}-${report.period.to}`} from={report.period.from} to={report.period.to} reload={reload} />}
      {report && <Downloads params={{ from: report.period.from, to: report.period.to, basis: report.basis }} onError={setError} />}
      {periods && periods.periods.length > 0 && (
        <div className="pos-card" data-testid="tax-periods">
          <h2>Periods</h2>
          <ul className="pos-lines">
            {periods.periods.map((p) => (
              <li key={`${p.period_start}-${p.period_end}`}>
                <div className="pos-line-head">
                  <span>{periodName(p.period_start, p.period_end)} <TaxBadge status={p.status} />{p.changed_since_filing > 0 && <TaxBadge status="CHANGED" label="Changed since filed" />}
                    <small>{p.filed ? `Filed ${dayText(p.filed_on)}${p.revision > 1 ? `, amended (revision ${p.revision})` : ''} · paid ${money(p.paid)} · outstanding ${signedMoney(p.outstanding)}`
                      : `Due ${dayText(p.due_next_weekday)}${p.due_next_weekday !== p.due_on ? ` (the ${Number(p.due_on.slice(8))}th is a weekend)` : ''}${p.overdue ? ' (past)' : ''}${p.provisional ? ' · worksheet provisional' : ''}${p.undecided ? ` · ${withoutUseTax(p.undecided).toLowerCase()}` : ''}`}</small></span>
                  <strong>{p.filed ? money(p.reported_amount) : taxAmount(p.estimate_now, p.undecided)}</strong>
                </div>
                <button type="button" className="pos-link" onClick={() => open(p)}>Open {periodName(p.period_start, p.period_end)}</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

