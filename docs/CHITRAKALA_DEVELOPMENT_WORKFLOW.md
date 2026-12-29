# Chitrakala Arts — Development Workflow

Version 1.1 | Prepared 2026-12-15 (US Eastern), amended the same day (separate reviewer) | Adopted by the owner 2026-12-15; applies from ARCH-POS-11

Use with `CHITRAKALA_ENGINEERING_GUARDRAILS.md` (G1–G8) and `CHITRAKALA_DEFINITION_OF_DONE.md`. These are durable project standards, not a new implementation ticket. Keep the process lightweight; depth scales with risk. Aim for one implementation and zero or one independent correction cycle, not at the expense of correctness.

## 1. Architect / Jira preparation (ChatGPT + owner)
- Before a ticket prompt, review approved decisions, prior findings, current implementation status and relevant evidence. Identify dependencies, end-to-end scenarios, negative cases, invariants, downstream reporting and release implications. Separate existing features, new scope and deferred items.
- Provide only the current ticket: type, title, description with acceptance criteria/checklist, labels, other Jira details (verified Epic/Parent, priority, estimate in hours, existing ticket links only). Planned tickets are not linkable until created. Use Kanban statuses and actual supported link types.
- Owner creates To Do; provide transition comment for In Progress; owner confirms. Then supply ONE consolidated Claude prompt with model/effort, ticket-specific scenario matrix/acceptance and scope boundaries. Reference the permanent guardrails rather than copying them into every prompt. Include current tracker and any open critical dependencies. Exceptions to Jira sequencing require explicit owner approval and later reconciliation.

## 2. Claude preflight and design (before edits)
- Read root `CLAUDE.md` (including its "Standing instructions"), these documents including `CHITRAKALA_PROFESSIONAL_QUALITY_STANDARD.md`, applicable decisions, ticket and relevant source/tests. Confirm correct worktree, branch, HEAD, status and environment; stop on unexpected changes that could be overwritten.
- Create a short, ticket-local plan with the following matrix (group equivalent cases; use N/A with reason):

| Scenario / invariant | Expected outcome | Enforcement (UI/API/DB) | Test/evidence | Downstream impact |
|---|---|---|---|---|
| Normal lifecycle | ... | ... | ... | ... |
| Boundary/partial/zero/historical | ... | ... | ... | ... |
| Cancel/correct/reverse/subsequent action | ... | ... | ... | ... |
| Retry/concurrent/invalid/unauthorized | ... | ... | ... | ... |
| Reports, integration, migration/rollback | ... | ... | ... | ... |

- Explicitly assess applicable G1–G8. Identify business assumptions and decisions before coding. For routine decisions, document and proceed; material unresolved policy/security/irreversible changes require approval for the affected work. Continue unrelated safe work if possible. No mandatory second design approval for routine implementation.

## 3. Implementation and local verification (Claude)
- Reuse established services, guards and UI. Implement complete approved lifecycle, including compensating actions and subsequent operations where relevant. Avoid unrelated changes.
- Run targeted tests, including negative and race cases, as components are built. Use isolated databases, synthetic data and mocks; no hosted effects. Fix failures at the root cause; preserve test intent and disclose assertion changes.
- Before expensive full suites, conduct adversarial self-review against the matrix and G1–G8, including code/SQL diff, downstream paths, UX and actual document output. Resolve blockers and obvious relevant minor issues. Financial, inventory, security and migration changes must also be validated by a separate adversarial reviewer agent where available; document any exception. Use one for other changes if available; do not claim independent review if only self-review occurred.
- Run applicable final regressions on the final tree. Record profiles, commands/results, failures/fixes, exact revision/diff state, rollback results, known gaps and release prerequisites. For a minor visual-only correction, targeted evidence may suffice; financial/schema changes require broad relevant regressions. Explain coverage choice. No tests removed for convenience.
- Update the two POS living documents (or applicable feature-specific equivalents), decisions register and migration review when changed. Keep provisional decisions separate from approved ones. Save evidence under the established local testing structure, not in public repo history.

## 4. Submission and independent acceptance
- Complete the Definition of Done before requesting acceptance. Supply a concise result summary, test counts, decisions, limitations/blockers, changes to migrations/tests and one downloadable evidence ZIP when supported (otherwise provide local path and explicitly disclose attachment limitation). Include whole-screen desktop/mobile evidence, PDFs, applicable migration diff/review/rollback and test summary. Avoid unnecessary raw logs; retain supporting logs locally. Redact sensitive material.
- ChatGPT reviews the actual supplied artifacts, validates calculations and evaluates implementation/test assumptions. Clearly distinguish observed evidence, Claude-reported results and unverified code/runtime claims. If evidence is unavailable, request the smallest missing item; do not claim review.
- Add an In Progress → In Review Jira comment after initial submission; subsequent material findings get an interim comment. Combine remaining corrections into ONE prompt with severity and acceptance tests. Do not repeat settled context. Minor nonblocking visual items may be accepted or deferred with rationale; never defer essential financial/inventory/security defects merely to close the ticket.
- When accepted, authorize local commit (or conditional commit with explicit bounded checks); Claude reports exact commit, clean/relevant status and docs. Close Jira with evidence, test counts, remaining release conditions and links to existing tickets. Owner confirms Done before the next ticket begins, unless explicitly authorized otherwise.

## 5. Release gate (separate from local Done)
- A local Done ticket is not production-approved. Preserve the single coordinated POS release plan unless the owner decides otherwise. No intermediate production deployments or unapproved hosted actions.
- Maintain the consolidated release checklist in the living journal and ARCH-POS-14. Verify open security/backup/restore, CI/deployment triggers, production PostgreSQL 17 rehearsal, staging migration/rollback/activation and compatibility, original data preservation, real email/phone/printing, business email verification, fee/rate configuration, tax rules including deposits, and actual inventory/cost/bank data reconciliation as applicable. Validate open issues against current evidence rather than assuming them resolved.
- Require explicit owner go/no-go for push/deploy/hosted migration/activation as appropriate. Retain rollback and forward-repair procedures and evidence. Do not erase real financial history to roll back.

## Communication and efficiency
- Short updates: outcome, material findings, decision, next action, Jira status and compact tracker. Avoid repeating established details. Do not promise completion times or unseen work. One clearly actionable next step.
- Track correction cycles and root causes (missed scenario, implementation defect, test gap, changed requirement, cosmetic). Target zero repeated guardrail violations and normally no more than one independent correction cycle; allow more when genuinely required. Review the approach after ARCH-POS-11 and ARCH-POS-12 and refine only demonstrated gaps.
