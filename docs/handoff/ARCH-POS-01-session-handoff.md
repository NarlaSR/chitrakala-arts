# ARCH-POS-01 — session handoff (after ARCH-POS-14)

Prepared 2026-12-19, updated 2026-12-22 (US Eastern). A pointer document: detail lives in the sources it names. Where it differs from them, they win.

## 1. Bootstrap prompt (paste into the new session)

```text
Continue Chitrakala Arts, programme ARCH-POS-01.

Work only in the worktree C:\Development\Projects\chitrakala-arts-pos on branch
fix/ARCH-POS-14-local-corrections. The main folder (chitrakala-arts) is on another branch,
holds uncommitted work that must not be touched, and does NOT have the current
CLAUDE.md or the engineering standards.

Before doing anything, read in the worktree:
  1. CLAUDE.md
  2. docs/CHITRAKALA_ENGINEERING_GUARDRAILS.md
  3. docs/CHITRAKALA_DEVELOPMENT_WORKFLOW.md
  4. docs/CHITRAKALA_DEFINITION_OF_DONE.md
  5. docs/BUSINESS_DECISIONS.md
  6. docs/handoff/ARCH-POS-01-session-handoff.md
Then the latest sections of the private POS journal named in the handoff.

Confirm branch, HEAD, git status and that nothing has been pushed, and report
briefly. Preserve anything uncommitted in the worktree.
ARCH-POS-14 was merged to main as daaa832 and staging runs it, POS switched off. The local
corrections that followed are committed on the branch above and not pushed. ARCH-POS-14 is In
Progress. Do not change anything or start the release until I say. No commit, push, merge,
deployment or hosted database change without my
explicit instruction.
```

## 2. State

**Update 2026-12-23.** Rows below that say the POS work is unpushed or that no hosted system has it are out of date: PR #47 merged it to `main` (`daaa832`), the POS tables are on staging, staging runs that code with POS switched off, and production is unchanged. The corrections are on `fix/ARCH-POS-14-local-corrections`, pushed, as **draft PR #48** (not merged): `a6171da` (correction baseline), `77674a5` (business-rule corrections), `f52345b` (payment safeguard, accepted by the owner) and the part-payment safeguard on top (keeping money where nothing says it is non-refundable needs supporting evidence; decision entry of 2026-12-23; awaiting merge approval). The public pages of the preview of `f52345b` call staging only (owner check). ARCH-POS-14 is In Progress.

**Next release step (needs approval):** merge PR #48. Then promotion to staging, a fresh guarded staging backup, the hosted acceptance run (the runner pins `daaa832` and needs the approved commit id; its business dates are New York) and real phone, printer and e-mail checks.

**Open owner items:** whether a part payment with no non-refundable terms may still be kept on the override alone; the foreign-exchange gain accounting (`Reports\ARCH-POS-14_disposition_register_37.md`); contact details, notification inboxes and fee rates.

| Item | Value |
|---|---|
| Branch | `feature/ARCH-POS-01-sales` (not yet pushed when this was written, 2026-12-20) |
| Base | `origin/main` `40a2f2c`, merged in as `1c63d41` |
| Last code commit | `92ea301` (Jira ARCH-POS-14). Since then: handoff, repository-guard update from `main` and the merge; no application file changed |
| Documentation commits | `9c6f104` (standards), `e51055c` (D7 and scope clarifications), `fd73ada`, `ab2e702` |
| ARCH-POS-11 | Finalised after the owner’s independent review (journal 20.8) and committed locally. Not pushed |
| ARCH-POS-12 | Accepted with safeguards, finalised (journal section 21.7) and committed locally. Not pushed |
| ARCH-POS-13 | Reviewed by the owner, corrected and committed locally (journal section 22.6). Not pushed |
| ARCH-POS-14 | **Accepted by the owner on 2026-12-19 and committed locally `92ea301`**, with the targeted corrections (journal 23.7: staff pricing, current roles, export names). Not pushed. Not released |
| ARCH-INV-11 | **Live in production since 2026-12-10** (`18a7742`). The proof is in unpushed docs commits on local branch `docs/ARCH-INV-11-pr45-merge`; `origin/main` does not record it |
| Hosted systems | No POS change anywhere. The POS migration has never been applied to a hosted database |
| Production database | PostgreSQL 17 (local scratch testing is on 18.4) |

