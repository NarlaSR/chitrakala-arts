import React, { useState, useEffect, useCallback } from 'react';
import { invoicingAPI } from '../../services/api';
import { INVOICE_STATUS_LABELS, RECONCILIATION_LABELS, money, moneyMap, errorBody } from './invoicingUtils';
import { WarningList } from './shared';
import { ContentsSection, SetsSection } from './ContentsSections';
import { useLeaveWarning } from './unsaved';
import { ExpensesSection, AllocationSection, LandedCostSection } from './CostSections';
import { InvoiceSection, HistorySection } from './InvoiceSections';
import '../../styles/ShipmentInvoicing.css';

const SECTIONS = [
  ['contents', '1. Shipment and artwork contents'],
  ['sets', '2. Physical pieces and saleable sets'],
  ['invoice', '3. Supplier commercial invoice'],
  ['expenses', '4. Shipping and import expenses'],
  ['allocation', '5. Expense allocation'],
  ['landed', '6. Landed cost summary'],
  ['history', '7. Invoice history and documents'],
];

// ARCH-INV-11: the Invoices part of Shipment Details. It reads the shipment; it never changes it.
// `manifestKey` changes when artworks are added to or removed from a draft shipment, so the figures are reloaded.
export default function ShipmentInvoicing({ shipmentId, shipmentStatus, manifestKey }) {
  const [view, setView] = useState(null);
  const [invoices, setInvoices] = useState([]);
  const [problem, setProblem] = useState(null);
  const [opened, setOpened] = useState({}); // a panel stays mounted once opened, so unsaved typing is not lost
  const [shown, setShown] = useState({});
  useLeaveWarning();

  const refresh = useCallback(async () => {
    try {
      const [costing, list] = await Promise.all([invoicingAPI.getCosting(shipmentId), invoicingAPI.listInvoices(shipmentId)]);
      setView(costing);
      setInvoices(list);
      setProblem(null);
    } catch (e) {
      const body = await errorBody(e);
      setProblem(body.code === 'INVOICING_NOT_AVAILABLE'
        ? { unavailable: true, text: 'Invoicing is not set up on this database yet. Shipments and inventory work as usual.' }
        : { text: body.error || 'Invoices and costs could not be loaded.' });
    }
  }, [shipmentId]);

  useEffect(() => { refresh(); }, [refresh, shipmentStatus, manifestKey]);

  const toggle = (key) => {
    setOpened((o) => ({ ...o, [key]: true }));
    setShown((s) => ({ ...s, [key]: !s[key] }));
  };

  const current = [...invoices].reverse().find((i) => i.status === 'DRAFT') || [...invoices].reverse().find((i) => i.status === 'ISSUED');

  const body = (key) => {
    if (key === 'contents') return <ContentsSection view={view} />;
    if (key === 'sets') return <SetsSection shipmentId={shipmentId} view={view} refresh={refresh} />;
    if (key === 'invoice') return <InvoiceSection shipmentId={shipmentId} shipmentStatus={shipmentStatus} invoices={invoices} costing={view} refresh={refresh} />;
    if (key === 'expenses') return <ExpensesSection shipmentId={shipmentId} view={view} refresh={refresh} />;
    if (key === 'allocation') return <AllocationSection view={view} refresh={refresh} />;
    if (key === 'landed') return <LandedCostSection view={view} />;
    return <HistorySection shipmentId={shipmentId} invoices={invoices} />;
  };

  return (
    <div className="asd-card sinv-root" data-testid="shipment-invoicing">
      <h3 className="asd-section-title">Invoices and Landed Cost</h3>
      {problem && <div className={problem.unavailable ? 'asd-empty' : 'asd-error'} data-testid="sinv-problem">{problem.text}</div>}
      {problem && !problem.unavailable && <button type="button" className="btn-secondary" onClick={refresh}>Try again</button>}
      {view && !problem?.unavailable && (
        <>
          <div className="sinv-summary" data-testid="sinv-summary">
            <div>
              <span className="asd-meta-label">Invoice total</span>
              <span className="sinv-summary-value">
                {current ? (current.total_amount === null ? 'incomplete' : money(current.total_amount, current.currency)) : invoices.length ? 'No current invoice' : 'No invoice yet'}
              </span>
              {current && <span className="sinv-muted">{INVOICE_STATUS_LABELS[current.status]}{current.invoice_number ? ` · ${current.invoice_number}` : ''}</span>}
            </div>
            <div data-testid="sinv-reconciliation">
              <span className="asd-meta-label">Reconciliation</span>
              <span className="sinv-summary-value">{view.summary.status === 'RECONCILED' ? 'Reconciled' : 'Not reconciled'}</span>
              {Object.entries(RECONCILIATION_LABELS).map(([k, labels]) => (
                <span key={k} className={`sinv-muted${['RECONCILED', 'COMPLETE'].includes(view.summary.statuses[k]) ? '' : ' sinv-missing'}`}>
                  {labels[view.summary.statuses[k]]}
                </span>
              ))}
              <span className="sinv-muted">{view.summary.warnings.length ? `${view.summary.warnings.length} point(s) to check` : 'Nothing to check'}</span>
            </div>
            <div>
              <span className="asd-meta-label">Landed cost</span>
              <span className="sinv-summary-value">{moneyMap(view.summary.totals.landed)}</span>
              {view.summary.totals.landed_usd !== null && <span className="sinv-muted">{money(view.summary.totals.landed_usd, 'USD')} in total</span>}
            </div>
          </div>
          {view.summary.warnings.length > 0 && (
            <details className="sinv-party">
              <summary>Points to check ({view.summary.warnings.length})</summary>
              <WarningList title="Nothing is changed automatically" items={view.summary.warnings} />
            </details>
          )}
          {SECTIONS.map(([key, label]) => (
            <section className="sinv-section" key={key}>
              <button type="button" className="sinv-section-head" aria-expanded={!!shown[key]} onClick={() => toggle(key)}>
                <span>{label}</span>
                <span aria-hidden="true">{shown[key] ? '−' : '+'}</span>
              </button>
              {opened[key] && <div className="sinv-section-body" hidden={!shown[key]}>{body(key)}</div>}
            </section>
          ))}
        </>
      )}
    </div>
  );
}
