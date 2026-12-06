# ARCH-CICD-01 Phase 4: approval-gated production release (plan)

Status: **R0 approved on 2026-12-06 (plan, decisions D1–D6, and merging this plan). R1–R9 approved and done on 2026-12-06
(R2 preparation is complete on the owner's side); results in sections 12–18. Phase 4 is complete; the final documentation
merge and lifting the `main` freeze need separate approval.** The only hosted changes so far are R3 (the approved promotion moved `staging` to the candidate) and R5
(the new rollback branch), plus the staging credential replacement (section 14). R6 deployed the candidate to the production
backend together with the replacement credential (section 15), and R7 promoted the staged frontend build of the candidate (section 16); R8 accepted the release (section 17), and R9 revoked the historical credential (section 18). The databases and the hosting
settings were not changed. Environment identifiers and security details are kept outside the
repository.

## 1. Principles

- **A production release is a manual, owner-approved change.** Railway production automatic deployment and Vercel
  automatic promotion stay **off**. Nothing in GitHub Actions can deploy production, and GitHub holds no production
  credential.
- **Minimum viable: no new workflow, test framework or infrastructure.** It reuses:
  - the five required CI checks;
  - the staging promotion and its read-only verification;
  - the guarded production backup runner;
  - the platforms' own deploy, promote and rollback controls.
- **The site is inquiry-based.** A release never changes business data. Data correction or restore is a separate,
  approved operation (see the ARCH-INV-10 runbook).

## 2. Read-only baseline (2026-12-06)

| | Value |
|---|---|
| Production backend (Railway) | Commit `711d469`, deployed 2026-12-04. Tracks `main`, automatic deployment **off**, "Wait for CI" off, healthcheck `/api/health`, root `/server`. `/api/version` and `/api/health/ready` do not exist in this commit (404) |
| Production frontend (Vercel) | `711d469` on the custom domains. Automatic assignment of production domains **off**. Later `main` commits exist only as staged production builds (`9f6f422`, `c13d426`), not promoted |
| Production public state | Health 200, maintenance off, 42 public artworks, admin refuses anonymous access (401), security headers present |
| Staging | `staging` = `9f6f422`; Railway staging runs it; hosted verification 17/17 (Phase 3, S6) |
| `main` | `c13d426` (Phase 3 close-out); CI green in all five checks |
| Unused duplicate Railway project | No connected branch, so a merge to `main` does not deploy it |
| Database backups | Railway keeps no managed backups on the current plan. Backups are made with the guarded runner (`server/scripts/gate3b/run_production_backup.js`, offline re-verification `verify_production_backup.js`). The latest is from 2026-12-04, after go-live: checksum valid, restore proof PASS. Data may have changed since, so a fresh backup is required at release time |

## 3. Release candidate

- **Candidate (D1, accepted):** the merge commit of this plan on `main`. Its runtime code equals `c13d426` and
  `9f6f422`. It is recorded after the merge, and `main` stays frozen at it until R9.
- **Change since production (`711d469` → `c13d426`, 30 commits):** all CI tooling, tests and documents, except:
  - **Backend:** `server/deploymentInfo.js` (new) and 15 lines in `server/server.js`, which add `GET /api/version` and
    `GET /api/health/ready`. They are read-only, cached, and expose no configuration.
  - **Frontend:** `src/utils/release.js` (new) and 7 lines in `src/index.js`, which add `<html data-release="<commit>">`.
  - **Unchanged:** no migration, no schema change, no dependency change; `server/railway.json` is unchanged.
- **Runtime equivalence:** the runtime code of `c13d426` is identical to `9f6f422`, which staging runs and verified
  17/17.
- **Verified on the staged Vercel build of `c13d426`:**
  - `data-release` reports the full commit;
  - it calls only the production API.
- **Risk:** low. A release adds two read-only endpoints and one HTML attribute. Both old and new code work with the
  current schema.

## 4. Release procedure (each step needs its gate; stop on any difference)

| Step | Who | Action | Gate (stop if not met) | Rollback |
|---|---|---|---|---|
| R0 | Owner approval | Approve this plan, the owner decisions (section 8) and the candidate. Freeze `main` until R9. | Written approval names the release commit | — |
| R1 | Claude, read-only | Preflight: the candidate is the `main` head, and its push-run CI is green with all five checks. Production controls are still off (Railway automatic deployment, Vercel auto-assign; the duplicate project has no branch). Record the production baseline: deployments, public state, fingerprints. | All true and recorded | — |
| R2 | Owner (separately approved) | Credential rotation, preparation only (tracked privately): create the replacement credential and decide the staging side. Nothing is changed in Railway at this step. | Private checklist passes | nothing to undo (the old credential still works) |
| R3 | Owner starts "Promote to staging" (approval in the `staging` environment) | Promote the candidate to `staging`. Railway staging deploys it. Then run "Staging verification (read-only)" for the same commit. Skipped if the candidate already is `staging`. | Verification 17/17; `/api/version` = candidate | Phase 3 plan, section 5 |
| R4 | Owner provides a temporary credential file; Claude runs the runner | **Fresh production backup with restore proof** (`run_production_backup.js`, consistent snapshot, restore into a local `chitrakala_scratch_*` database, fingerprint comparison). The credential file is removed afterwards. | Checksum written; restore PASS (row counts, fingerprints, schema identical) | — (read-only) |
| R5 | Claude (GitHub write, approved at R0) | Create the backend rollback branch `rollback/arch-inv-10-711d469` at `711d469`. Record the production rollback references: the Railway `711d469` deployment and the Vercel `711d469` deployment. | Branch at exactly `711d469`; references recorded | delete nothing; the branch stays until the release is closed |
| R6 | **Owner, Railway production** | Stage the replacement credential (R2) and deploy the latest `main` commit **in the same deployment**. Before deploying, check that the staged details list only that variable. **Commit gate:** a frozen `main` alone is not proof of what Railway builds. Read the commit on the new deployment's card while it builds and confirm it is the full candidate SHA; if it is any other commit, cancel the deployment before it becomes active (or roll back per section 5 if it already did) and stop. Railway switches only after `/api/health` answers. | Deployment active; `/api/version` = candidate; `/api/health/ready` 200; health 200; admin 401 | Section 5, backend |
| R7 | **Owner, Vercel** | Promote the staged production deployment whose commit is the candidate (Deployments → that deployment → Promote). | Custom domain serves `data-release` = candidate; only the production API is called | Section 5, frontend |
| R8 | Claude, read-only | Post-release verification (section 6). | Every check passes | Section 5 |
| R9 | Owner, then Claude | When the owner accepts the release (no rollback expected), the owner revokes the old credential (private checklist). Then the audit record (section 7), the tracker, the journal and the private trackers are updated, and the `main` freeze is lifted. | Old credential revoked; recorded | — |

**Maintenance mode** is not used for this release (recommended, decision D4): there is no migration, and Railway
switches traffic only after the healthcheck passes. It stays available as the emergency control.

**Global stop rule:** at any unexpected difference stop, keep the current state and roll back per section 5 if production
is affected. The differences that trigger it:
- a different commit;
- a failing health or readiness check;
- a changed public price, catalogue or content fingerprint;
- a request to a staging or preview host;
- an admin endpoint that answers anonymously.

## 5. Rollback

Frontend first, then backend. No data rollback is needed because nothing in the release changes data.

- **Frontend:** Vercel → the `711d469` production deployment → **Instant Rollback**. It must stay the immediately previous
  production deployment, so promote nothing else until the release is closed. Auto-assign stays off.
- **Backend, preferred:** Railway → production deployments → the `711d469` deployment → **Rollback**. Railway documents
  that a rollback restores the image and that deployment's variables. The old credential therefore stays valid until
  R9, so a rollback works. Available only within the plan's image retention (72 hours on the current plan).
- **Backend, fallback:** Settings → Source → branch `rollback/arch-inv-10-711d469` → Deploy. Switch back to `main`
  after the fix. This is a production setting change, used only for a rollback.
- **Afterwards:**
  - Confirm production reports health 200 and the old public state, with `/api/version` returning 404 again (expected for
    `711d469`).
  - Record it in the journal.
  - `main` is not reverted. A fix goes through CI, staging and a new release.
- **Database:** restore from the R4 backup **only** for genuine corruption and only with separate owner approval. Any
  inquiries or orders received after R4 must be exported first (ARCH-INV-10 runbook, CP0).

## 6. Read-only post-release verification (R8)

The checks cover the same ground as the staging smoke, run by hand with GET requests only. The staging smoke tool
deliberately refuses production hosts, so it is not reused.
- **Release identity:** backend `/api/version` = the release commit; the custom-domain HTML has `data-release` = the
  release commit.
- **Health:** `/api/health` 200; `/api/health/ready` 200 with `database: ok`; maintenance mode off.
- **Catalogue:** artwork count and catalogue fingerprint equal to the R1 baseline. No private field; one artwork page and
  its image answer.
- **Public content:** About, Contact and settings fingerprints equal to the baseline.
- **Security:**
  - an admin endpoint refuses an anonymous request (401);
  - the security headers are present;
  - the frontend calls only the production API.
- **Platforms:** Railway production is still on `main` with automatic deployment off; Vercel auto-assign is still off;
  no unexpected deployment.

## 7. Audit record

- **In the technical journal**, one entry per release. It names:
  - the release commit and the approval (who, when, what was approved);
  - the preflight results and the backup evidence (file name, checksum, restore result; the file itself stays outside
    the repository);
  - the Railway and Vercel deployment identities before and after;
  - the verification results;
  - the rollback references and the outcome.
- **Platform records:** Railway and Vercel record their own GitHub deployments for the release commit.
- **Private details** (environment identifiers, credential handling) are kept in the private notes.

## 8. Owner decisions needed

| # | Decision | Recommendation |
|---|---|---|
| D1 | Release candidate | Merge this plan first. Then release the new `main` head after promoting it to staging and re-verifying it (R3), so that the release commit, the staging commit and the commit Railway deploys are the same |
| D2 | Order of the credential rotation | **Revised at R0:** coordinated with the release (prepared at R2, applied at R6, old credential revoked at R9). Railway does not document which commit a variable-only deployment builds, so a separate rotation could release newer code unintentionally. With `main` frozen at the approved candidate, the one deployment at R6 can only carry approved code |
| D3 | How the rotation is checked | One owner-sent Contact-form message after R7. It uses the same e-mail integration as inquiries, writes nothing to the database and changes no inventory or order state |
| D4 | Maintenance mode during the release | Off (no migration; healthcheck-gated switch). Turn it on only as an emergency control |
| D5 | Rollback branch | Approve creating `rollback/arch-inv-10-711d469` at R5 |
| D6 | Release window | A low-traffic time when the owner can do R6 and R7 directly after each other, and can roll back for at least an hour |

## 9. Release blockers (must be resolved before R6)

1. ~~**Credential rotation not prepared yet (R2).**~~ **Prepared (2026-12-06):** the owner created separate staging and
   production credentials; staging is done and verified (section 14). The production credential is applied at R6 and the
   old one revoked at R9 (tracked privately).
2. ~~**No current production backup.**~~ **Resolved at R4 (2026-12-06):** a fresh backup with restore proof (section 13).
   Inquiries received after it are not in it (section 5).
3. ~~**No backend rollback branch for `711d469`.**~~ **Resolved at R5 (2026-12-06):** `rollback/arch-inv-10-711d469`
   points at exactly `711d469` (section 13). Railway's image rollback window is limited, so the branch is the reliable
   fallback.
4. ~~**The candidate is not yet the staging-verified commit.**~~ **Resolved at R3 (2026-12-06):** `staging` runs the
   candidate and verified 17/17.

## 10. Deferred (not needed for a safe release)

- A `release-production.yml` workflow that verifies and records a release (assessment option 4a), and a deploy token in
  GitHub (4b).
- An automated production smoke.
- Railway "Wait for CI" (Phase 3, S7 skipped by decision).
- P3.6 (hosted browser and write tests).
- A Node version pin.
- Managed database backups (a paid Railway plan).
- Security hardening items tracked privately.

## 11. Effort (hours)

| Work | Claude | Owner |
|---|---|---|
| Assessment and this plan (done) | 4 | — |
| R1 preflight and baseline | 0.5 | — |
| R2 credential rotation (support and checks) | 1 | 0.5 |
| R3 promotion and staging re-verification | 0.5 | 0.25 |
| R4 production backup and restore proof | 1 | 0.25 |
| R5–R8 release window (deploys by the owner, checks, rollback readiness) | 1.5 | 1 |
| R9 audit record and documentation | 1 | — |
| **Total** | **about 10 (about 10 spent)** | **about 2** |

This is within the Phase 4 estimate of 12 h, because no workflow is built.

## 12. R1–R3 results (2026-12-06)

Approved for R1, R2 and R3 only, with the release candidate `3796267d8326b0a3ea84c00f5d04504ecdbdc001`. The evidence
logs stay outside the repository.

**R1, read-only preflight: PASS.**
- **Candidate:** `main` is exactly the candidate. Its push run of CI passed all five required checks.
- **Production:** Railway and Vercel both run `711d469`. Railway automatic deployment is off; Vercel automatic
  assignment of production domains is off; the unused duplicate project has no connected branch.
- **Backup evidence:** the latest production backup's checksum is valid and its offline re-verification passes. It is
  still from 2026-12-04, so R4 stays a gate.
- **Baseline recorded:** health, maintenance mode (off), 42 public artworks, catalogue, About, Contact and settings
  fingerprints, the site bundle, admin 401, and both platforms' deployment records.
- **Staged frontend:** the staged, unpromoted Vercel production build of the candidate reports `data-release` = the
  full candidate SHA and calls only the production API.

**R2, credential preparation: with the owner (tracked privately).** The owner was given the steps to create the
replacement credential and keeps it in their own password manager. The staging side was assessed without reading any
value; its handling is recorded privately and must be settled before the old credential is revoked (R9). Nothing was
changed in Railway, nothing was deployed or revoked, and no message was sent.

**R3, staging promotion: PASS.**
- **Pre-checks:** staging was healthy and ran `9f6f422`; the `staging` environment and `Protect staging` were
  unchanged; the candidate was on `main` with five green checks.
- **Run:** "Promote to staging" #2, started from `main` for the full candidate SHA. The check job decided
  `fast-forward` (`9f6f422` → `3796267`); the owner approved the `staging` environment; the promote job reported
  "staging is now `3796267…` (fast-forward); previous `9f6f422…`". The branch was not recreated and no protection was
  bypassed.
- **Deployment:** Railway staging deployed the candidate: `/api/version` reports the full candidate SHA, and readiness
  answers 200.
- **Verification:** the run's own verification job **17/17**, and a separate "Staging verification (read-only)" run #2
  for the same SHA **17/17**.
- **Unchanged on staging:** the public catalogue (39 artworks), the catalogue including hidden artworks, categories,
  maintenance mode (off), About, Contact and settings all have the same fingerprints as before the promotion. Only GET
  requests were made, so the database was not written.
- **Unchanged in production:** Railway production still has its single active `711d469` deployment and no new one;
  Vercel production still serves `711d469` (same bundle), with the candidate build staged and not promoted. Health,
  catalogue (42 artworks) and content fingerprints equal the R1 baseline.
- **Observation:** Vercel built its normal Preview deployment for the `staging` branch at the candidate. It is a
  protected preview that uses the staging API, not a production deployment.

**Next:** R4 and R5 were then approved and done (section 13).

## 13. R4–R5 results (2026-12-06)

Approved for R4 and R5 only. The backup, its checksum, the baseline and the evidence logs stay outside the repository.

**R4, fresh production backup with restore proof: PASS (after one known tool limitation).**
- **Identity, checked before connecting:** the production database endpoint was confirmed in the Railway production
  environment, and it differs from the staging endpoint. The temporary credential file was Git-ignored and was checked by
  the runner against the stated production host, port and database; the runner refuses staging and local targets.
- **Read-only:** the runner opened a read-only session (server-enforced), and the write probe was refused. It has no
  migration or write step. The server is PostgreSQL 17.11 (checked). The database content also looked like production
  (About image on the production host, no staging test shipment).
- **Backup:** `production_backup_2026-12-06T03-54-55_pg17.11.dump`, 14,712,898 bytes, sha256
  `22533acea648ecc1a3e0e0734dc154a72c8ea0c3d2b5febdfe970e802bb705f6`. The dump and the baseline were taken inside one
  consistent snapshot. The archive lists 113 entries, with 16 table-data entries for 16 tables.
- **Restore proof:** restored into a new disposable local scratch database (PostgreSQL 18.4) and compared with the
  baseline: all 16 table counts equal, 12 of 12 preservation fingerprints identical, categories, settings, app settings,
  users, image storage and sequences identical, and the schema identical (265 objects, 0 drift).
- **Known tool limitation (not a data problem):**
  - The runner on `main` printed a FAIL verdict for the schema comparison only. It flagged the same 4 CHECK
    constraints as on 2026-12-04, because PostgreSQL 17 and 18 print them with different cast placement. The data
    comparisons had passed.
  - The corrected offline verifier already exists in a local, unpushed commit. It recognises those constraints by
    meaning. Run against this backup, it **passed** every comparison.
  - The runner's own result file keeps its FAIL verdict unchanged, and the re-verification is a new file next to it.
  - The corrected tool is not yet on `main`; bringing it there is a separate change that needs approval.
- **Compared with the previous backup (2026-12-04):** table counts and all preservation fingerprints are identical. Only
  the users fingerprint differs, as expected after the admin password was rotated following that backup.
- **Production unchanged:** health, maintenance mode, 42 public artworks, the catalogue fingerprint and the live site
  bundle are identical before and after. Only the runner's read-only session touched the database.
- **Clean-up:** the temporary credential file was removed. The disposable scratch databases were dropped. The previous
  four backups were checksum-verified and are unchanged. The development database and the manual retest database were
  not touched.

**R5, rollback preparation: DONE (no rollback was executed, and the rollback branch was not deployed).**
- **Exact commit:** the production release `711d469` is `711d4692e7fc980ae34957619c793bf685377196`. It matches the
  production deployment record and the commit shown on the Railway card, and it is an ancestor of `main`.
- **Branch:** `rollback/arch-inv-10-711d469` was created on GitHub at exactly that commit (a new branch only). It has no
  commit beyond it and no tree difference. `main` and `staging` are unchanged at the candidate, and the older rollback
  branch is unchanged.
- **Railway:** production still has one active deployment, the `711d469` one, created on 2026-12-04. Older removed
  deployments offer **Rollback** in the dashboard. Railway documents a 72-hour retention on the current plan. If that
  is measured from creation, it ends about 2026-12-07 02:00 UTC; the documentation does not say what happens after a
  deployment is replaced, and a rollback cannot be tested without performing one. Plan the release window with that in
  mind, and treat the branch as the reliable route.
- **Vercel:** the `711d469` production deployment is Ready and is the one currently serving the custom domain. Once the
  candidate is promoted at R7, it becomes the immediately previous production deployment, which is what Instant
  Rollback needs. Nothing else may be promoted until the release is closed.

**Recorded rollback procedure.** Decide to roll back only on a stop condition (section 4) or an owner decision. Frontend
first, then backend. No data rollback is needed, because the release changes no data.
1. **Frontend (Vercel):**
   - Open the Production deployment whose commit is `711d469` and use **Instant Rollback**.
   - Check that the confirmation names that deployment.
   - **Verify:** the custom domain serves the previous bundle, without a `data-release` attribute; only the production
     API is called; the catalogue fingerprint equals the R1 baseline.
   - **Stop** if the offered target is any other deployment, or the option is not offered. Do not rebuild or redeploy from
     a branch without a new approval.
2. **Backend, preferred (Railway):**
   - In production deployments, use **Rollback** on the `711d469` deployment.
   - **Verify:** the card shows commit `711d469`; `/api/health` 200; `/api/version` 404 (expected for that commit);
     maintenance mode off; 42 public artworks; the baseline fingerprints; an admin endpoint answers 401 anonymously.
   - **Stop** if Rollback is not offered or the image is gone, and use the fallback.
3. **Backend, fallback (Railway):**
   - In Settings → Source, select branch `rollback/arch-inv-10-711d469`, then deploy.
   - **Before it goes active**, read the commit on the building deployment's card. It must be the full SHA
     `711d4692e7fc980ae34957619c793bf685377196`. If it is anything else, cancel the deployment and stop.
   - Verify as in step 2. Switching the source back to `main` afterwards is a separate approved change. Automatic
     deployment stays off.
4. **Always:**
   - Confirm health and the public state against the baseline.
   - Do not revert `main`.
   - Record the outcome in the journal.
   - Use maintenance mode only as an emergency control, by owner decision.
   - Restore the database from the backup above **only** for genuine corruption, with separate owner approval, after
     exporting any inquiries received since the backup (section 5).

**Unchanged after R4 and R5:** `main` and `staging` (both the candidate), the production backend and frontend
deployments, the Railway and Vercel settings, credentials (none changed or revoked), and the databases (read only).

**Next:** R6–R9 (the release itself) need separate approval.

## 14. Staging credential and final preflight (2026-12-06)

Approved: replace the staging credential, then run the final production preflight. Stop before any production change.

**Staging credential: DONE.**
- The owner entered a separate staging credential directly into the staging variable, in the Railway staging environment
  on the backend service, and deployed it. The credential was never entered in chat, files or Git.
- **Deploy checked:** staging reports the full candidate commit with a new start time; health and readiness 200; maintenance
  off. The catalogue (39 artworks), hidden-inclusive catalogue, categories, About, Contact and settings fingerprints are
  identical to before.
- **Verification:** "Staging verification (read-only)" run #3 for the candidate passed **17/17**.
- **Contact test:** one owner-sent Contact-form message on staging was delivered, and the new staging credential shows as
  used. The message wrote nothing to the database.
- Production was not modified.

**Final production preflight: PASS (read-only).**
| Check | Result |
|---|---|
| All five CI checks on the candidate | Repository guards, Backend tests, Frontend tests and production build, Database tests, Browser acceptance tests: all succeeded on `3796267d8326b0a3ea84c00f5d04504ecdbdc001` |
| `main` frozen | `main` = the candidate; 0 commits ahead; `staging` = the candidate |
| R4 backup | checksum valid; corrected restore verification PASS (16 tables, 12 fingerprint areas, schema identical 265, drift 0) |
| Rollback branch | `rollback/arch-inv-10-711d469` is on GitHub (remote), at exactly `711d4692e7fc980ae34957619c793bf685377196` |
| Railway production | environment production; one active deployment (`711d469`) and the previous deployments listed; branch `main`, automatic deployment disabled, root `/server`, healthcheck `/api/health` (timeout 10), start `node server.js`; **no staged changes** |
| Vercel production | `711d469` is the current deployment on the custom domain (Ready); auto-assign of production domains disabled; the candidate build is staged, not promoted |
| Public production state | health 200, maintenance off, 42 artworks, catalogue, About, Contact and settings fingerprints equal the baseline; live bundle unchanged |

**Rollback and the credential (applies after R9).** A Railway rollback restores the old image **and that deployment's stored
variables**. Until R9 that includes the old credential, which is still valid, so a rollback works. **After the old
credential is revoked, a rollback to the `711d469` deployment would restore the revoked credential** and break e-mail
sending. After R9, a rollback must therefore be followed by setting the current production credential again (a separate,
approved step), and nobody may assume an old deployment's stored variables are still valid. Revoke the old credential only
after the owner has accepted the release and a rollback is no longer expected.

**Next:** R6 needs the owner's explicit approval.

## 15. R6 result: Railway production deployment (2026-12-06)

Approved for R6 only. The owner entered the replacement production credential and deployed in their own authenticated
browser; Claude checked only public endpoints, GitHub and non-secret Railway pages. No credential was displayed, copied or
recorded.

**Before:** `main` = the candidate and the R4 backup checksum valid; `rollback/arch-inv-10-711d469` on GitHub at exactly
`711d469`; Railway production in the production environment on service `chitrakala_arts` with no staged changes;
baseline captured at 05:27Z (health 200, maintenance off, 42 artworks, catalogue and content fingerprints, admin 401,
`/api/version` 404). The owner reviewed Railway's staged-change summary: one change, `chitrakala_arts`, the credential
variable only, and confirmed before deploying.

**Result: PASS.**
| Check | Result |
|---|---|
| Deployed commit | `/api/version` reports `3796267d8326b0a3ea84c00f5d04504ecdbdc001`, new start time 05:35:12Z |
| Railway | one new Active deployment, titled "Merge pull request #39 …" (the candidate); the previous `711d469` deployment is now Removed (rollback target); no staged changes |
| Health | `/api/health` 200; `/api/health/ready` 200 with database ok |
| Continuity | The watcher saw one poll at 05:35:22Z with no answer from `/api/health` (readiness answered 200) at the moment of the switch, and 200 on the next poll at 05:35:28Z |
| Public state | maintenance off; 42 artworks; catalogue, hidden-inclusive catalogue, categories, About, Contact and settings fingerprints equal the baseline; admin endpoint 401; security headers present |
| Settings | branch `main`, automatic deployment disabled, root `/server`, healthcheck `/api/health` (10 s), start `node server.js`: unchanged |
| Not touched | Vercel (live bundle unchanged, the candidate build still staged), the databases (no migration in the release; none contacted), staging, the old credential (still valid until R9) |

**Owner card check:** the owner confirmed the deployment as Active; the commit on the card was not reported separately, so the
identity rests on the running server's own report and on the deployment title. The gate (a different commit would have
been cancelled) was not triggered.

