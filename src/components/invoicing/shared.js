import React from 'react';
import labelCells from '../../utils/cellLabels';

export const Field = ({ label, hint, wide, children }) => (
  <label className={`sinv-field${wide ? ' sinv-field--wide' : ''}`}>
    <span className="sinv-label">{label}</span>
    {children}
    {hint && <span className="sinv-hint">{hint}</span>}
  </label>
);

export const Notices = ({ action }) => (
  <>
    {action.error && <div className="asd-error" role="alert">{action.error.text}</div>}
    {action.message && <div className="asd-success" role="status">{action.message}</div>}
  </>
);

// Shown on a form holding typing that has not been saved.
export const UnsavedNote = ({ dirty, changedElsewhere, onDiscard }) => (dirty ? (
  <p className="sinv-note sinv-missing" data-testid="sinv-unsaved">
    {changedElsewhere ? 'Unsaved changes. This record was changed elsewhere, so saving will be refused.' : 'Unsaved changes.'}{' '}
    <button type="button" className="sinv-link" onClick={onDiscard}>Discard changes</button>
  </p>
) : null);

// Complete, incomplete-or-damaged and not-verified sets, kept apart.
export const SetCondition = ({ condition }) => (condition ? (
  <p className="sinv-total" data-testid="sinv-set-condition">
    Verified complete sets: <strong>{condition.complete}</strong>
    {' · '}Incomplete or damaged: <strong>{condition.incomplete_or_damaged}</strong>
    {' · '}Not verified: <strong>{condition.not_verified}</strong>
    {' '}of <strong>{condition.sets}</strong>
    {condition.pieces_missing_or_damaged > 0 && <> · Pieces missing or damaged: <strong>{condition.pieces_missing_or_damaged}</strong></>}
    {condition.damaged_at_receipt > 0 && <> · Units damaged after arrival, before they were made available: <strong>{condition.damaged_at_receipt}</strong> (condition when shipped not established)</>}
    {condition.damaged_in_inventory > 0 && <> · Units marked damaged in inventory now: <strong>{condition.damaged_in_inventory}</strong></>}
  </p>
) : null);

export const WarningList = ({ title, items, tone = 'warn' }) => (items && items.length ? (
  <div className={`sinv-warnings sinv-warnings--${tone}`}>
    <strong>{title}</strong>
    <ul>{items.map((w) => <li key={`${w.code}-${w.message}`}>{w.message}</li>)}</ul>
  </div>
) : null);

// A joined money text ("INR 1,200.00 + USD 3.00") may break between amounts, never inside one.
export const Amounts = ({ text }) => text.split(/( \+ |, )/).map((part, i) => (
  // eslint-disable-next-line react/no-array-index-key
  i % 2 ? part : <span key={i} className="sinv-nowrap">{part}</span>
));

export const Table =({ head, children }) => (
  <div className="asd-table-wrap">
    <table className="asd-table sinv-table" ref={(table) => labelCells(table)}>
      <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>
);
