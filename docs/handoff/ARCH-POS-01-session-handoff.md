# ARCH-POS-01 — session handoff (after ARCH-POS-11)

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
briefly. Preserve anything uncommitted in the worktree.
Do not start ARCH-POS-12 or change anything until I give you its ticket
prompt. No commit, push, merge, deployment or hosted database change without my
explicit instruction.
```

## 2. State

| Item | Value |
|---|---|
| Branch | `feature/ARCH-POS-01-sales` (no upstream; never pushed, so GitHub CI has never run on it) |
| Base | `origin/main` `18a7742` as last known |
| Last code commit | The POS-10 commit (Jira ARCH-POS-11), top of `git log origin/main..HEAD` with its documentation |
| Documentation commits | `9c6f104` (standards), `e51055c` (D7 and scope clarifications), `fd73ada`, `ab2e702` |
| ARCH-POS-11 | Finalised after the owner’s independent review (journal 20.8) and committed locally. Not pushed |
| ARCH-INV-11 | **Live in production since 2026-12-10** (`18a7742`). The proof is in unpushed docs commits on local branch `docs/ARCH-INV-11-pr45-merge`; `origin/main` does not record it |
| Hosted systems | No POS change anywhere. The POS migration has never been applied to a hosted database |
| Production database | PostgreSQL 17 (local scratch testing is on 18.4) |

Delivered and committed locally: Jira ARCH-POS-01 to ARCH-POS-11 (roles and safeguards, schema, sales core, tax locations, payments, mobile screens, receipts, website-request conversion, refunds/returns/corrections, costs and profit). Commit per ticket: `git log origin/main..HEAD`.

## 3. Remaining tickets

Titles are taken from the journal plan (sections 9.3 and 10.6), mapped onto Jira numbering as used so far. **Confirm against Jira**, which this work has no access to.

| Jira | Scope | Already assigned to it |
|---|---|---|
| ARCH-POS-11 | Cost and profit | Done and committed (journal section 20). Reporting integration tests 1–5 of journal 19.10 are covered; 6 is ARCH-POS-13 |
| ARCH-POS-12 | Bank and Chase import and matching | Unmatching a wrong bank match (a matched entry cannot be voided today) |
| ARCH-POS-13 | Tax reports, filings, exports | **Filed-tax-period safeguards** (owner, 2026-12-15); reporting integration tests (journal 19.10) |
| ARCH-POS-14 | Deployment readiness and release | **Performance testing** (carried from ARCH-POS-11); application rollback rehearsal after POS activation; migration hash check; release register items |

## 4. Things to know before ARCH-POS-12

* **Rules of cost and profit:** POS7 in `docs/BUSINESS_DECISIONS.md` (A1–A8 accepted with safeguards; A9–A11 await confirmation); design and review findings in journal section 20.
* **Bank matching hook:** `finance_entries.bank_transaction_id`. A matched expense cannot be reversed or corrected; unmatching is ARCH-POS-12.
* **Money returned or received is not revenue**, and an expense of a non-operating nature (goods, freight, supplier settlement, owner funding) is never counted in profit: matching must not change that.
* **The separate adversarial reviewer was used for the first time on ARCH-POS-11** and found five High defects that the implementer’s own tests had passed. Keep it in every financial ticket.
* A confirmed cost is rechecked against its shipment on every report (`server/finance/stale.js`).
* Accepted limitation: a shipment line recorded as incomplete sets leaves its pieces without a cost.
* Before first real use: the owner records a 0% rate for cash and Zelle if they are free, or reports stay provisional.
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

ARCH-POS-11 as committed, 2026-12-15 (US Eastern, late evening): database suites 647/647 on each profile (finance suite 35/35); without the POS migration 440/440 on each; database-free 137/137; frontend 169/169; browser 224/224; INV-11 rehearsal 57/57; CI self-test 136/136; build, repository checks, migration check and rollback rehearsal pass.
