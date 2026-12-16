# ARCH-POS-01 — session handoff (before ARCH-POS-11)

Prepared 2026-12-15 (US Eastern). A pointer document: detail lives in the sources it names. Where it differs from them, they win.

## 1. Bootstrap prompt (paste into the new session)

```text
Continue Chitrakala Arts, programme ARCH-POS-01.

Work only in the worktree C:\Development\Projects\chitrakala-arts-pos on branch
feature/ARCH-POS-01-sales. The main folder (chitrakala-arts) is on another branch,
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
briefly. Do not start ARCH-POS-11 or change anything until I give you its ticket
prompt. No commit, push, merge, deployment or hosted database change without my
explicit instruction.
```

## 2. State

| Item | Value |
|---|---|
| Branch | `feature/ARCH-POS-01-sales` (no upstream; never pushed, so GitHub CI has never run on it) |
| Base | `origin/main` `18a7742` as last known |
| Last code commit | `edf39bd` (POS-9, Jira ARCH-POS-10) |
| Documentation commits | `9c6f104` (standards), `e51055c` (D7 and scope clarifications), then this handoff |
| Hosted systems | No POS change anywhere. The POS migration has never been applied to a hosted database |
| Production database | PostgreSQL 17 (local scratch testing is on 18.4) |

Delivered and committed locally: Jira ARCH-POS-01 to ARCH-POS-10 (roles and safeguards, schema, sales core, tax locations, payments, mobile screens, receipts, website-request conversion, refunds/returns/corrections). Commit per ticket: `git log origin/main..HEAD`.

## 3. Remaining tickets

Titles are taken from the journal plan (sections 9.3 and 10.6), mapped onto Jira numbering as used so far. **Confirm against Jira**, which this work has no access to.

| Jira | Scope | Already assigned to it |
|---|---|---|
| ARCH-POS-11 | Cost and profit | Preserve the transaction dates and financial history ARCH-POS-13 needs; reporting integration tests (journal 19.10); missing cost or FX is unknown, never zero; landed cost stays private |
| ARCH-POS-12 | Bank and Chase import and matching | Unmatching a wrong bank match (a matched entry cannot be voided today) |
| ARCH-POS-13 | Tax reports, filings, exports | **Filed-tax-period safeguards** (owner, 2026-12-15); reporting integration tests (journal 19.10) |
| ARCH-POS-14 | Deployment readiness and release | Application rollback rehearsal after POS activation; migration hash check; release register items |

## 4. Things to know before ARCH-POS-11

* **The standards apply from this ticket**, including the separate adversarial reviewer agent for financial, inventory, security and migration changes. It has not yet been used on this programme: earlier reviews were self-review plus the owner's independent review.
* **D7 is policy, not code.** It is recorded on the branch; its specification (`docs/CHITRAKALA_FUTURE_ENHANCEMENTS.md`, section 2) is uncommitted in the main folder only. D7 does not by itself put repricing into ARCH-POS-11: the ticket defines the scope.
* **No cost figure is recorded today.** A sale line is written with `cost_status` INCOMPLETE (NOT_APPLICABLE for delivery) and nothing fills `cost_amount` or `cost_basis`; no code writes `finance_entries` cost adjustments.
* A reopened sale keeps its date and tax figures. Rules and the supported correction procedure: journal 19.10. Never a fictitious refund or payment.
* Still unsupported: a mistaken payment on a completed website-request sale or a sale with a genuine return; unmatching a bank entry; writing off a reopened sale.

## 5. Release blockers and owner actions (summary; full register in the journal)

* Not approved: push, merge, deployment, hosted migration, activation. One coordinated release; no merge to `main` before staging acceptance.
* The staging route for an unmerged branch is still open (promotion accepts only `main` commits).
* Georgia DOR confirmation of deposit and forfeiture tax, delivery taxability and rounding. No unverified deposit tax automation.
* Verified backup and restore, PostgreSQL 17 rehearsal, rollback rehearsal, price of managed backups.
* Owner-supplied data: Chase fee rate per card type, tax locations and rates, deposit and return wording for receipts.
* Real phone, printer and e-mail tests.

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

At `edf39bd`: database suites 612/612 on both profiles; without the POS migration 440/440 on both; database-free 131/131; frontend 169/169; browser 217/217; INV-11 rehearsal 57/57; CI self-test 136/136; build, repository checks and rollback rehearsal pass. The last fix in that commit touched only screen code, after which browser, frontend and build were rerun. Later commits are documentation only; no tests were rerun for them.
