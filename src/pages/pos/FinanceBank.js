// ARCH-POS-01 (POS-11): bank and card statements against the records (owner only).
import React, { useState } from 'react';
import FinanceBankMatch from './FinanceBankMatch';
import FinanceBankImport from './FinanceBankImport';
import FinanceBankMatches from './FinanceBankMatches';
import FinanceBankSummary from './FinanceBankSummary';

const views = [['match', 'To match'], ['import', 'Import'], ['matched', 'Matched'], ['summary', 'Summary']];

export default function FinanceBank() {
  const [view, setView] = useState('match');
  return (
    <>
      <div className="pos-methods pos-views bank-views" role="tablist" aria-label="Bank screens">
        {views.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={view === key} className={`pos-button${view === key ? ' selected' : ''}`} onClick={() => setView(key)}>{label}</button>
        ))}
      </div>
      {view === 'match' && <FinanceBankMatch onImport={() => setView('import')} />}
      {view === 'import' && <FinanceBankImport />}
      {view === 'matched' && <FinanceBankMatches />}
      {view === 'summary' && <FinanceBankSummary />}
    </>
  );
}
