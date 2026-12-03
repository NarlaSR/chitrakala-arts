# ARCH-INV-10 — Hosted staging results (S0–S8), 2026-12-03

**Verdict: hosted staging ACCEPTED.** All S1–S8 steps passed, including the minimum acceptance in runbook §3: version proof, the whole S5 flow with B1 dates, preservation, Preview isolation, and the rollback proof. One owner confirmation is still open: that the inquiry e-mail for request #24 reached only the staging test inbox (see S5).

Production was never touched:
- no production database connection;
- no production deployment, variable or setting changed;
- GitHub `main` stayed at `6bc5451` throughout.

The production cutover (runbook §4, W1–W15) is **not** authorised by this document.

Authorisation: owner, 2026-12-03, "I authorize S1–S8 for HOSTED STAGING ONLY". The procedure is `ARCH-INV-10-deployment-runbook.md` §3. Evidence is outside Git in `Claude-Testing\ARCH-INV-10\Evidence\hosted_staging_2026-12-03\`.

## Deployments

| | Value |
|---|---|
| Release commit | `cfaef81` on `feature/ARCH-INV-10-inventory-ops-hardening` (pushed at S2, no pull request) |
| Railway staging backend | `chitrakalaarts-staging.up.railway.app`. Branch changed from `feature/WEB-MAINT-01-maintenance-mode` to the ARCH-INV-10 branch at S3; deployed `cfaef81`; Active |
| Vercel Preview (protected) | `chitrakala-arts-git-feature-ar-18c3a4-sanjays-projects-7230cec0.vercel.app`, commit `cfaef81`. Bundle `main.df510065.js` contains 21 references to the staging API host, 0 to the production API host, 0 to localhost |
| Rollback branch | `rollback/arch-inv-09-6bc5451` at `6bc5451` (pushed at S7). It is the branch fallback for production CP3-backend. **Keep it.** |
| GitHub `main` | `6bc5451` (checked at S2, S7 and S8) |
| Production backend | not deployed; still the old code: the fingerprint route returned 404 at S4 |

## Results

| Step | Result | Detail |
|---|---|---|
| **S0** owner checks | **PASS** (owner-attested) | **S0-1:** Railway PR environments off. **S0-2:** staging `JWT_SECRET` changed to a unique value. **S0-3:** staging `INQUIRY_EMAIL` is an owner-controlled test recipient. **S0-4:** Vercel Authentication, Standard Protection. **S0-5:** both platforms on Hobby. **Local pre-proof:** the old code `6bc5451` runs on the migrated schema and reads records the new code created (COMPAT PASS, `S0_old_code_compat_local_6bc5451.log`). |
| **S1** baseline | **PASS** | Read-only session; staging identity `shinkansen…/railway`; the production host is refused by the runner. **Counts:** 85 artworks (40 public), 80 sizes, 22 shipments, 28 lines, 43 units, 173 movements, 11 orders, 1 user. **Fingerprints** for every table, plus all non-synthetic rows. |
| **S2** push | **PASS** | Feature branch only, no pull request; `main` unchanged. |
| **S3** connect | **PASS** (owner) | Railway staging switched to the release branch. The Vercel Preview built and is Ready. |
| **S4** version + isolation | **PASS** with notes | **Staging:** `/api/admin/inventory-alerts` and `/api/admin/artwork-options` return **401** (new code); health 200. **Production:** the same routes return **404** (old code, untouched). **Staging data:** public list identical to the staging database's public set (39), and admin lists staging's 22 shipments. **Preview:** all 7 API calls went to staging. Vercel protection redirects to the Vercel login. **Notes:** see findings F1 and F2. |
| **S5** lifecycle | **PASS** (e-mail confirmation open) | See below. |
| **S6** preservation | **PASS** | **Non-synthetic rows:** byte-identical to S1. **Changes:** exactly the S5 footprint (+1 shipment, +1 line, +2 units, +12 movements, +1 order with 1 line). Unchanged tables: sizes, categories, app/pricing settings, Contact, About, art forms. **Artworks:** only the test artwork changed (Materials "Synthetic test", SKU assigned, hidden again). No duplicate movements. |
| **S7** rollback rehearsal | **PASS** | See below. |
| **S8** return + report | **PASS** | **Back on the new code:** staging on `cfaef81` (401 again); same 39 public artworks. **Whole-database state** identical to S6/S7; non-synthetic rows identical to S1. **Admin:** shows Size and Arrived again, and the availability panel loads. This document. |

### S5 — synthetic lifecycle (browser pane, Preview → staging)

Test artwork: existing hidden `GATE3B-TEST Lifecycle Sized …124026` (`art-1796090124238`), size Small (id 769) at ₹1,500 / $36.99. Prices were not changed.

1. **Shipment.** Created shipment #26 `GATE3B-TEST-HOSTED-01` with line #31 (Small × 2), which created units PI #47 and #48 (Pending).
2. **Shipped, departure unknown.** Shipped Date shows "Not recorded"; notes and movements say "departure date unknown (not recorded)".
3. **Delivered 2026-11-09.** After In Transit → Customs → Delivered, Delivered shows 11/9/2026. Units RECEIVED: **Arrived 11/9/2026, Receipt recorded 12/3/2026** (B1).
4. **Available.** Both units Inspected → Available. Shipment Closed.
5. **Public page.** The artwork was published temporarily. The public page showed "In Stock — Small" at $36.99; Large showed "Currently Unavailable" because Large has no unit.
6. **Inquiry.** Submitted as "GATE3B-TEST Hosted Smoke Buyer" `hosted-smoke@example.invalid`, giving request **#24**.
   - Quote stored: USD 36.99, "US · USA (USD)".
   - Admin shows INR ₹1,500 and USD $36.99.
7. **Reservation and sale.**
   - Order confirmed.
   - The reservation picker offered only PI #47 and #48, each with arrival and receipt dates.
   - Reserved PI #47, then fulfilled: order **FULFILLED** and **PI #47 SOLD**.
   - PI #48 stays AVAILABLE, so the public page still showed Small in stock.
8. **Audit trail for PI #47:** 7 movements: created, shipped (departure unknown), received (arrival 2026-11-09), inspected, adjusted to Available, reserved, sold.
9. **Artwork hidden again.** The public API returns 404 for it; the public list is back to 39.
10. **About and Contact** load with staging's content. INR and USD shown in admin; USD on the public page for a US viewer.

**Open — owner:** confirm that the notification for request #24 arrived **only** at the staging test inbox (S0-3). Until confirmed, e-mail isolation rests on the owner's S0-3 change.

### S7 — rollback rehearsal (CP3-backend, branch fallback)

1. Pushed `rollback/arch-inv-09-6bc5451` at `6bc5451`; `main` unchanged.
2. The owner switched Railway staging to that branch and deployed.
3. **Old code live:**
   - fingerprint routes **404**, health 200;
   - About, Contact and maintenance-mode 200;
   - public set identical to S4 (39).
4. **Records readable:** shipment #26 (departure "Not recorded", Delivered 11/9/2026), all 45 units (PI #47 SOLD, #48 AVAILABLE) and all 12 orders (#24 FULFILLED, $36.99) load.
5. **Database:** identical to S6 (all 14 table hashes, counts, max ids). The old code's startup and reads changed nothing.
6. The owner switched back to the release branch: `cfaef81` Active; fingerprint **401**; database still identical.

**Conclusion:** the branch-based backend rollback works on Railway. The old production code runs on the migrated schema with the new records, without data loss.

## Findings

| # | Finding | Impact | Action |
|---|---|---|---|
| F1 | Preview images (logo and 4 artwork images) load from the **production** backend host. Staging data holds absolute image URLs copied from production (34 of 39 public artworks; the logo URL in settings). | Read-only public image GETs; no write path; no API call went to production. | None for the release. Optional later: rewrite staging image URLs. |
| F2 | The admin-token check against production (a staging token must be refused by production) was **not** run: the session's safety classifier blocked sending a staging admin token to the production host. | JWT separation rests on the owner's S0-2 change. | Optional: the owner can confirm in production admin that a staging session is not accepted. |
| F3 | During each Railway version switch, requests got **502** or answers from the outgoing version for a few seconds. Staging has no healthcheck path. | A brief blip during W7 and any rollback. | Already in the runbook: W2 sets Healthcheck Path `/api/health` on production, and W7 runs under maintenance mode. |
| F4 | **Mixed versions (new frontend + old backend):** admin shows "Could not load inventory availability warnings", blank Size and Arrived columns, and "Not offerable — artwork has no sizes", because the old API lacks those fields. | Display only; data unchanged. | Confirms the runbook order: CP3 rolls back the **frontend first**, then the backend. Never leave the new frontend on the old backend. |
| F5 | Staging Contact shows a placeholder phone `+1 (555) 123-4567`. | Staging content only. | W1 records the production Contact baseline; Contact content is owner business content (not invented here). |
| F6 | Admin "Bulk Art Lookup" pairs the artwork's master price with the first size label (₹3000 next to "Small"). Pre-existing code (February 2026), not part of this release. | Cosmetic, admin only. | Future enhancement. |
| F7 | Saving an artwork silently does nothing when the required Materials field is empty (seen while publishing the test artwork). | Admin usability. | Future enhancement: show the validation message. |

## Synthetic data left on staging (kept as audit history)

- shipment #26 `GATE3B-TEST-HOSTED-01`;
- line #31;
- units PI #47 (SOLD) and #48 (AVAILABLE);
- 12 movements;
- order #24 (FULFILLED, `hosted-smoke@example.invalid`);
- test artwork `art-1796090124238`: hidden, Materials "Synthetic test", SKU `CKS-2026-DM-00016`.

Nothing was deleted (business decision 2026-12-03).

## Rollback readiness for production

| Checkpoint | Readiness |
|---|---|
| CP3-frontend | Vercel Instant Rollback (Hobby: previous deployment only). Not rehearsed on staging; the Preview cannot be promoted there. |
| CP3-backend | **(1)** Railway image Rollback within 72 h (Hobby) after W7. **(2)** Branch fallback `rollback/arch-inv-09-6bc5451`: **rehearsed, PASS**. |
| Old code on the migrated schema with new records | **Proven** locally (S0) and on Railway (S7) |
| Data | No rollback step deletes or reverses inventory or audit records (CP4b withdrawn) |

## Next approval required

Hosted staging is accepted. The next step is the **owner's written authorisation of the production cutover W1–W15** (runbook §4).

That authorisation must also cover:
- a separate yes at **W15-b** for the one real inquiry;
- the steps the owner performs: W1-a, W2 (disable Railway auto-deploy, healthcheck, Vercel auto-assign off), and the Railway and Vercel actions at W7 and later.

Before that window:
- the owner confirms the #24 e-mail (above);
- the owner freezes production artwork edits until W7.
