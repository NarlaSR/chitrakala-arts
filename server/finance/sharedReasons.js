'use strict';
// How the money reports count things in words, and the sentences that the profit report and the tax worksheet both give for
// one matter, worded once so that Books, which shows both, lists each once. A sale that can be named is named, so that a
// count can be traced to its records.
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const isAre = (n) => (n === 1 ? 'is' : 'are');

const named = (saleIds) => {
  const list = [...new Set(saleIds)].sort((a, b) => a - b);
  const shown = list.slice(0, 10).map((id) => `#${id}`).join(', ');
  return `${list.length === 1 ? 'sale' : 'sales'} ${shown}${list.length > 10 ? ` and ${list.length - 10} more` : ''}`;
};

const waitingForTaxReview = (saleIds) => (saleIds.length === 1
  ? `1 retained deposit is waiting for your tax review (${named(saleIds)}). It is not counted in overall profit.`
  : `${saleIds.length} retained deposits are waiting for your tax review (${named(saleIds)}). They are not counted in overall profit.`);

const reversedWaitingForReview = (saleIds) => `${plural(saleIds.length, 'reversed retained deposit')} ${isAre(saleIds.length)} waiting for your tax adjustment review (${named(saleIds)}).`;

const useTaxUndecided = (n) => (n === 1
  ? '1 purchase is waiting for your use tax decision. Its tax is not counted.'
  : `${n} purchases are waiting for your use tax decision. Their tax is not counted.`);

const reopenedNotCompleted = (saleIds) => (saleIds.length === 1
  ? `1 reopened sale of this period is not completed again (${named(saleIds)}). It is left out.`
  : `${saleIds.length} reopened sales of this period are not completed again (${named(saleIds)}). They are left out.`);

module.exports = { plural, named, waitingForTaxReview, reversedWaitingForReview, useTaxUndecided, reopenedNotCompleted };
