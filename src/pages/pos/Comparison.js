// ARCH-POS-01 (POS-6): a held sale's figures beside what today's tax rate would give. Nothing is changed by looking.
import React from 'react';
import { money } from './posShared';

const ROWS = [
  ['State rate', (f) => `${f.state_rate_percent}%`], ['Local rate', (f) => `${f.local_rate_percent}%`],
  ['Sales tax', (f) => money(f.tax_total)], ['Total', (f) => money(f.total)], ['Still to collect', (f) => money(f.to_collect)],
];

export default function Comparison({ preview }) {
  return (
    <>
      <table className="pos-compare">
        <thead><tr><th /><th>Held</th><th>Today</th></tr></thead>
        <tbody>{ROWS.map(([label, show]) => <tr key={label}><th>{label}</th><td>{show(preview.held)}</td><td>{show(preview.current)}</td></tr>)}</tbody>
      </table>
      {preview.below_collected && <p className="pos-muted">Today’s total is less than the {money(preview.collected)} already taken, so it cannot be applied. Return the difference first, or complete at the held rate.</p>}
    </>
  );
}
