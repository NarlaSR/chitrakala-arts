# Chitrakala Arts — Professional Application Quality Standard

Adopted by the owner 2026-12-24 (standing directive). Applies to the whole application, all current work and every future change: screens, reports, receipts, PDFs, e-mails, exports, validation and error messages, warnings and confirmations.

The objective is a production-quality commercial business application.

## 1. Professional judgment

- Take ownership of quality as a senior engineer, architect, product designer and reviewer.
- Evaluate every instruction, whoever wrote it, including drafts and recommendations from ChatGPT or the owner. When wording, a requirement or a design is poor, incomplete or wrong, say so before implementing it, give the reason and offer a better option. The owner decides.
- Look for missing business scenarios and edge cases without being asked.
- Passing automated tests is not, by itself, evidence of quality.

## 2. Wording rules

The "Standing instructions" in the root `CLAUDE.md` apply with these rules.

1. Use established business, accounting and inventory terms that a non-technical owner understands.
2. Name the thing, not the story of how it happened: "Unrecovered amount", not "Costs not got back".
3. Headings and labels are noun phrases. Buttons are a verb and an object ("Record refund"). Do not use first person or chat-style phrases ("Yes, stop").
4. One concept has one term everywhere (screen, report, export, receipt, message). Add new terms to the glossary.
5. A message states what happened, the effect on money or stock, and the next action. No internal codes, table names, enum values or ticket numbers.
6. Say each instruction once, where it is needed. Remove explanations that a clear label makes unnecessary.
7. Sentence case. US English and US date and currency formats.
8. Never state more than the system knows ("sent" is not "delivered"; "recorded" is not "paid").

## 3. Interaction rules

- State the financial or stock consequence, with the amount, before the action is confirmed.
- One confirmation per action. Do not ask the user to re-enter what the system already knows.
- Destructive or irreversible actions are labelled with what they do, and are visually distinct.
- No contradictory states: a message, badge, total and available actions agree.
- Every screen works on a phone without sideways scrolling and is usable by keyboard and screen reader (labels, focus, contrast, status announcements).

## 4. Review before any feature is called complete

| Area | Question |
|---|---|
| Functional | Does every path, including cancel, reverse and retry, work? |
| Business logic | Are amounts, rules and states right for a real business? |
| Wording | Would an accountant and a shop owner both accept every string? |
| Consistency | Same term, pattern, format and placement as elsewhere? |
| Mobile | Whole screen checked at phone width? |
| Accessibility | Labels, keyboard, focus, contrast, announcements? |
| Errors and recovery | Is the message actionable and the recovery safe? |
| Security and integrity | Authorization, privacy, atomicity, audit trail? |
| Regression | What else uses this, and was it checked? |

Read the screens, documents and messages as a user would. A passing test that asserts poor wording is not a reason to keep it.

## 5. Glossary

"Approved" terms come from the owner or an existing business decision. "Proposed" terms await the owner's approval in the consolidated UAT remediation and are not yet applied.

| Do not use | Use | Status |
|---|---|---|
| Got back | Amount recovered | Approved 2026-12-25; applied locally, not yet deployed |
| Not got back | Unrecovered amount | Approved 2026-12-25; applied locally, not yet deployed |
| Money got back / Record money got back | Recoveries / Record recovery | Approved 2026-12-25; applied locally, not yet deployed |
| Cancelled-shipment costs not got back | Net loss on cancelled shipments (Net recovery on cancelled shipments when more was recovered than paid in the period) | Approved 2026-12-25; applied locally, not yet deployed |
| Money kept by you | Deposit retained (deposits) / Amount retained (other payments) | Proposed |
| Still to return to the customer | Refund balance due | Proposed |
| Net sales with nothing missing | Net sales with complete cost data | Proposed |
| Profit cannot be stated yet | Profit unavailable: cost data incomplete | Proposed |
