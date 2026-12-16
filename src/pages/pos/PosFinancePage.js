// ARCH-POS-01 (POS-10, POS-11, POS-12): the owner's money screens: profit, spending, costs, written-off stock, the bank,
// sales tax and the books.
import React, { useState } from 'react';
import { PosShell, useRequireSeller } from './posShared';
import FinanceReport from './FinanceReport';
import FinanceExpenses from './FinanceExpenses';
import FinanceCosts from './FinanceCosts';
import FinanceStock from './FinanceStock';
import FinanceBank from './FinanceBank';
import FinanceTax from './FinanceTax';
import FinanceBooks from './FinanceBooks';

const views = [['report', 'Profit'], ['expenses', 'Expenses'], ['costs', 'Costs'], ['stock', 'Losses'], ['bank', 'Bank'], ['tax', 'Tax'], ['books', 'Books']];

export default function PosFinancePage() {
  const { ready } = useRequireSeller({ ownerOnly: true });
  const [view, setView] = useState('report');
  if (!ready) return null;
  return (
    <PosShell title="Profit and costs">
      <div className="pos-methods pos-views money-views" role="tablist" aria-label="Money screens">
        {views.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={view === key} className={`pos-button${view === key ? ' selected' : ''}`} onClick={() => setView(key)}>{label}</button>
        ))}
      </div>
      {view === 'report' && <FinanceReport openCosts={() => setView('costs')} />}
      {view === 'expenses' && <FinanceExpenses />}
      {view === 'costs' && <FinanceCosts />}
      {view === 'stock' && <FinanceStock />}
      {view === 'bank' && <FinanceBank />}
      {view === 'tax' && <FinanceTax />}
      {view === 'books' && <FinanceBooks />}
    </PosShell>
  );
}
