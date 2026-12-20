'use strict';
// ARCH-POS-01 (POS-11): what kind of record may explain a statement line. Disputed money (principal), processing fees and
// other operating costs are kept apart, and disputed money is never set aside as a transfer. The database holds the same
// rules on its own (pos01_check_match).
const { isFeeOn, DISPUTE } = require('./bankStatement');

const disputeText = (description) => DISPUTE.test(String(description || ''));
const cost = (r, ...categories) => r.what === 'expense' && r.nature === 'OPERATING' && (!categories.length || categories.includes(r.category));
const refund = (r) => r.what === 'payment' && r.kind === 'REFUND';

// line: { source, type, description, minor (signed, in cents) }. record: { what, kind, nature, category }.
function explains(line, record) {
  if (line.source !== 'CHASE') {
    if (line.minor < 0 && disputeText(line.description)) return refund(record) || cost(record, 'CHARGEBACK', 'PAYMENT_PROCESSING');
    return true;
  }
  if (isFeeOn(line.description) || line.type === 'FEE') return cost(record, 'PAYMENT_PROCESSING');
  if (line.type === 'SALE') return record.what === 'payment' && record.kind !== 'REFUND';
  if (line.type === 'REFUND') return refund(record);
  if (line.type === 'CHARGEBACK') return refund(record) || cost(record, 'CHARGEBACK');
  return refund(record) || cost(record);
}

const SAYS = {
  SALE: 'A card sale is matched to payments.',
  REFUND: 'A card refund is matched to refunds recorded on sales.',
  CHARGEBACK: 'A chargeback is matched to a refund, or to an expense of the category "Chargeback lost".',
  ADJUSTMENT: 'An adjustment is matched to a refund or an operating expense.',
  FEE: 'A fee is matched to an expense of the category "Payment processing".',
};
const says = (line) => {
  if (line.source !== 'CHASE') return 'Money taken back in a dispute is matched to a refund, or to an expense of the category "Chargeback lost" or "Payment processing".';
  return SAYS[isFeeOn(line.description) ? 'FEE' : line.type];
};

module.exports = { explains, says, disputeText };
