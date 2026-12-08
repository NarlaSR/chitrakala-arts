import React from 'react';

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
    <table className="asd-table sinv-table">
      <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>
);
