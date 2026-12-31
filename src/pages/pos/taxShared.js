// ARCH-POS-01 (POS-12): what the tax and books screens share. Every figure comes from the server; nothing is worked out here.
import React from 'react';
import { financeAPI } from '../../services/api';
import { failure } from './posShared';

export const basisName = { ACCRUAL: 'Accrual: by sale date', CASH: 'Cash: by the date money arrived' };
export const statusName = {
  PROVISIONAL: 'Provisional', COMPLETE: 'Nothing unresolved', FINAL: 'Nothing unresolved', NOT_FILED: 'Not filed',
  UNPAID: 'Filed, not paid', PARTLY_PAID: 'Filed, partly paid', PAID: 'Filed and paid', OVERPAID: 'Overpaid', NOTHING_DUE: 'Filed, nothing due',
};
export const TaxBadge = ({ status, label }) => <span className={`pos-badge tax-${status}`}>{label || statusName[status] || status}</span>;

const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (day) => `${monthNames[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
export const periodName = (from, to) => (from.slice(0, 7) === to.slice(0, 7) ? monthName(from) : `${monthName(from)} – ${monthName(to)}`);
export const monthEnd = (month) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
// A rate is stored as a fraction.
export const percentOf = (rate) => `${Number((Number(rate) * 100).toFixed(4))}%`;

// Saves a file under the name the server gave it, which says whether it was provisional.
export async function saveFile(request, onError) {
  try {
    const response = await request();
    const name = /filename="([^"]+)"/.exec(response.headers['content-disposition'] || '');
    const url = window.URL.createObjectURL(response.data);
    const link = document.createElement('a');
    link.href = url;
    link.download = name ? name[1] : 'chitrakala-export.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The browser may still be reading the file when click() returns, so its address is released later, not at once.
    window.setTimeout(() => window.URL.revokeObjectURL(url), 60000);
  } catch (e) {
    onError(failure(e).code === 'NO_ANSWER' ? 'No answer from the server, so no file was saved.' : 'The file could not be made. Nothing was saved.');
  }
}

export const exportNames = [
  ['sales', 'Sales and tax entries'], ['tax-liabilities', 'Tax by county'], ['payments', 'Payments'], ['refunds', 'Refunds'],
  ['use-tax', 'Use tax purchases'], ['tax-adjustments', 'Tax adjustments'], ['deposit-tax', 'Retained deposit tax'],
  ['expenses', 'Expenses'], ['cogs', 'Cost of goods sold'], ['filings', 'Filings and tax paid'], ['reconciliation', 'Reconciliation'],
];

export function Downloads({ params, onError }) {
  return (
    <div className="pos-card">
      <h2>Files for your accountant</h2>
      <p className="pos-muted">CSV files of these dates as the records stand now. A file name ending PROVISIONAL has something unresolved. They have no customer columns and no bank statement text. Descriptions, notes, reasons and custom titles you typed are left out; each row has its entry number to look them up here.</p>
      <p><strong>Read each file before you send it to anyone.</strong> The seller and reference columns keep what you typed there. Email addresses, telephone numbers and customers’ names are taken out where they are recognised, which is not certain: a nickname or a misspelled name can remain.</p>
      <p className="pos-muted">In the Reconciliation file, cogs is only the cost that is known (UNKNOWN when no sold work has one): missing_cost_lines counts the sold lines with none, and the Cost of goods sold file marks each as UNKNOWN.</p>
      <p className="pos-muted">In the Payments file, an empty fee is unknown, not zero: COMPLETE there means every payment is verified, not that every fee is known.</p>
      <div className="tax-downloads">
        {exportNames.map(([name, label]) => (
          <button key={name} type="button" className="pos-button" onClick={() => saveFile(() => financeAPI.exportFile(name, params), onError)}>{label}</button>
        ))}
      </div>
    </div>
  );
}
