# Chitrakala Arts — Engineering Guardrails

Version 1.1 | Prepared 2026-12-15 (US Eastern), amended the same day (separate reviewer) | Adopted by the owner 2026-12-15; applies from ARCH-POS-11

These rules apply to every change, not only POS. MUST/MUST NOT are mandatory. A ticket may narrow scope but may not waive a safeguard. If an approved business decision, existing instruction or technical constraint conflicts with these rules, identify the conflict before changing the affected behavior; obtain explicit approval for a material exception. `docs/BUSINESS_DECISIONS.md` is the authority for approved business policy; do not invent policy or treat assumptions as approved. Follow repository-specific instructions that are compatible with these rules.

## G1. Design before coding
- Read the ticket, applicable decisions, current code, schema, tests and prior implementation notes. Verify branch, worktree and HEAD; preserve unrelated work.
- Map affected workflows, states, actors, APIs, database objects, reports, documents and integrations. For each applicable invariant below, identify the expected behavior, failure case and test before implementation. Record exclusions and reasons.
- Trace the full lifecycle: create, edit, approve, complete, cancel, correct, reverse, retry, recover and subsequent transactions. Include zero, partial, multi-item, split, historical and already-reconciled cases where supported.
- Evaluate downstream behavior, not just the screen or endpoint being changed. A feature is not complete if a predictable next operation is impossible or unsafe.
- Decide routine low-risk UX/implementation choices; escalate material business, tax, irreversible data or security decisions. Do not silently expand scope. If a material decision is unresolved, isolate or disable the affected behavior and record the blocker.

## G2. Financial integrity (where applicable)
- Preserve original quotes, pricing, currency, discounts, tax basis/rate, payment amounts, transaction dates, source references and historical snapshots. Never silently reprice or recalculate historical records.
- Use integer minor units or exact decimal arithmetic consistently. Validate precision, signs, limits and rounding. Allocate across quantities, lines and payments exactly; handle final rounding remainder. Never create or lose money through rounding.
- Distinguish gross sales, discounts, net revenue, tax liability, deposits, cash movements, fees, COGS, expenses, inventory valuation and profit. Do not count the same event twice. Missing cost/FX is unknown, not zero; label incomplete or provisional results.
- Distinguish actual money movement from correction of an erroneous entry. No fictitious refunds, payments or bank matches. Require authorization, reason, evidence and links to original records for corrections. Use compensating entries or audited lifecycle transitions; do not delete history or rewrite issued receipts.
- Preserve effective transaction dates and reporting periods through corrections and recompletion. Distinguish actual business date, posting date and audit timestamp; do not silently shift filed periods. Flag adjustments to closed/filed periods for owner review.
- For refunds/adjustments, validate cumulative eligibility, original tax basis, quantity, discounts, delivery, split tenders, earlier adjustments and settlement status. Protect matched transactions; document a safe alternative for excluded cases.
- External payment/refund execution remains manual under approved policy. Record verified evidence; never imply that recording triggers a transfer. On uncertain outcomes, instruct users to check before retrying, not to pay again.
- Apply approved tax/fee/FX policy and effective dates. Do not invent tax rules, rates or accounting treatment. Block or explicitly flag unresolved tax treatment; keep jurisdiction-specific verification as a release gate. Never automate filing without explicit approval.

## G3. Inventory and order lifecycle
- Distinguish artwork catalogue/size from physical inventory unit, order request, sale and shipment. Preserve SKU and historical associations. Public availability must reflect eligible physical stock and approved made-to-order rules.
- Only eligible units can be held, sold or released. Transfer reservations atomically. Prevent double-selling, duplicate holds/movements, cross-request inventory and overselling. Enforce actual unit eligibility, not merely existence of some eligible unit.
- Physical custody and financial status are distinct. Correcting a payment must not imply an artwork has physically returned. Never release customer-held or uninspected/damaged stock into availability. Verify physical recovery, inspection and disposition when required.
- Preserve sold units and legitimate later movements; reverse errors only when the state/history permits. Record audited compensation, not fabricated movements.
- Partial fulfillment must explicitly resolve remaining quantities/reservations; retain a safe subsequent purchase or close/release path. Keep order and sale statuses consistent. Protect historical orders and the public inquiry-first workflow.

## G4. Transactions, retries and concurrency
- Group related writes in one transaction where atomicity is required. Verify all-or-nothing behavior on injected failures. Apply deterministic lock ordering, appropriate constraints and atomic server-side checks; do not rely on UI state or stale prechecks.
- Every money/inventory/irreversible operation must have a retry strategy: stable idempotency key and payload identity, safe identical replay, rejection of conflicting replay, and recovery after a lost response/reload. Consider independent requests with different keys for the same external event; enforce business uniqueness without blocking legitimate splits.
- Test concurrent actions on the same resource, including competing transitions (e.g. cancel vs. fulfill, activation vs. legacy fulfillment, close remainder vs. follow-on). Verify final state, amounts, audit/movement counts and absence of partial changes, not just HTTP responses.
- Guard against direct API misuse, malformed inputs, stale state, unauthorized IDs and alternate routes. For critical database invariants use constraints/guards where appropriate and test direct SQL, including late inserts and zero-value rows. State explicitly which safeguards are application-only; do not claim database protection that does not exist.

