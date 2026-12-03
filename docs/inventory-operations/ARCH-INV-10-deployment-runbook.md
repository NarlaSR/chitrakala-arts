# ARCH-INV-10 — Deployment runbook (B2 assessment, hosted staging, production cutover)

**Date:** 2026-12-03 · **Branch:** `feature/ARCH-INV-10-inventory-ops-hardening` (B1 fix `832b942`) · **Production code:** `main` = `6bc5451` (ARCH-INV-09, PR #33), re-read from GitHub on 2026-12-03 with `git ls-remote` (read-only). The feature branch is **not on GitHub yet**.
**Status:** planning only. Nothing in this document has been executed against Railway, Vercel, staging or production.
**Supersedes:** section 5–6 of the [release-readiness checklist](ARCH-INV-10-release-readiness-and-deployment-checklist.md) and section 5/7 of the production readiness report (2026-12-02, Claude-Testing `Reports\`), for sequencing and rollback. Business rules stay in [`docs/BUSINESS_DECISIONS.md`](../BUSINESS_DECISIONS.md).
**Sources:** owner's dashboard review (2026-12-03), repository code at `832b942`, and the providers' current documentation (read 2026-12-03): Railway [GitHub autodeploys](https://docs.railway.com/guides/github-autodeploys), [deployments](https://docs.railway.com/reference/deployments), [healthchecks](https://docs.railway.com/reference/healthchecks), [environments](https://docs.railway.com/reference/environments), [variables](https://docs.railway.com/variables/reference), [config as code](https://docs.railway.com/reference/config-as-code), [plans](https://docs.railway.com/pricing/plans); Vercel [environments](https://vercel.com/docs/deployments/environments), [promoting a deployment](https://vercel.com/docs/deployments/promoting-a-deployment), [Instant Rollback](https://vercel.com/docs/instant-rollback), [project settings](https://vercel.com/docs/project-configuration/project-settings), [environment variables](https://vercel.com/docs/environment-variables). Dashboard labels can differ slightly from the documentation; where a control is described but its screen is not named, this runbook says so.

---

## 1. B2 verdict — **PARTIAL (no development needed; nothing blocks hosted staging)**

The deployment architecture is known and the isolation of the frontend and the staging database is confirmed. Six items can only be confirmed by the owner in the dashboards or at execution time. Each is folded into a gate below (S0, W1, W2), so none of them needs another review cycle.

| # | Item | Result | Evidence / remaining check |
|---|---|---|---|
| 1 | What deploys on Git activity | **Known** | Railway production deploys on every push to `main`; Railway staging on every push to `feature/WEB-MAINT-01-maintenance-mode` (head `11c9b5b`, already in `main`). Vercel: push/merge to `main` = Production deployment; push to any other branch or a pull request = Preview deployment. Pushing the ARCH-INV-10 branch therefore deploys **nothing** on Railway and one **Preview** on Vercel. |
| 2 | Safe hosted-staging deployment | **Plan ready** (section 3) | Push the feature branch only (no pull request), then point the Railway **staging** service at it. Production watches only `main`. |
| 3 | Preview → staging only | **Confirmed for new previews**; one check left | Preview `REACT_APP_API_URL` = staging for every non-production branch (owner removed the branch filter). It applies only to **new** builds, and the value is inlined at build time. Older preview builds made before the change had **no** value (the filter limited it to `feature/CKA-15-price-usd`), so they call `http://localhost:5000` and cannot reach production. They can be ignored. **Check S0-4:** the production backend's CORS accepts every `*-sanjays-projects-7230cec0.vercel.app` origin, so CORS does not isolate previews. Isolation rests on the API URL, plus Vercel Deployment Protection if enabled (record it). |
| 4 | Production `DATABASE_URL` → production Postgres | **Open: proved at W1, before any write** | The variable exists but its target is unconfirmed. **W1-a:** the owner states its *form* only, never the value (a reference to the production Postgres service, or a literal whose host is that service's). **W1-b:** read-only cross-check. With the owner signed in to the production admin, the shipment list and the maintenance setting (`updatedAt`/`updatedBy`) are compared with a read-only database session on `crossover.proxy.rlwy.net:54308`. Production has 1 shipment (SHIP-2026-001); staging has 22 (21 `GATE3B-TEST`), which makes the comparison decisive. **W3** then proves write-through: the maintenance switch set in admin must appear in the database. |
| 5 | Auth, e-mail, API, CORS, build | **Code verified**; two owner checks | **Auth:** the backend refuses to start in production with the default JWT secret (`NODE_ENV=production` + default ⇒ exit). **S0-2:** staging's `JWT_SECRET` must differ from production's, otherwise a staging admin token is valid on production (same `admin-1` user id). **E-mail:** inquiry notifications go to `INQUIRY_EMAIL` (else the first Contact e-mail) via Resend; `CONTACT_FORM_DRY_RUN` is ignored when `NODE_ENV=production`, so production cannot be left in dry-run by accident. **S0-3:** record staging's `RESEND_API_KEY` set/unset and its `INQUIRY_EMAIL` recipient. **API:** the frontend reads only `REACT_APP_API_URL`. **CORS (production):** `www.chitrakala-arts.com`, `chitrakala-arts.vercel.app`, `FRONTEND_URL` and all project previews. **Build:** Vercel CRA build passes with `CI=true`; Railway Nixpacks, root `/server`, `node server.js`, restart on failure. |
| 6 | `DEFAULT_ADMIN_PASSWORD` | **No insecure default access** (hygiene item after launch) | Used only when the `users` table is **empty** (first boot), to create `admin`. Production has admin users, so it is dormant; there is no hard-coded password anywhere in the server code. `ADMIN_USERNAME`/`ADMIN_PASSWORD` are read only by the manual script `server/updateAdmin.js`, never at runtime. **After launch (owner):** delete these three variables from production; confirm the live admin password is not the `DEFAULT_ADMIN_PASSWORD` value. |
| 7 | Maintenance mode during updates | **Verified in code** | The switch is stored in the database (`app_settings`), so it survives backend and frontend redeploys. While on: the public site shows the maintenance page, `POST /api/order-requests` returns **503** before any write, and admin works. The public frontend **fails open**: if the backend is unreachable it shows the normal site, whose API calls then fail. Hence the healthcheck (item 12) and the backend-then-frontend order. Public **read** APIs keep answering under maintenance, which is used for the W14 checks. |
| 8 | Pause/resume automatic production deploys | **Controls documented**; set at W2 | **Railway:** the automatic-deploy control on the service ("Click **Disable** to stop deploying automatically on new commits"; **Enable** resumes). The docs don't name the screen; look under the production backend service → Settings → Source/Deploy. With it off, deploy manually with **⌘K / Ctrl+K → "Deploy Latest Commit"**. **Vercel:** Settings → **Environments → Production → Branch Tracking → turn off "Auto-assign Custom Production Domains"**. A merge to `main` then builds a *staged* production deployment that serves nothing until you choose **… → Promote**, which needs no rebuild. Alternative: Settings → Build and Deployment → **Ignored Build Step → "Don't build anything"**. |
| 9 | Railway backend rollback | **Verifiable strategy defined** (section 5) | Older deployments marked REMOVED keep their image only for a limited time: Hobby **72 h**, Pro **120 h** (Free/Trial 24 h). Within that window **Rollback** restores the previous image, settings and variables. After it, **Redeploy** rebuilds from that deployment's source. The live `6bc5451` deployment becomes REMOVED at W7, so the window starts then. Independent fallback that needs no retained image: a GitHub branch `rollback/arch-inv-09-6bc5451`. Switch the service's trigger branch to it and deploy the latest commit. **Rehearsed on staging at S7.** |
| 10 | Vercel Instant Rollback | **Available**; limits recorded | It points the domains back at an existing build: no rebuild, and that build's baked-in variables (the production API URL). **Hobby** can roll back only to the *immediately previous* production deployment; **Pro** to any earlier one. After a rollback, automatic domain assignment is switched off until you promote again. `6bc5451` will be the immediately previous deployment as long as **nothing else is promoted in between**. Record the plan (S0-5). |
| 11 | Old/new compatibility | **Verified** (section 4.3) | Old code works with the migrated schema (additive; staging has run older code on it since 2026-11-30). The new backend accepts the old frontend: `country_code` is optional, so an older client simply records no quote. The new frontend needs the new backend (new admin routes), so deploy the **backend first** and roll back the **frontend first**. |
| 12 | Healthcheck | **Available; recommended** (set at W2) | `GET /api/health` returns `{"status":"ok"}` with 200 and needs no database. The server only starts listening after database initialisation succeeds, and exits on failure. So a 200 also means startup completed. With **Healthcheck Path `/api/health`** set, Railway makes the new deployment active **only after a 2xx** (default timeout 300 s). The old deployment keeps serving until then, and a broken build never replaces the working one. It is checked only during deploys. Set it in the dashboard: `server/railway.json` has no healthcheck key, and Railway reads the config file from the repository root unless its absolute path `/server/railway.json` is configured, so this needs no code change. |

**Not done here (not authorised or not possible):** no dashboard was opened, no variable read or changed, nothing deployed, no database connection.

## 2. Deployment architecture (as confirmed 2026-12-03)

| | Production | Staging | Vercel Preview |
|---|---|---|---|
| Frontend | Vercel project `chitrakala-arts`, `www.chitrakala-arts.com`, branch `main`, current `6bc5451` | — (staging has no frontend of its own) | every non-`main` branch and every pull request |
| Backend | Railway `chitrakala_arts` / `production`, `chitrakalaarts-production.up.railway.app`, branch `main`, auto-deploy **on**, no healthcheck | Railway `staging`, `chitrakalaarts-staging.up.railway.app`, branch `feature/WEB-MAINT-01-maintenance-mode`, auto-deploy **on** | uses the staging backend |
| Database | Railway Postgres (production), public proxy `crossover.proxy.rlwy.net:54308/railway` | `Postgres-Staging` (public proxy `shinkansen.proxy.rlwy.net:41009/railway`), ARCH-INV-10 migration **applied** 2026-11-30 | staging |
| `REACT_APP_API_URL` | production backend | — | staging backend (all preview branches; new builds only) |
| What a Git action deploys | push/merge to `main` → Railway production **and** Vercel production | push to `feature/WEB-MAINT-01…` (or whatever branch staging tracks) | push to any other branch / open a PR |
| Open checks | `DATABASE_URL` form (W1-a), DB identity (W1-b), plan/retention (S0-5) | `JWT_SECRET` ≠ production (S0-2), e-mail variables (S0-3) | Deployment Protection (S0-4) |

**Railway PR environments (S0-1):** enabled in Project Settings → Environments. When on, opening a pull request creates a temporary environment, and the docs don't say which variables it copies. A hard-coded production `DATABASE_URL` could then reach a PR backend. **Rule: no pull request is opened until S0-1 confirms PR environments are off** (or that no environment copies production variables). The branch is pushed without a pull request; the owner opens the PR later.

## 3. Hosted staging plan

> **Executed and accepted 2026-12-03** (owner authorisation for S1–S8). Results, findings F1–F7 and evidence: [ARCH-INV-10-hosted-staging-results.md](ARCH-INV-10-hosted-staging-results.md). The rollback branch `rollback/arch-inv-09-6bc5451` now exists on GitHub at `6bc5451`.

**Goal:** the exact release commit running on Railway staging plus a matching Vercel Preview, both on staging services only, with one focused end-to-end smoke test. The 149 browser tests are **not** repeated.

| Step | Who | Action | Stop if |
|---|---|---|---|
| **S0** | Owner (≈10 min, dashboards, read only) | **S0-1** Railway Project Settings → Environments: PR environments off? **S0-2** staging `JWT_SECRET` was generated separately from production (say "different"; never paste it). **S0-3** staging variables: `NODE_ENV`, `RESEND_API_KEY` set/unset, `INQUIRY_EMAIL` recipient, `CONTACT_FORM_DRY_RUN`. Decide whether one staging inquiry may e-mail that inbox. **S0-4** Vercel Settings → Deployment Protection: is Vercel Authentication on for previews? **S0-5** Railway plan (Hobby/Pro) and Vercel plan (Hobby/Pro). | PR environments on and copying production variables, or `JWT_SECRET` shared → fix first (owner change, separately approved) |
| **S1** | Claude (read-only) | Staging baseline: run the A2/A3 fingerprint and preflight (`server/scripts/gate3b/`), plus counts of `GATE3B-TEST` rows. The owner enters staging credentials with `setup_staging_env.ps1` (or the existing Gate 3B config); they never pass through chat. | the identity check doesn't show staging |
| **S2** | Claude | `git push origin feature/ARCH-INV-10-inventory-ops-hardening`: **branch only, no pull request**. Then `git ls-remote` shows the pushed head and `main` still `6bc5451`. | `main` moved, or any production deployment started |
| **S3** | Owner | Railway → `staging` → backend service → Settings → Source → change branch `feature/WEB-MAINT-01-maintenance-mode` → **`feature/ARCH-INV-10-inventory-ops-hardening`**. Auto-deploy is on, so a deployment starts (otherwise ⌘K → Deploy Latest Commit). Recommended: also set Healthcheck Path `/api/health` on staging. Startup runs the same database initialisation as today; `server/db.js` init is unchanged since `6bc5451`. | the build or start fails → switch the branch back (staging only) |
| **S4** | Claude (read-only HTTP) | **Version proof.** The Railway staging deployment shows the pushed SHA, and the Vercel Preview for the branch shows the same SHA. Fingerprint route `GET /api/admin/inventory-alerts` without a token: **401** on staging (route exists, new code) and **404** on production (route absent). `GET /api/health` 200. In the Preview, every API request goes to `chitrakalaarts-staging…` and **none** to `chitrakalaarts-production…` (browser network log). | any production host in the preview's requests, or a SHA mismatch |
| **S5** | Claude in the browser pane (the owner signs in to the staging admin, and to Vercel if previews are protected) | **Focused smoke test, synthetic and tagged, no new artwork.** Reuse one existing hidden `GATE3B-TEST` sized artwork. Create shipment `GATE3B-TEST-HOSTED-01` (first check the reference is unused) with **1 line × 2 units**. Then: Shipped with **Departure date unknown** → In Transit → Customs → Delivered **2026-11-09**. Check "Not recorded", Arrived 2026-11-09, Receipt recorded today. Inspect both → **Available**. Publish the artwork temporarily. **Public preview:** artwork page shows price and In Stock; inquiry as `hosted-smoke@example.invalid` with a US pricing country (quote stored). **Admin:** confirm → reserve unit 1 → fulfil → **SOLD**; unit 2 stays Available; close the shipment; **hide the artwork again**. Also check About, Contact (as configured on staging), INR/USD price display and image loading. | any step fails → stop. Staging data is kept (audit history), and the finding is classified as an application defect or a test/data issue |
| **S6** | Claude (read-only) | Staging after-fingerprint. All rows **not** tagged `GATE3B-TEST` are identical to S1. New rows: 1 shipment, 1 line, 2 units and their movements, 1 order. Manifest quantity = units; no duplicate units or movements; the one SOLD unit has exactly one order line. | any untagged row changed |
| **S7** | Claude (push) + Owner (switch) | **Rollback rehearsal (CP3) on staging, about 10 min, recommended.** Push branch `rollback/arch-inv-09-6bc5451` at `6bc5451`; this creates a harmless Preview on staging. Switch staging to that branch and deploy: `/api/admin/inventory-alerts` → **404**, health 200, public pages and admin load on the migrated schema, and the S5 records display. Switch staging back to the ARCH-INV-10 branch → **401** again. This proves the branch-based backend rollback and old-code/new-data compatibility on Railway itself. | the old code fails on the migrated schema → production rollback relies on the Railway image Rollback only; record that |
| **S8** | Claude | Results document `ARCH-INV-10-hosted-staging-results.md`, committed locally; artifacts in Claude-Testing `Evidence\`. | — |

**Minimum acceptance for hosted staging:** S4 version proof; S5 whole flow green (shipment → receipt → inspection → AVAILABLE → inquiry → reservation → fulfilment → SOLD, with B1 dates); S6 preservation; Preview isolated from production; S7 rollback proven, or its absence recorded.

## 4. Production cutover — final W1–W15

**Authorisation:** one written authorisation from the owner for W1–W15 (and a separate yes at W15-b for the real inquiry). Every gate is a hard stop: if a gate fails, nothing continues without a new owner decision.

**Before the window:** hosted staging accepted (section 3). The owner freezes artwork edits in production admin until W7 (the running production code replaces Size IDs on every save).

| # | Step | Who | Gate — **stop if not met** | Rollback |
|---|---|---|---|---|
| **W1** | **Baseline + database identity (read-only).** **(a)** Owner: in Railway production backend → Variables, confirm `DATABASE_URL` is a reference to the production Postgres service, or a literal whose host is that service's (state the form only). **(b)** The owner runs `setup_production_env.ps1` (credentials stay local). Claude, in a read-only session: identity, preflight, fingerprint *before*, schema snapshot and diff, Size-ID pre-check #1 (25 pairs), references SHIP-2026-002/003 free, public-unavailability list, Contact baseline. **(c)** With the owner signed in to production admin, Claude compares admin Shipments (only SHIP-2026-001, 4 pending units) and the maintenance setting's `updatedAt`/`updatedBy` with the database. | **G1:** the backend's data = the audited database; 25/25 pairs valid; max Size ID 989; schema = baseline; only SHIP-2026-001 | read-only |
| **W2** | **Deployment isolation and controls (owner).** Railway production backend: **Disable** automatic deployments; set **Healthcheck Path `/api/health`**; record the ACTIVE deployment id and commit (`6bc5451`). Vercel: **turn off Auto-assign Custom Production Domains**; record the current production deployment (`6bc5451`). Confirm PR environments are off (S0-1). | **G2:** both auto-deploy controls off and recorded; healthcheck saved; deployment ids recorded | turn the controls back on |
| **W3** | **Maintenance mode ON** (Claude in admin → Site Settings). Verify: the public site shows the maintenance page; `POST /api/order-requests` → 503; read-only DB shows `maintenance_mode = true` with this time and user (**write-through identity proof**). | **G3:** all three true | **CP1** switch off |
| **W4** | **Fresh backup + restore proof** (consistent dump with `PGPASSWORD` and individual variables, never `DATABASE_URL` as `-d`; restore into a local `chitrakala_scratch_*`; fingerprint comparison). The 2026-12-01 backup is also kept. | **G4:** restore fingerprint = W3 state | **CP0** = this dump |
| **W5** | **Migration** `migrate_arch_inv10_customer_pricing.sql`: one transaction, stop on first error. | **G5:** committed without error; 4 indicators true | failed → the transaction rolls back by itself; committed but wrong → leave it in place (additive; old and new code both work with it). The rollback script is only allowed while no quote exists (before W15) and only on owner decision |
| **W6** | **Pre/post migration preservation comparison:** preflight and fingerprint *after* vs W4. | **G6:** fingerprint identical (only the new columns and tables differ) | as W5 |
| **W7** | **Backend deployment.** Claude: `git fetch`; verify `origin/main` = `6bc5451`; fast-forward `main` to the approved head and push. Railway (auto-deploy off) deploys **nothing**; Vercel builds a **staged** production deployment that is **not** promoted. Then the owner: Railway production backend → ⌘K → **Deploy Latest Commit**; it goes active only after `/api/health` 200. Claude checks: deployment SHA = approved head; `/api/admin/inventory-alerts` → 401; health 200; admin opens the new screens (Shipments, Physical Inventory, Movements, Order Requests); public **read** APIs answer with W1 prices; fingerprint unchanged. | **G7:** all true; maintenance still on | **CP3-backend** (section 5) |
| **W8** | **Frontend deployment.** The owner promotes the staged Vercel production deployment (Deployments → the `main` deployment with the approved SHA → **… → Promote**). Claude: the site still shows the maintenance page; admin pages show the B1 checkbox and the "Arrived / Receipt recorded" columns; the browser network log shows only the production API. | **G8:** promoted SHA = approved head; no preview/staging host | **CP3-frontend** (Instant Rollback to `6bc5451`) |
| **W9** | **Size-ID and existing-inventory revalidation**, immediately before writes: pre-check #2 (25 pairs) + reconciliation report from the 25-row input; SHIP-2026-001 still 4 pending units; 0 existing units for the 25 pairs. | **G9:** 25/25 OK; 25 ADD_UNITS; 0 existing units | read-only |
| **W10** | **Create the two arrival batches** (admin): **SHIP-2026-002** (DRAFT; notes ARRIVAL-COURIER-1, DHL, 11 pieces, cost INR 60,701 as text) + 7 lines / 7 units; **SHIP-2026-003** (DRAFT; notes ARRIVAL-HAND-1, hand-carried, 98 pieces arrived, 97 recorded here, 1 under review, freight INR 0) + 18 lines / 39 units. Rhythms of Heritage is **excluded**; Timeless Tribal Harmony and SHIP-2026-001 are not touched. | **G10:** 7/7 and 18/39 lines/units; report matches; the owner glances at both manifests | while DRAFT: remove the line or cancel the shipment with a reason (units archived with movements, D3) |
| **W11** | **Arrival, inspection, availability.** Each shipment → **Shipped** (carrier "DHL" / "Hand-carried"; tick **Departure date unknown**; no tracking number) → In Transit → Customs → **Delivered 2026-11-09** (courier) / **2026-11-07** (hand-carried). **Check G11a before going on.** Then inspect each unit (note "Condition Good per owner V4 worksheet") → **Available**; a damaged piece → Damaged with notes; then **Close** both shipments. | **G11a:** shipped date "Not recorded"; delivered dates exact; 46 Received, each with exactly one CREATED/SHIPPED/RECEIVED; Arrived = those dates; Receipt recorded = today. **G11b:** 46 Available (or owner-confirmed Damaged); shipments Closed | wrong arrival date: re-save Delivered **before Close**; wrong unit: **CP4**; wrong batch: **CP4-batch** |
| **W12** | **Contact + Earthy Bloom.** Clear the placeholder phone (hidden); address and hours stay hidden; the e-mails and the Instagram link are unchanged (the owner confirms both e-mails). Publish **Earthy Bloom** (Show on website only). | **G12:** Contact shows verified e-mails only; Earthy Bloom Size IDs 968–972, SKU and prices unchanged; Set of 4 In Stock | edit back to the W1 baseline |
| **W13** | **Availability and preservation verification** (read-only): public-unavailability list, availability report, fingerprint *after* vs W6, older artworks (Timeless Tribal Harmony, legacy stock-less listings). | **G13:** unavailable = Rhythms of Heritage 18" + Earthy Bloom 4/6/8/10" singles only; differences limited to the new shipments, lines, units, movements, Earthy Bloom visibility and the Contact phone; every existing price, SKU, size, image and order identical | CP4 / CP4-batch; CP0 only for corruption |
| **W14** | **Pre-release checks under maintenance:** public read APIs for the home/category data and three existing artwork pages (prices = W1, availability as G13); About/Contact data; admin order screens; image URLs 200. | **G14:** all pass → the owner authorises W15 | fix or roll back before going public |
| **W15** | **Maintenance OFF, then live verification.** **(a)** Maintenance off (only after G1–G14). **(b)** Immediately: customer pages (home, categories, three artworks, About, Contact; INR / USD / other-country display) and, **with the owner's explicit yes, one real inquiry** to the business inbox (the e-mail must arrive). **(c)** Owner: re-enable Railway auto-deploy, and re-enable Vercel auto-assign when no further rollback is expected. Keep the healthcheck. **(d)** Final read-only audit, results document, backups retained. | **G15:** pages correct; inquiry stored with its quote; e-mail received | **CP5:** maintenance back on within minutes, then CP3 / corrections |

**Global stop rule:** at any of these, turn maintenance on, stop, and the owner decides CP3, a CP4 correction or, for real corruption only, CP0:
- an unexplained fingerprint difference;
- a changed published price, SKU or size;
- a duplicate unit or movement;
- a failing smoke page;
- an unexplained unavailable artwork;
- any request going to a staging/preview host from production.

### 4.1 Where each required cutover item is covered

| Required item | Step |
|---|---|
| 1 Final schema and data baseline | W1 |
| 2 Deployment isolation and auto-deploy controls | S0, W1-a, W2 |
| 3 Maintenance on and verified | W3 |
| 4 Fresh backup with restore proof | W4 |
| 5 Approved additive migration | W5 |
| 6 Pre/post migration comparison | W4 → W6 |
| 7 Controlled backend deployment and health | W7 |
| 8 Controlled frontend deployment | W8 |
| 9 Size ID and existing inventory revalidation | W9 |
| 10 Two arrival batches | W10 |
| 11 Arrival recording, inspection, AVAILABLE | W11 |
| 12 Contact correction and Earthy Bloom | W12 |
| 13 Availability verification incl. older artworks | W13 |
| 14 Customer smoke and real inquiry e-mail | W14 (under maintenance), W15-b (live, explicit yes) |
| 15 Maintenance off only after checks pass | W15-a after G1–G14 |

**Why W15 turns maintenance off before the real inquiry:** inquiries are refused (503) while maintenance is on, so the real inquiry and its e-mail can only be verified on the live site. Everything else is checked under maintenance first (W14), and CP5 puts maintenance back on within minutes.

### 4.2 Business rules carried into the cutover

- Every existing artwork, size, SKU, price, image, order and the audit history is preserved. USD prices don't change, and no Recalculate is run.
- The only schema change is the approved additive migration.
- First arrival: 25 rows, 46 units, 108 pieces. Arrival dates: courier 2026-11-09, hand-carried 2026-11-07. Departure dates are unknown, recorded with the B1 option.
- Rhythms of Heritage is excluded (duplicate investigation). Timeless Tribal Harmony stays as it is. SHIP-2026-001 and its four pending units are preserved.
- SHIP-2026-002 and SHIP-2026-003 are re-checked free at W1 and W9. The unique constraint backs this up.
- Earthy Bloom is published only after its stock is received and inspected.
- Contact shows the verified e-mails only.
- Deferred: dynamic set/individual selling and landed-cost allocation.

### 4.3 Compatibility during the deployment window

| Combination | When | Works? |
|---|---|---|
| Old backend + old frontend + migrated schema | W5–W7 | Yes: additive migration; staging has run older code on it since 2026-11-30 (S7 re-proves it on Railway) |
| New backend + old frontend | W7–W8 (minutes) | Yes: `country_code` optional (no quote recorded); old screens use existing routes. Maintenance on, admin frozen |
| New backend + new frontend | from W8 | Target state |
| New frontend + old backend | only if the backend alone were rolled back | **No**: new admin routes return 404. Hence frontend rolled back first |

## 5. Rollback and correction procedures (no deletion of shipments, units or movements)

| Id | Use when | Procedure | Data effect |
|---|---|---|---|
| **CP1** | a problem before W5 | Maintenance off; nothing else has changed | none |
| **CP3-frontend** | frontend misbehaves (after W8) | Vercel → production tile or Deployments → `6bc5451` deployment → **Instant Rollback**. Hobby: only while it is the immediately previous one, so promote nothing else in between. Auto-assign stays off afterwards. | none; uses the old build with its own baked-in production API URL |
| **CP3-backend** | backend misbehaves (after W7) | **Frontend first** (CP3-frontend), then the backend: **(1)** Railway → Deployments → the `6bc5451` deployment → **Rollback**, within image retention (Hobby 72 h / Pro 120 h after W7). **(2)** After that, or if the option is missing: Settings → Source → branch **`rollback/arch-inv-09-6bc5451`** → ⌘K Deploy Latest Commit (rehearsed at S7), then switch back after the fix. **(3)** Last resort: a `git revert` of the release on `main` (owner-approved push). | **none**: schema and every inventory/order record stay. The old code reads them (no new status or column it depends on). A code rollback **never** reverses the migration or inventory writes. |
| **Date correction** | arrival date mistyped | Re-save Delivered with the right date **before** the shipment is Closed | shipment date only; units and movements untouched |
| **CP4** | one unit wrong (extra, wrong size, damaged) | Admin: unit → **Archived** (or Damaged) with a reason; append-only movement | unit kept, history kept |
| **CP4-batch** | a whole batch must come out of sale | **DRAFT:** cancel the shipment with a reason, which archives its pending units with a movement each (D3/D3b). **After Shipped:** finish to Delivered (In Transit units cannot be archived), then archive each unit with the reason | everything kept; archived units never count as available |
| **Order-linked units** | a RESERVED or SOLD unit is involved | The application **refuses** to archive RESERVED or SOLD units (no transition exists). First resolve the order relationship through the audited order workflow (release the reservation or cancel the order, with a reason), then correct the unit. SOLD units are never archived. | audited |
| **CP5** | live problem after W15 | Maintenance on immediately, then the fitting CP above | none |
| **CP0** | **genuine data corruption only**, last resort | Restore the W4 dump **only** with owner approval. First export and record every change since W4 (inquiries, orders, quotes, shipments, units, movements, settings) and plan their re-entry. A restore discards them. | replaces the database |
| ~~CP4b~~ | — | **Permanently withdrawn (2026-12-03):** it deleted movement history. Any destructive inventory cleanup needs a separate review and written approval | — |

## 6. Owner actions in one place

| When | Where | Action |
|---|---|---|
| S0 | Railway / Vercel dashboards | 5 read-only checks (PR environments, staging JWT secret differs, staging e-mail variables, Deployment Protection, plans) |
| S3 | Railway staging backend → Settings → Source | branch → `feature/ARCH-INV-10-inventory-ops-hardening` (and Healthcheck Path `/api/health`) |
| S7 | same | branch → `rollback/arch-inv-09-6bc5451`, deploy, then back |
| W1 | Railway production backend → Variables; PowerShell | state the `DATABASE_URL` form; run `setup_production_env.ps1`; sign in to production admin |
| W2 | Railway production backend; Vercel Settings → Environments → Production | Disable auto-deploy; Healthcheck `/api/health`; record ids; turn off Auto-assign Custom Production Domains |
| W7 / W8 | Railway ⌘K; Vercel Deployments | Deploy Latest Commit; Promote |
| W15 | — | yes for the real inquiry; re-enable the controls |
| After launch | Railway production Variables | delete `DEFAULT_ADMIN_PASSWORD`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` (confirm the admin password differs) |
