# Chitrakala Arts — Definition of Done

Version 1.1 | Prepared 2026-12-15 (US Eastern), amended the same day (separate reviewer) | Adopted by the owner 2026-12-15; applies from ARCH-POS-11

Mandatory checklist before requesting independent acceptance, applied with the "Standing instructions" in the root `CLAUDE.md`. Mark PASS / FAIL / N/A (reason), with short evidence references. A PASS requires actual verification, not an intention. A failed applicable item blocks acceptance unless the owner explicitly approves a safe deferral with a tracked action. This is a reusable gate, not a requirement to run every test for every minor change.

## A. Ready for independent review (Claude)

| ID | Required check | Evidence expected |
|---|---|---|
| D01 | Correct ticket, branch/worktree, baseline and scope; unrelated changes preserved | HEAD/status, scope summary |
| D02 | Relevant code/schema, decisions and prior findings reviewed; scenario matrix covers downstream impact and G1–G8 | Concise matrix, N/A reasons |
| D03 | Complete approved lifecycle including exceptional, cancellation, reversal/recovery and subsequent actions | Applicable tests and evidence |
| D04 | Financial totals, rounding, dates, currency, tax, deposits, adjustments and reporting are consistent; unknown costs clearly identified | Independent expected values, negative/boundary cases. For any change to a money figure, payment, tax or export: the cross-report reconciliation (`e2e/tests/pos14_reconciliation.test.js`) passes, and each new figure or surface is added to it |
| D05 | Inventory eligibility, custody, reservations, partial fulfillment and movements remain correct; no double-count/sell | State and movement assertions |
| D06 | Atomicity, idempotent replay, conflicting retry, duplicate external events and competing transitions are tested | Concurrency/recovery tests and final state |
| D07 | Owner/staff/public authorization and direct API/database bypasses evaluated; private data protected | Negative tests; guard layer stated |
| D08 | Migrations/version profiles, compatibility, hashes, rollback/data preservation and activation reviewed, where applicable | SQL diff, review and rehearsal evidence |
| D09 | No weakened or silently removed tests; changed assertions justified and equivalent coverage retained | Test diff summary, failures/fixes |
| D10 | Final applicable regressions, build and repository checks pass; skipped/not-run tests disclosed | Exact counts, profiles, final revision/diff state |
| D11 | Whole desktop/mobile screens and document pages inspected; totals, statuses, actions, empty/error states and readability checked | Affected screenshots/PDFs; real vs. simulated testing distinguished |
| D12 | Adversarial self-review complete; separate reviewer-agent validation for financial, inventory, security and migration changes, or a documented exception; blockers fixed, low-risk polish handled, nonessential deferrals explained | Findings and resolutions; reviewer report or exception |
| D13 | Living documents and decision/migration records updated; release dependencies and assumptions explicit | File/section references |
| D14 | Evidence uses synthetic/redacted data; no secrets, unauthorized hosted actions, commit or deployment | Safety statement and evidence ZIP |
| D15 | Every new or changed user-facing string, document and interaction meets `CHITRAKALA_PROFESSIONAL_QUALITY_STANDARD.md`: wording, terminology, consistency, accessibility, mobile layout | Review of actual screens/documents; glossary updates |

## B. Local acceptance and closure (ChatGPT / owner / Claude)

- [ ] ChatGPT independently evaluates available evidence and material risks; does not claim unseen evidence or unexecuted tests as independently verified.
- [ ] Required corrections verified, remaining safe deferrals explicitly recorded; no unresolved material defect silently accepted.
- [ ] Jira In Review comment captures material findings and decisions. Existing-ticket links, estimate in hours and tracker checked.
- [ ] Local commit explicitly authorized; Claude supplies commit hash, status and updated documents. Conditional authorization is bounded to the specified verification only.
- [ ] Jira closing comment includes scope, final commit(s), test results, deferred actions and production status. Owner confirms Done. Next ticket not started without authorization.

## C. Production readiness (not implied by local Done)

- [ ] Consolidated release prerequisites verified for the exact release revision and environment; current open blockers recorded.
- [ ] Staging acceptance, verified backups/restore, migration and safe rollback/forward-repair rehearsal, security and deployment trigger checks completed.
- [ ] Applicable tax/fee/FX/accounting decisions and real-device/provider tests verified; production data reconciliation planned and separately approved.
- [ ] Owner explicitly approves production actions and activation; post-release smoke/financial/inventory checks recorded.

## Required compact submission format

1. Ticket, revision, change summary and decisions (approved vs. assumption).
2. D01–D15 status: group PASS items; list every FAIL/N/A with reason and evidence reference.
3. Final test counts by suite/profile; build/check results; changed tests and failure resolutions.
4. Remaining blockers, release prerequisites, safe deferrals and recommended next action.
5. Evidence ZIP or actual local path, living document references, commit/hosted-action status.

Do not repeat the full guardrails in every report. Keep detail in the evidence and journal. Do not mark a ticket accepted or committed merely because this checklist is complete.
