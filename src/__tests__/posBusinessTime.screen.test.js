// ARCH-POS-14 (L1): what the refunds report says when a refund recorded for the dates shown was voided later.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { MemoryRouter } from 'react-router-dom';
import { RefundReport } from '../pages/pos/PosOwnerPage';
import { salesAPI } from '../services/api';
import { auditNotes } from '../utils/businessTime';

jest.mock('../services/api', () => ({ salesAPI: { refundReport: jest.fn() }, adminAPI: {}, financeAPI: {}, default: {} }));

const voided = (id, amount) => ({
  id, sale_id: 4, amount, method: 'ZELLE', reference: `SYN-${id}`, refunded_on: '2026-12-31', voided_on: '2027-01-02',
  refund_reason: 'Synthetic: returned', created_by: 'owner', reason: 'Synthetic: never sent', evidence: 'Synthetic: statement', voided_by: 'owner',
});
const report = (list) => ({
  totals: {
    refunded: '0.00', tax_refunded: '0.00', goods_refunded: '0.00', by_method: {}, kept: '0.00', cash_refunds: 0, bank_expected: 0,
    matched_to_bank: 0, unmatched_to_bank: 0, voided_from_period: list.length,
    voided_from_period_amount: list.reduce((sum, v) => sum + Number(v.amount), 0).toFixed(2),
  },
  refunds: [], voided_refunds: list, returns: [], kept: [], reopened_sales: [],
  net: { money_received: '0.00', money_returned: '0.00', net_money: '0.00', sales: 0, sales_total: '0.00', sales_tax_charged: '0.00', sales_tax_refunded: '0.00', net_sales_tax: '0.00' },
});
global.IS_REACT_ACT_ENVIRONMENT = true;
let container; let root;
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const show = async (list) => {
  salesAPI.refundReport.mockResolvedValue(report(list));
  container = document.createElement('div'); document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root.render(<MemoryRouter><RefundReport /></MemoryRouter>); });
  await act(async () => { container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  expect(container.textContent).toContain('Refunds paid');
  return container.textContent;
};

test('one voided refund: the amount, that it is not in the totals, and both of its dates', async () => {
  const text = await show([voided(1, '50.00')]);
  expect(text).toContain('A refund of $50.00 recorded for these dates was voided later because no money moved. It is not in the totals. A total you saw before it was voided may have included it.');
  expect(text).toContain('Recorded for Dec 31, 2026 · voided Jan 2, 2027');
});

test('several voided refunds are counted and totalled', async () => {
  expect(await show([voided(1, '50.00'), voided(2, '20.00')])).toContain('2 refunds totalling $70.00 recorded for these dates were voided later');
});

test('no voided refund, no notice', async () => {
  expect(await show([])).not.toContain('voided later');
});

test('the shipment’s own audit lines show business time; other text is left as it is', async () => {
  await show([]);
  const notes = 'Fragile, packed 2027-01-01T02:30:00.000Z\nCancelled by owner at 2027-01-01T02:30:00.000Z: duplicate of 2027-01-01T02:30:00.000Z';
  expect(auditNotes(notes)).toBe('Fragile, packed 2027-01-01T02:30:00.000Z\nCancelled by owner at Dec 31, 2026, 9:30 PM ET: duplicate of 2027-01-01T02:30:00.000Z');
  expect(auditNotes('Marked Shipped by owner at 2027-07-01T16:00:00.500Z: departure date unknown (not recorded)'))
    .toBe('Marked Shipped by owner at Jul 1, 2027, 12:00 PM ET: departure date unknown (not recorded)');
  expect(auditNotes(null)).toBe('');
});