Also committed: ARCH-POS-13 and ARCH-POS-14. Delivered and committed locally: Jira ARCH-POS-01 to ARCH-POS-11 (roles and safeguards, schema, sales core, tax locations, payments, mobile screens, receipts, website-request conversion, refunds/returns/corrections, costs and profit), and ARCH-POS-12 (bank and card reconciliation). Commit per ticket: `git log origin/main..HEAD`.

## 3. Remaining tickets

Titles are taken from the journal plan (sections 9.3 and 10.6), mapped onto Jira numbering as used so far. **Confirm against Jira**, which this work has no access to.

| Jira | Scope | Already assigned to it |
|---|---|---|
| ARCH-POS-11 | Cost and profit | Done and committed (journal section 20). Reporting integration tests 1–5 of journal 19.10 are covered; 6 is ARCH-POS-13 |
| ARCH-POS-12 | Bank and Chase import and matching | Done and committed (journal section 21) |
| ARCH-POS-13 | Tax reports, filings, exports | Done and committed (journal section 22; T1–T12 accepted with safeguards; T13 provisionally and T14–T16 with safeguards, decision entries of 2026-12-19) |
| ARCH-POS-14 | Final validation and release readiness | **Done, accepted and committed `92ea301`** (journal 23). Performance measured; PostgreSQL 17 rehearsals, backup/restore rehearsal, independent review, checklists done. **Not done, needs the owner:** real Chase exports, hosted steps, real devices |

## 4. Things to know before the release

* Tax rules (POS9): the software files and pays nothing and assumes no basis; release prerequisites are in journal 22.5 and 22.6 (cash-basis replacement payments, deposits and price allowances are unverified) and `Reports\ARCH-POS-13_tax_rule_sources.md`.
* A new database test must be added to the skip lists in the harness (`prepos_tree.js`, `run_pos_tests.js`).

* **Rules of cost and profit:** POS7 in `docs/BUSINESS_DECISIONS.md` (A1–A8 accepted with safeguards; A9–A11 approved); design and review findings in journal section 20.
* **Statement data:** only the last four digits of accounts are kept (`server/finance/redact.js`); anything that shows or logs statement content goes through it.
* **Bank matching (POS8):** `bank_matches` and `bank_match_items` are the record; `payments.bank_transaction_id` and `finance_entries.bank_transaction_id` are markers the database keeps. A matched entry is unmatched on the Bank tab before it can be voided or reversed.
* **For filing periods:** a statement fee becomes the actual fee in the payment’s period; `bank_fee_adjustments.created_at` says when it changed. Matching changes no sale date, tax figure or money record.
* **Money returned or received is not revenue**, and an expense of a non-operating nature (goods, freight, supplier settlement, owner funding) is never counted in profit: matching must not change that.
* **The separate adversarial reviewer was used for the first time on ARCH-POS-11** and found five High defects that the implementer’s own tests had passed. Keep it in every financial ticket.
* A confirmed cost is rechecked against its shipment on every report (`server/finance/stale.js`).
* Accepted limitation: a shipment line recorded as incomplete sets leaves its pieces without a cost.
* Before first real use: the owner records a 0% rate for cash and Zelle if they are free, or reports stay provisional.
* Still unsupported: a mistaken payment on a completed website-request sale or a sale with a genuine return; writing off a reopened sale.

## 5. Release blockers and owner actions

**One list: `Reports\ARCH-POS-14_release_blockers_checklist.md`** (private, in the ARCH-POS folder), with `ARCH-POS-14_acceptance_checklists.md` for staging, real phone, e-mail, printing and sharing, and `ARCH-POS-14_findings_verification.md`. Summary:

* Not approved: push, merge, deployment, hosted migration, activation. One coordinated release; no merge to `main` before staging acceptance.
* **Repository security:** the items to check before release are in the private checklist (section 2). Secret scans pass.
* The staging route for an unmerged branch is open (promotion accepts only `main` commits); suggested: temporarily point Railway staging at the branch.
* **Before frontend staging validation:** remove the `feature/ARCH-POS-01-sales` entry from `git.deploymentEnabled` in `vercel.json`. It switches Vercel deployments off for this branch only.
* No migration runner: apply the migration by hand to staging, then production, after a verified, restore-proven backup. The migration is unreleased and amended in place; apply only the final file (hashes in journal 23.5 and the evidence manifest).
* Application rollback after records exist: never roll the schema back; fix forward. The steps needed before redeploying the previous build are in the private checklist (section 3).
* **Accounting exports:** removing customers' names is best effort (limitation approved, decision entry of 2026-12-19): read each file before sending it outside.
* Owner inputs: real Chase exports and card fee rates, costs, Georgia DOR confirmations (also whether the reported amount includes penalty), verified business mailboxes, existing open website requests, receipt wording, real devices.