**Next:** R7, the Vercel promotion of the staged build of the candidate, needs separate approval. Rollback is as in
sections 5 and 13; until R9 the old credential is still valid, so a rollback to `711d469` works.

## 16. R7 result: Vercel production promotion (2026-12-06)

Approved for R7 only. The owner promoted the staged production deployment in their own authenticated Vercel session;
Claude verified before and after, and made no change.

**Before (all held):**
- **Backend:** Railway production healthy and `/api/version` = the full candidate SHA.
- **Staged deployment:** it was Ready, in the Production environment and marked Staged, with no custom domain. Its source
  was branch `main` at exactly `3796267d8326b0a3ea84c00f5d04504ecdbdc001`. Its `data-release` marker equalled that SHA, and
  its bundle (`main.1a9a92f8.js`) referenced only the production backend (22 references, none to staging).
- **Rollback target:** the `711d469` production deployment was Ready and Current on the custom domain.
- **Look-alike:** a Preview deployment of the same commit exists for branch `staging` (staging backend). The owner was
  told which row to use and promoted the Production one, built from `main`.

**Result: PASS.**
| Check | Result |
|---|---|
| Live domain | `www` serves bundle `main.1a9a92f8.js`; the page's `data-release` = `3796267d8326b0a3ea84c00f5d04504ecdbdc001` |
| Backend match | `/api/version` = the same SHA (start time unchanged since R6); health 200, readiness 200 |
| Pages | Home, a category page (20 artworks, all images loaded), an artwork page (images loaded) and Contact (form shown, not submitted) load normally; the browser console has no errors from the site |
| API target | the site loads only from its own host and the production backend |
| Catalogue | 42 public artworks; catalogue, hidden-inclusive catalogue, categories, About, Contact and settings fingerprints equal the baseline; maintenance off; admin endpoint 401 |
| Vercel | the promoted deployment is Current on the custom domain; the `711d469` deployment is Ready, no longer Current, and is the immediately previous production deployment (the Instant Rollback target); auto-assign of production domains is still disabled |
| Railway and staging | production unchanged since R6; staging healthy (17/17 earlier, still 200/200); no new deployment or setting change |
| Git and data | `main`, `staging` and the rollback branch unchanged; no migration; no database contacted |

