# Chitrakala Arts — guidance for Claude sessions

## Engineering standards (mandatory from ARCH-POS-11)

**Before every implementation task, read and apply all three:**

1. `docs/CHITRAKALA_ENGINEERING_GUARDRAILS.md` — safeguards G1–G8 for every change.
2. `docs/CHITRAKALA_DEVELOPMENT_WORKFLOW.md` — preflight, scenario matrix, verification, acceptance and release gate.
3. `docs/CHITRAKALA_DEFINITION_OF_DONE.md` — D01–D14 before asking for acceptance, in its compact submission format.

The rules below are repository specifics that apply as well. Where two rules differ, follow the stricter one and tell the owner; `docs/BUSINESS_DECISIONS.md` remains the authority for business policy. The POS living documents are `CHITRAKALA_POS_TECHNICAL_DESIGN_AND_TESTING_JOURNAL.md` and `CHITRAKALA_POS_STAKEHOLDER_SUMMARY.md` in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\ARCH-POS\`.

**Separate adversarial review.** For financial, inventory, security and migration changes, a separate reviewer agent must try to break the change before acceptance is requested, wherever one is available. This is the owner's standing request to start that agent. It follows rule 3 and changes nothing hosted. If none is available or it cannot run, record the exception and why, and label the review as self-review. It does not replace the owner's independent acceptance.

## Repository rules

1. **Read `docs/BUSINESS_DECISIONS.md` first.** It is the authoritative business policy (pricing tiers, geographic display, quotes, shipment cancellation, damaged-inventory recovery, availability, About/Contact). Do not replace a decision with older documentation; add a dated entry instead. Escalate only genuinely new business-policy decisions, material tax, security or irreversible-data decisions, real public business content, and staging/production operations.
2. The public website is inquiry-based: it has no checkout or online payment processing, and an inquiry is never a confirmed reservation. Recording payments in the admin point of sale is supported; the software moves no money.
3. Never write to `chitrakala_dev`, staging or production. Run backend tests only against a loopback database named `chitrakala_scratch_*` and serially (`node --test --test-concurrency=1 ...`); remove scratch databases and credentials afterwards. Never pass `DATABASE_URL` to `pg_dump -d`.
4. Schema changes are additive SQL files in `server/dbMigration/` with a rollback script, tested on a scratch database; the code must keep working when a migration has not been applied yet. Do not apply migrations to staging or production without explicit approval and a verified backup.
5. Do not invent business content (About, Contact, artist biographies, phone numbers, addresses). Record what is missing.
6. Never commit, push, merge or deploy without explicit instruction. Keep the original `UI-WALKTHROUGH.md` unchanged.
7. Test and plan documents: `docs/inventory-operations/ARCH-INV-10-gate3a-audit-and-fix-plan.md` and `ARCH-INV-10-gate3a-revised-acceptance-and-retest.md`; the consolidated final report is `ARCH-INV-10-gate3a-final-report.md`.
8. Browser acceptance tests live in `e2e/` (`node e2e\run-all.js`; see `e2e/README.md`). They run only against a disposable `chitrakala_scratch_*` environment; the manual retest environment is never reset by them. Every screen test is a whole-screen review (numbers, wording, layout, consistency with the data), not a screenshot.
9. Generated testing and operational artifacts (backups, worksheets, reports, screenshots, logs) live in `C:\Development\Testing\Chitrakala Arts\Claude-Testing\<feature>\{Working,Worksheets,Evidence,Reports,Logs,Backups}`, never in Git, the Windows profile or a synced folder. Tools use `server/scripts/lib/artifactPaths.js` (override `CHITRAKALA_ARTIFACT_ROOT`); see `docs/inventory-operations/ARCH-INV-10-artifact-locations.md`. Credentials never go there.
10. **CI/CD-related work only: ARCH-CICD-01 documentation at every milestone.** Before declaring a CI/CD milestone complete, update:
    - the canonical P-numbered tracker `docs/ci/ARCH-CICD-01-implementation-tracker.md` (keep IDs, names, What, Why and row order; change only How and Status);
    - the private S-numbered Security & Operational Tracker (`Claude-Testing\ARCH-CICD-01\Reports\ARCH-CICD-01_security_operational_tracker.md`);
    - the technical journal `docs/ci/ARCH-CICD-01-technical-journal.md` and the private stakeholder summary in the same Reports folder.

    Never create duplicate trackers, put private security findings in public files, or push documentation without approval.
