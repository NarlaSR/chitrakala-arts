# Chitrakala Arts — guidance for Claude sessions

1. **Read `docs/BUSINESS_DECISIONS.md` first.** It is the authoritative business policy (pricing tiers, geographic display, quotes, shipment cancellation, damaged-inventory recovery, availability, About/Contact). Do not replace a decision with older documentation; add a dated entry instead. Escalate only genuinely new business-policy decisions, real public business content, and staging/production operations.
2. The site is inquiry-based. There is no checkout or payment workflow. An inquiry is never a confirmed reservation.
3. Never write to `chitrakala_dev`, staging or production. Run backend tests only against a loopback database named `chitrakala_scratch_*` and serially (`node --test --test-concurrency=1 ...`); remove scratch databases and credentials afterwards. Never pass `DATABASE_URL` to `pg_dump -d`.
4. Schema changes are additive SQL files in `server/dbMigration/` with a rollback script, tested on a scratch database; the code must keep working when a migration has not been applied yet. Do not apply migrations to staging or production without explicit approval and a verified backup.
5. Do not invent business content (About, Contact, artist biographies, phone numbers, addresses). Record what is missing.
6. Never push, merge or deploy without explicit instruction. Keep the original `UI-WALKTHROUGH.md` unchanged.
7. Test and plan documents: `docs/inventory-operations/ARCH-INV-10-gate3a-audit-and-fix-plan.md` and `ARCH-INV-10-gate3a-revised-acceptance-and-retest.md`.