## G5. Security, privacy and documents
- Enforce owner/staff authorization server-side for reads and writes, including alternate endpoints, exports and historical records. Hide confidential costs, margins, fees, staff data and internal notes from public/customer outputs. UI hiding is not authorization.
- Preserve verified business details. Do not invent contacts, addresses, customer terms or translations. Use synthetic/redacted evidence; no credentials, real customer/bank data or production backups in source control or evidence bundles. Never weaken existing security to make a test pass.
- Customer receipts: immutable numbers and snapshots; issue only after financial commit; distinguish partial/final/refund/corrected documents. Prevent duplicate issuance and distribution of voided/superseded receipts; retain authorized audit retrieval. Delivery failure must not reverse a sale. Provider acceptance is not confirmed delivery. Require confirmed readable wording when rendering fails.
- Dependencies/fonts: prefer existing libraries; document source, version, license and distribution obligations. Obtain approval for new material dependencies or external services.

## G6. Migration, deployment and data safety
- No hosted DB writes, activation, reservation, payment, send to real recipients, publish, push, merge, deploy or destructive cleanup without explicit authorization for that action/environment. Use isolated local/scratch databases and mocked external services. Never infer approval from a passing test or Jira status.
- Confirm exact target DB/environment and migration history. Additive changes preferred; do not edit an applied migration. Amend unreleased migrations only after confirming none of the target environments have applied them; rebuild stale scratch databases. Preserve production records, IDs, images, SKUs and historical prices.
- Review schema diff, migration hashes/operation approvals, old/new application compatibility, existing schema profiles, DB versions and data-preserving rollback. Test apply, repeat apply, refusal with data, empty rollback and reapply, as applicable. Never use destructive rollback after real financial/inventory records exist; prefer compatible app rollback/forward repair. Explicitly evaluate irreversible feature activation and rollback operability.
- Before a hosted release, verify backup and restore, migration/version compatibility (including production PostgreSQL version), CI and deployment triggers, staging acceptance, secrets/roles, and production smoke plan. Keep unresolved release gates visible; activation is separately approved. No bulk repricing, import or reconciliation writes unless separately authorized.

## G7. Test integrity and evidence
- Establish baseline; test normal, boundary, negative, concurrency, recovery, permissions and downstream cases. Use realistic fixtures, verify expected amounts independently, and assert durable state/audit counts. Include actual customer workflow, not merely helper behavior.
- Never delete, skip, narrow, weaken or rewrite a failing test to get green. A genuinely obsolete expectation may change only with documented old/new behavior, reason, policy/requirement and equivalent or stronger coverage; fix broken setup instead of dropping a supported scenario. Disclose failures and fixes. Restore temporary test manifests/configuration.
- Run targeted tests while building; run applicable broad regressions on the final code after substantive changes. Record exact suites, pass/fail/skip counts, environment/profile, final HEAD plus uncommitted diff state, build and checks. Do not present earlier runs as final or simulated email/phone/print as real. If a test cannot run, state why and the remaining risk.
- Inspect entire desktop and mobile screens, including long/empty/error/recovery states and owner/staff restrictions. Cross-check totals, counts, labels, currency, status, buttons and available actions against persisted state. Inspect actual PDF pages and totals, pagination and scripts. Correct misleading labels and obvious low-risk usability issues before review.

## G8. Scope and independent challenge
- Reuse services and UI patterns; avoid unrelated refactoring, overengineering and extra infrastructure. Do not hide missing essential workflow behind a future ticket without explicit agreement.
- Before submission, perform a distinct adversarial self-review: try to break the implementation using G1–G7, compare the code/diff and tests against all acceptance scenarios, and resolve confirmed defects. For financial, inventory, security and migration changes, validation by a separate adversarial reviewer agent is MANDATORY where one is available; document any exception. For other changes use one if available and permitted. Otherwise explicitly identify the review as self-review.
- Classify findings: BLOCKING (incorrect money, data, security, inventory, lifecycle or required behavior), MINOR (small safe UX fix), DEFER (nonessential enhancement with rationale). Fix blockers and easy relevant minor issues locally; record deferrals. Escalate genuine unresolved blockers rather than claim done.
- Independent ChatGPT/owner acceptance remains required. Do not commit unless explicitly authorized; no hosted actions follow automatically from local acceptance.

## G9. Professional quality
Apply `CHITRAKALA_PROFESSIONAL_QUALITY_STANDARD.md` to every user-facing change. Challenge flawed wording, requirements or design from any source before implementing. Unprofessional or misleading wording on a money or stock action is a blocking finding, not polish. Apply also the "Standing instructions" in the root `CLAUDE.md` (independent judgment, full-journey review, wording rules).
