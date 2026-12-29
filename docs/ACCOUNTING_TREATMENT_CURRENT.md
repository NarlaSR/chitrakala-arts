# Accounting treatment as implemented (ARCH-POS-14, decision D-6)

Recorded 2026-12-26. This describes what the software does today. It is **not** an accounting policy, it has not been reviewed or approved by an accountant, and nothing here was changed under D-6. The questions at the end are for a later review.

The point of sale is not released. No figure from it has been used in a filed return.

## 1. Owner money

| Entry | How it is treated |
|---|---|
| Operating expense paid with **business money** | An operating expense. Reduces operating profit on the date spent. |
| Operating expense paid with the **owner’s own money** (“Paid from”: owner) | Reduces operating profit in the same way. It is left out of bank matching, because it did not leave a business account. No amount owed to the owner, loan or capital contribution is recorded for it. |
| **Money the owner puts into the business** | Money coming in. Not sales and not profit. Listed under “Recorded, not an expense”. Matched to the bank deposit. It cannot be marked as paid from the owner’s own money. |
| Inventory purchase, capitalised freight, supplier settlement | Recorded, not operating expenses. A piece’s cost reaches profit through cost of goods sold. |

Sources: `server/finance/input.js`, `server/finance/report.js` (`expensesOf`), `server/finance/bankViews.js`.

## 2. Statement layout

The reports are management reports, not statutory financial statements. There is no balance sheet, trial balance or double-entry ledger.

- **Profit:** net sales (sales tax never included) − cost of goods sold = gross profit; less operating expenses, processing fees, inventory written off, use tax on own purchases, net loss on cancelled shipments, and tax penalties and interest, plus vendor’s compensation as recorded on filed returns = operating profit; plus retained deposits whose tax has been reviewed, less the tax noted on them = overall profit.
- **Money:** received on sales, returned to customers and tax paid to the state are shown apart from profit. Money received is not revenue until a sale is completed.
- **Reconciliation:** ties the profit report to the tax worksheet and lists differences.
- An unknown cost, rate or fee is unknown, never zero. It makes the report provisional and is listed.

## 3. Exchange rates and gains

- Every rupee amount needs a rate with its date and source to have a dollar value. Without one it is unknown.
- A cancelled-shipment cost is converted at the rate documented for the cost. A recovery takes off at most that dollar cost.
- Where the money got back is worth **more** in dollars than the cost it takes off (rupee rates moved), the difference is an exchange gain. It is **shown separately and not counted in profit**. The exports say “exchange gain, not counted (accounting not decided)”.
- Where it is worth **less**, only what was actually got back is taken off, so the shortfall stays in the loss.
- No other exchange gain or loss is calculated anywhere.

Source: `server/finance/cancelled.js`.

## 4. Questions for a later review

1. Should an expense paid with the owner’s own money also be recorded as owed to the owner, or as a contribution?
2. Is the management layout enough for the business’s filings, or is a balance sheet or ledger export needed?
3. How should a foreign exchange gain or loss on a recovery be reported, and in which period?
4. Are retained deposits income when retained, and is sales tax due on them? (Tax on deposits is already listed for verification with the Georgia Department of Revenue, POS5.)
5. Is leaving a retained deposit out of operating profit and adding it only in overall profit, after its tax review, the right presentation?