**Not done (needs separate approval):** R8 (post-release acceptance with the owner's Contact-form test) and R9 (acceptance,
old-credential revocation, audit record, lifting the `main` freeze). The old credential is still active, so a rollback
to `711d469` works (sections 5, 13 and 14).

## 17. R8 result: post-release acceptance (2026-12-06)

Approved for R8 only: read-only production checks plus one owner-sent Contact-form message. Nothing was revoked, changed,
deployed, migrated or pushed.

**Result: PASS. No release blocker.**
| Check | Result |
|---|---|
| Release identity | backend `/api/version` and the site's release marker both = `3796267d8326b0a3ea84c00f5d04504ecdbdc001`; `main` and `staging` unchanged |
| Health | `/api/health` 200; `/api/health/ready` 200, database ok; maintenance mode off |
| Catalogue and content | 42 public artworks; catalogue, hidden-inclusive catalogue, categories, About, Contact and settings fingerprints equal the R1 baseline |
| Admin protection | admin endpoint 401 anonymously, 403 with an invalid token; security headers present |
| Isolation | the live bundle references only the production backend; staging runs the same commit on its own backend and database, healthy, 39 artworks |
| Contact test | one owner-sent message on the live site was delivered; the production credential shows as used; the old credential was still active, as planned |
| Data | no migration in the release; the Contact message writes nothing to the database; no inventory or order change visible (public state unchanged) |