## 6. Where things are

| What | Where |
|---|---|
| Technical journal (design, results, release register) | `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-POS\CHITRAKALA_POS_TECHNICAL_DESIGN_AND_TESTING_JOURNAL.md` |
| Stakeholder summary | same folder, `CHITRAKALA_POS_STAKEHOLDER_SUMMARY.md` |
| Evidence, reports, logs | same folder, `Evidence\`, `Reports\`, `Logs\` |
| Test harness | same folder, `Working\test_harness\README.txt` |

## 7. Working hazards

* The worktree's `node_modules` folders (root, `server`, `e2e`) are **junctions into the main checkout**. Remove the junctions, not their contents, before removing the worktree.
* Tests run only on loopback `chitrakala_scratch_*` databases, serially. Never pass `DATABASE_URL` to `pg_dump -d`.
* The POS migration is amended in place while unreleased: rebuild any local database made earlier. After a change, regenerate `.github/ci/db/expected-schema/*.json` and renew `.github/ci/db/migration-review.json`.
* Documents are CRLF; the migration file is LF.
* On this machine `node -e` with `=>` or newlines can silently do nothing; write a script file.
* Dates: the business day is America/New_York. A defect that appeared only after 7 p.m. Eastern passed daytime runs; run the browser suite once in the evening before release.
* Main folder: uncommitted `BUSINESS_DECISIONS.md` (D7) and untracked files, plus `stash@{0}`. Leave them. At merge time the owner will need to reconcile that D7 edit, which the branch now also contains.

## 8. Last verified results

Part-payment safeguard, 2026-12-23: database suites 771/771 on each schema profile on PostgreSQL 17.11 and 18.7 (UTC); without the POS migration 440/440 on each; database-free 155/155; frontend 189/189 in UTC, America/New_York and Asia/Kolkata; browser 289/289 (24 files, none failed or skipped); INV-11 rehearsal 57/57; CI self-test 142/142; build, syntax, migration, classification, tracked-file and secret checks pass; lint unchanged (3 errors and 1 warning in two untouched test files). Acceptance runner: 136+8 (POS off) and 145+8 (POS on), 27/27 refusals, two interruption self-tests, PowerShell wrapper 126+8 with exit 0; date tests 7/7. Technical debt: two return tests in `arch_pos01_corrections.test.js` date with the database’s own day and fail on a database behind New York between 00:00 and 03:00 New York. Evidence: `Evidence\ARCH-POS-14_partpayment_2026-12-23.zip`, logs `Logs\ARCH-POS-14_partpayment_regression\`.

Payment safeguard, 2026-12-23: Database suites 765/765 on each schema profile on PostgreSQL 17.11 and 18.7 (UTC); without the POS migration 440/440 on each; database-free 155/155; frontend 189/189 in UTC, America/New_York and Asia/Kolkata; browser 288/288 (24 files, none failed or skipped); INV-11 rehearsal 57/57; CI self-test 142/142; build, syntax, migration, classification, tracked-file and secret checks pass; lint unchanged (3 errors and 1 warning in two untouched test files). Acceptance runner: 136+8 (POS off) and 145+8 (POS on), 27/27 refusals, two interruption self-tests, PowerShell wrapper 126+8 with exit 0; date boundary tests 7/7. On the way: the first database run failed 3 tax tests (a test moved a sale into last month but left the agreement day, so it needed the new evidence; test updated). The PC’s own PostgreSQL 18.4 is set to Los Angeles time: from 00:00 to 03:00 New York, three older tests that date a return with the database’s own day fail there (762/765). The application always supplies the New York date and CI runs on UTC; the tests were left as they are. Evidence: `Evidence\ARCH-POS-14_safeguard_2026-12-22.zip`, logs `Logs\ARCH-POS-14_safeguard_regression\`.

Final business-rule corrections, 2026-12-22 evening: database suites 756/756 on each profile on PostgreSQL 17.11 and 18.4; without the POS migration 440/440 on each; database-free 155/155; frontend 189/189 in UTC, America/New_York and Asia/Kolkata; browser 284/284 (24 files); INV-11 rehearsal 57/57; CI self-test 142/142; build, syntax, migration, classification, tracked-file and secret checks pass; lint unchanged (3 errors and 1 warning in two untouched test files). Evidence: `Evidence\ARCH-POS-14_final_2026-12-22.zip`, logs `Logs\ARCH-POS-14_final_regression\`.

Pre-push validation of `1c63d41`, 2026-12-20: database suites 733/733 on each profile on PostgreSQL 17.11 and 18; without the POS migration 440/440 on each (17.11); database-free 155/155; frontend 171/171 in UTC, America/New_York and Asia/Kolkata; browser 228/228 (17.11); INV-11 rehearsal 57/57; CI self-test 141/141; build, syntax, migration, classification, tracked-file and secret checks pass.

ARCH-POS-14 after the targeted corrections, 2026-12-19, committed as `92ea301` (before the commit only the decisions entry was added; repository checks and the database-free suite, 155/155, were rerun): database suites 733/733 on each profile on PostgreSQL 17.11 and 18.4; without the POS migration 440/440 on each; database-free 155/155; frontend 171/171; browser 228/228; INV-11 rehearsal 57/57; CI self-test 136/136; build and repository checks pass (journal 23.7). Evidence: `Evidence\ARCH-POS-14_corrections_2026-12-19.zip`.

ARCH-POS-14 before the corrections, 2026-12-19: database suites 729/729 on each profile on PostgreSQL 18.4 **and** on PostgreSQL 17.11; without the POS migration 440/440 on each; database-free 154/154; frontend 169/169; browser 228/228; INV-11 rehearsal 57/57; CI self-test 136/136; production build, repository checks, secret scans (tree and range), migration check pass; migration and rollback rehearsals pass on 17.11 and 18.4; volume and backup/restore rehearsal on 17.11 (journal 23.4). Evidence: `Evidence\ARCH-POS-14_evidence_2026-12-19.zip`.

Noticed in ARCH-POS-13 and **now fixed in ARCH-POS-14:** bare sale number in Bank "Find"; Books deductions without a minus sign. Staff pricing was settled by the corrections (decision entry of 2026-12-19). Left open: the bank screen offers the 2,000 most recent open payments.

ARCH-POS-13 finalised, 2026-12-16: database suites 728/728 on each profile (tax suite 40); without the POS migration 440/440 on each; database-free 154/154; frontend 169/169; browser 228/228; INV-11 rehearsal 57/57; CI self-test 136/136; build, repository checks, migration check and rollback rehearsal pass. Evidence: `Evidence\ARCH-POS-13_final_2026-12-16.zip`.

Noticed, not changed: a bare sale number in the Bank tab's "Find" can list other matches ahead of that sale (POS-11; one e2e step now searches "sale #N"); the Books profit card shows deductions without a minus sign. Both for ARCH-POS-14 triage.

ARCH-POS-13 as first built, 2026-12-16: database suites 717/717 on each profile; without the POS migration 440/440 on each; database-free 154/154; frontend 169/169; browser 228/228; INV-11 rehearsal 57/57; CI self-test 136/136; build, repository checks, migration check and rollback rehearsal pass. Evidence: `Evidence\ARCH-POS-13_evidence_2026-12-16.zip`.

ARCH-POS-12, final, 2026-12-16: database suites 684/684 on each profile (bank suite 37/37); without the POS migration 440/440 on each; database-free 153/153; frontend 169/169; browser 226/226; INV-11 rehearsal 57/57; CI self-test 136/136; production build, repository checks, migration check and rollback rehearsal pass.

**ARCH-POS-12 final verification (2026-12-16):** B8–B10 approved, B11 for verified references only. Unreadable rows keep profit provisional; a second account on the same last four is refused; unverified numbers of 7+ digits refuse the import. Journal 21.8. Targeted tests only (bank 41/41, statement 17/17); full regression not rerun. ARCH-POS-14 must validate sanitized real Chase exports against the number rule. Not pushed. Stopped after ARCH-POS-12.
