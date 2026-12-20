// ARCH-POS-01 (POS-11): what the bank screens share. The server works out every state and figure.
import React from 'react';
import { signedMoney } from './financeShared';
import { methodName } from './posShared';

export const sourceName = { BANK: 'Bank', CHASE: 'Card processing' };
export const typeName = { SALE: 'card sale', REFUND: 'card refund', CHARGEBACK: 'chargeback', FEE: 'card fee', ADJUSTMENT: 'adjustment' };
export const stateName = {
  UNMATCHED: 'Not matched', PARTIAL: 'Part matched', MATCHED: 'Matched', SET_ASIDE: 'Explained, no record', EXCLUDED: 'Set aside',
};
export const settlementName = { AWAITING_DEPOSIT: 'Waiting for the deposit', PARTLY_SETTLED: 'Partly deposited', SETTLED: 'Deposited' };
export const reviewName = {
  CHARGEBACK: 'Chargeback: check it. Record the refund, or an expense of the category “Chargeback lost”, then match it.',
  UNEXPLAINED_DEDUCTION: 'Unexplained deduction: check it with Chase.',
  FEE_NOT_RECORDED: 'This fee is not recorded as a cost yet. Record it on the Expenses tab as payment processing, then match it.',
};
export const classificationName = {
  INTERNAL_TRANSFER: 'Transfer between my accounts', OWNER_FUNDING: 'Owner putting money in', OWNER_WITHDRAWAL: 'Owner taking money out',
  CASH_NOT_FROM_SALES: 'Cash that is not from a sale', NOT_BUSINESS: 'Not a business transaction',
  TAX_PAYMENT: 'Sales or use tax paid to the state', OTHER: 'Something else (say what)',
};

// How money out came to be counted as no cost.
export const leftAsName = (how) => (how === 'CANCELLED_OUT' ? 'cancelled out' : classificationName[how] || how);
export const StateBadge = ({ state }) => <span className={`pos-badge bank-${state}`}>{stateName[state] || state}</span>;

export const paymentName = (p) => `${p.kind === 'REFUND' ? 'Refund' : 'Payment'} · sale #${p.sale_id} · ${methodName[p.method]}`;

export function LineHead({ line }) {
  return (
    <div className="pos-line-head">
      <span>
        {line.description || '(no description)'}
        <small>{line.date} · {sourceName[line.source]} · {line.account}{line.type ? ` · ${typeName[line.type]}` : ''}{line.reference ? ` · ref ${line.reference}` : ''}{line.batch ? ` · batch ${line.batch}` : ''}</small>
        {line.fee !== null && line.fee !== undefined && <small>Fee {signedMoney(line.fee)} · net {signedMoney(line.net)}</small>}
        {line.note && <small>Recorded as a separate transaction: {line.note}</small>}
      </span>
      <strong>{signedMoney(line.amount)}</strong>
    </div>
  );
}