**Non-blocking observation (not fixed in this release):** one home-page category ("Mixed Art") has an empty image
reference in the data. The categories fingerprint is unchanged from the baseline, so it predates the release. Track it as a
separate content item.

**Next:** R9 needs separate approval: the owner accepts the release, identifies the historical credential unambiguously
in the provider's key list (creation date and name, never from a record), and revokes only that one; then the audit
record is completed and the `main` freeze is lifted with approval. Until then a rollback to `711d469` works
(sections 5, 13 and 14).

## 18. R9 result: acceptance and credential revocation (2026-12-06)

The owner accepted the production release and approved R9. The owner revoked the credential in their own authenticated
session; Claude verified before and after and made no hosting, database or Git change. No credential value was read,
displayed, copied or recorded, and no test message was sent.

**Before:** production and staging both ran `3796267d8326b0a3ea84c00f5d04504ecdbdc001` and were healthy; both replacement
credentials showed use; the historical credential was identified by the owner in the provider's key list (by name, age
and oldest-of-three, never by comparing values) and confirmed to have no other dependency (one domain, one sender, no other project).

**Result: PASS.**
| Check | Result |
|---|---|
| Revocation | only the historical credential was deleted by the owner; two keys remain (production and staging), each sending-only and domain-restricted |
| Release identity | production and staging `/api/version` = the full candidate SHA; `main` and `staging` = the candidate; rollback branch for `711d469` unchanged |
| Health | both environments: `/api/health` 200, `/api/health/ready` 200; maintenance off |
| Public state | catalogue, content and settings fingerprints equal the baseline; admin endpoint 401; live bundle unchanged |
| Not done | no test message, no deployment, no database or hosting change, nothing pushed |

**Rollback limitation after revocation:** a Railway rollback restores the older image together with that deployment's
stored variables. An older deployment may therefore restore the revoked credential; the replacement credential would then
have to be applied again as a separate, approved step. The Vercel rollback is unaffected. The older Railway deployment is
already removed and its image retention is limited (tracked privately).

**Phase 4 status:** release accepted; the original CI/CD implementation (P0–P4) is complete. Still pending, with owner
approval: pushing the documentation commits, the pull request and merge, and lifting the `main` freeze.
