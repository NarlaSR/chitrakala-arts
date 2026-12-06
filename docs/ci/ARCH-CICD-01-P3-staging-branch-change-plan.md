# ARCH-CICD-01 Phase 3: change-control plan for the staging branch

Status: **closed on 2026-12-05. S1–S6 and S8 are done; S7 was skipped by owner decision.** Phase 3 is merged (`9f6f422`).
Section 8 holds the read-only readiness review, section 9 the refinements requested for the S3–S8 decision, section 10
the S1 and S2 results, section 11 the S3 results, section 12 the S4 results, section 13 the S5 and S6 results and section 14 the close-out.
Railway staging deploys the `staging` branch since S5. "Wait for CI" stays off on purpose (section 14). Environment-specific identifiers and the backup procedure details are kept outside the
repository.

## 1. Why

Staging today deploys automatically from a feature branch. Phase 3 adds a controlled way to put **exactly one tested
commit from `main`** on staging (`.github/workflows/promote-staging.yml`). For that to mean anything, staging must deploy
from a branch that only that workflow moves. This plan makes the switch safely and keeps a way back.

## 2. Current and proposed mapping

| | Current (read-only check, 2026-12-05) | Proposed |
|---|---|---|
| Railway **production** service | tracks `main`; automatic deployment **disabled** | **unchanged** |
| Railway **staging** service | tracks `feature/ARCH-INV-10-inventory-ops-hardening`; automatic deployment on | tracks `staging`; automatic deployment on; then "Wait for CI" on |
| `staging` branch | does not exist | created by the promotion workflow at a commit that passed CI on `main`; moved only forward, only by that workflow, only after a reviewer approves |
| Staging database | the staging service's own PostgreSQL; schema already at the current production level (all repository migrations applied) | **unchanged**: no migration, no data change |
| Vercel production | pinned to the live release; automatic promotion **disabled** | **unchanged** |
| Vercel previews | protected previews per branch | a `staging` preview appears per promotion (still protected); production branch stays `main` |

Compatibility: the application code on the tracked feature branch is identical to `main` except for one frontend test
file. Promoting the Phase 3 merge commit therefore changes staging's runtime behaviour only by adding the two read-only
endpoints `/api/version` and `/api/health/ready`.

## 3. Preconditions (all must hold before step S4)

1. The Phase 3 pull request is merged and its `main` CI run is green: all five jobs, including the browser acceptance tests.
2. The owner has approved this plan, and each hosted step is approved when it is executed.
3. Read-only snapshots are recorded (privately) for:
   - Railway staging: branch, automatic deployment, root directory, build and start commands, and environment variable **names** (never values);
   - Railway production: branch `main`, automatic deployment disabled;
   - Vercel: production deployment and automatic promotion disabled;
   - staging `/api/health` and the public artwork count.
4. A staging database backup has been taken and verified by restoring it into a disposable `chitrakala_scratch_*` database and comparing row counts. This follows the project rules: credentials go in environment variables, and a connection string is never passed as an argument.
5. Nobody else is changing staging during the window. Synthetic staging records (prefix-marked) stay where they are; nothing is deleted.

## 4. Sequence

Each step has a check, and it stops on any difference.

| Step | Who / where | Action | Check before continuing |
|---|---|---|---|
| S1 | Claude, read-only | Snapshots (precondition 3) | Values match section 2. **Done 2026-12-05**: match |
| S2 | Owner-approved; Claude or owner | Staging database backup and restore test (precondition 4) | Restored row counts equal the source counts. **Done 2026-12-05**: PASS with `server/scripts/staging/run_staging_backup.js` (section 10) |
| S3a | Owner, GitHub settings | Create environment **`staging`**: required reviewer = owner; deployment branches = `main` only; **no secrets** | `promotion-check.cjs` reports a reviewer (it refuses to promote without one). **Done 2026-12-05** (section 11) |
| S3b | Owner, GitHub settings | Create ruleset **"Protect staging"** (target `staging`): block deletion; block force pushes; require the four `main` checks plus the browser check; no bypass | A direct push of a new, untested commit to `staging` is refused (it has no green checks). A promoted `main` commit already has them. **Done 2026-12-05**: Active, five checks (section 11) |
| S4 | Owner starts "Promote to staging" on `main` | Inputs: the Phase 3 merge commit, a reason, `create_staging_branch` = true. The reviewer approves the `promote` job. | The job summary says `create`; a GitHub deployment record names the commit, the person who started it and the reason. Railway is still on the feature branch, so the verification job **is expected to time out here**. **Done 2026-12-05**: `staging` created at `9f6f422`; verification failed only on the two expected checks (section 12) |
| S5 | Owner, Railway staging service settings | Change the source branch from the feature branch to `staging`. Leave "Wait for CI" off. **Touch nothing on the production service.** | Railway builds and deploys the `staging` commit. **Done 2026-12-05**: staging runs `9f6f422` (section 13) |
| S6 | Owner starts "Staging verification (read-only)" with the same commit | Read-only smoke | PASS: `/api/version` reports the commit, readiness is 200, the catalogue and images answer, admin refuses an anonymous request. Recheck the production service (still `main`, automatic deployment off) and Vercel production (unchanged). **Done 2026-12-05**: PASS 17/17; production unchanged (section 13) |
| S7 | Owner, Railway staging service settings (separate approval) | Turn on "Wait for CI" | The next promotion deploys only after GitHub reports the commit's checks as green. **Skipped 2026-12-05 by owner decision**: "Wait for CI" stays off on purpose (section 14) |
| S8 | Claude, documentation | Record the outcome in the journal and tracker. Keep the feature branch (it is the rollback) until the change is closed. | **Done 2026-12-05** (section 14) |

## 5. Rollback and recovery

Never by deleting records, rewriting history or force-pushing.

- **Bad release on staging, mapping fine:** in Railway, redeploy the previous staging deployment. The `staging` branch is not moved backwards: `promotion-check.cjs` refuses that. The next forward promotion supersedes the bad one.
- **Mapping problem (step S5 fails, or staging misbehaves after the switch):** point the Railway staging service back at `feature/ARCH-INV-10-inventory-ops-hardening`, which is unchanged and still at the commit staging ran before. Then rerun the step S6 smoke for that commit.
- **"Wait for CI" blocks a deployment unexpectedly:** turn it off again (step S7 reversed). The branch mapping stays.
- **Data problem:** none is expected, because no step writes to the database. If one were suspected, stop and compare against the step S2 backup. Restoring requires a separate approval.
- **The promotion workflow itself misbehaves:** disable the workflow in GitHub. Staging keeps running its last deployment.

## 6. Production isolation (checked at S1 and S6)

- The Railway production service still tracks `main` with automatic deployment **disabled**. No step opens its settings.
- Vercel production and its disabled automatic promotion are unchanged. `staging` is not the Vercel production branch.
- The workflows hold no Railway, Vercel or database credential. The only write is moving the `staging` branch and recording a GitHub deployment.
- `staging-smoke.cjs` refuses every production host before sending any request, and contacts only the staging API host (`.github/ci/staging/promotion-policy.json`).
- The browser acceptance tests in CI run against a disposable environment on the runner. The browser may reach loopback addresses only.

## 7. Still to decide (separately)

- Hosted **browser** tests against the protected Vercel preview would need a Vercel "Protection Bypass for Automation" secret. That is an owner decision, so they are not part of this plan.
- **Synthetic write tests** against hosted staging need explicit approval, a staging-only test administrator credential stored as an environment secret, and the cleanup rules (hide or cancel, never delete). They are not part of this plan.
- ~~Whether to add the browser check to the `main` ruleset~~: decided 2026-12-05; it is the fifth required check.

## 8. Readiness review (read-only, 2026-12-05, after the merge)

Nothing was changed while preparing this review. Each finding says what to do at the step it affects.

| Area | Finding | Recommendation |
|---|---|---|
| `staging` environment: reviewer (S3a) | GitHub lets the person who started a run approve it, unless "Prevent self-review" is ticked. The owner is the only person with write access. | Required reviewer: the owner. **Leave "Prevent self-review" off**, or no promotion could ever be approved. The approval is then a deliberate second confirmation, not a second person's review. |
| `staging` environment: administrator bypass (S3a) | Environments allow administrators to skip the protection rules by default. The owner is an administrator. | **Untick "Allow administrators to bypass configured protection rules"**, so every promotion waits for an explicit approval. |
| `staging` environment: branches (S3a) | The promotion runs only from `main` (workflow condition and `promotion-check.cjs`). | Deployment branches: selected, `main` only. No secrets and no variables. `promotion-check.cjs` checks that a required reviewer exists. It does not check the branch rule or the bypass setting, so verify them by reading the settings page at S3a. |
| `Protect staging` ruleset (S3b) | The promote job moves `staging` with the workflow's own token, as a normal fast-forward update (never forced). "Require status checks" looks at the checks of the commit being pushed. A promoted `main` commit already has them. | Rules: block deletion, block force pushes, require the 5 checks (same names and source app as `main`). **"Require branches to be up to date" off**, because it applies to pull requests and nothing merges into `staging`. Do **not** add "Restrict creations" or "Restrict updates": both would block the promotion unless the workflow were given a bypass, and the bypass list stays empty. |
| Branch creation under the ruleset (S3b/S4) | Whether GitHub accepts the **creation** of `staging` by the workflow while the ruleset already exists has not been tried. The status-check rule has an option, "Do not require status checks on creation" (ticked in `Protect main`). | Keep the order S3b, then S4, and leave that option **unticked** in `Protect staging`: the first promotion's commit already has its checks, and an untested commit should not be able to create the branch. If S4 is refused, GitHub changes nothing. The job fails with the HTTP status, and the fallback is to tick that option for S4 and untick it straight afterwards (each a separate, approved action). Never add a bypass for this. |
| Direct pushes to `staging` | A writer could push a non-`main` commit that has green checks (for example from a pull-request branch). | Accepted: the owner is the only writer. A diverged `staging` is detected: the next promotion is refused ("only forward"). |
| Commit check when `/api/version` returns `null` or an old commit | `staging-smoke.cjs` waits up to 15 minutes for `/api/version` to report the exact commit, then **fails** ("no commit" or the commit it saw). The job's own limit is 25 minutes. `null` means Railway did not provide the deployment's commit (a deployment not built from GitHub) or the deployed code predates Phase 3. | Fail-closed as intended. At S4 the verification job is expected to fail this way, because staging still runs the feature branch: record it, do not rerun. At S6 a `null` commit is a stop: check the Railway deployment's source before going on. |
| Staging database backup (S2) | The proven backup runner (`server/scripts/gate3b/run_production_backup.js`: consistent snapshot, `pg_restore --list`, checksum, restore into a disposable `chitrakala_scratch_*` database, comparison of counts and fingerprints) is **production-only by design**: it stops on a staging host or on staging test data. PostgreSQL 18 client tools are installed. | Before S2: a staging variant of the runner, with the same safeguards and a staging identity check instead of the production one (small, reviewed change). The staging connection details go into a Git-ignored file supplied by the owner, never into chat or a command line. Railway's own backup of the staging database is an additional option, not a replacement for the restore test. |
| Rollback | The feature branch is unchanged at the commit staging runs now. Railway keeps earlier deployments for redeploy. | As in section 5. After a rollback to the feature branch or an older deployment, `/api/version` answers 404 (pre-Phase 3 code). That is expected and is not a failure of the rollback. |
| Railway branch switch (S5) | Production and staging are environments of the **same** Railway service; the environment selector at the top of the page decides which one the settings page changes. Staging auto-deploys from its branch; production auto-deploy is disabled. | Before clicking: the selector reads **staging** and the page shows the staging domain. Connect `staging` only after S4 has created it. The switch deploys the branch's current commit. |
| "Wait for CI" (S7) | Branch moves made by a workflow's token do not start new workflow runs, so no CI run follows a promotion on `staging`. The promoted commit's checks are already complete from `main`. How Railway handles a push with no new run is unconfirmed: it may deploy at once, or wait. | Turn it on as a separate step and watch the next promotion. If the deployment waits indefinitely, turn it off again (rollback in section 5). It adds defence in depth, because promotion already requires green CI. |
| Protected Vercel previews | Each move of `staging` creates a Vercel preview, protected by Vercel sign-in. Earlier checks recorded that previews use the staging API, not production. | Owner access: signed in to Vercel, or a time-limited share link from the deployment page. Automated access needs the "Protection Bypass for Automation" secret (separate decision; section 7). Recheck at S1 that the preview API address is still the staging backend. |

Recommended order (unchanged in substance):
1. S1 snapshots.
2. Staging backup runner, then S2 backup and restore test.
3. S3a environment.
4. S3b ruleset.
5. S4 first promotion.
6. S5 branch switch.
7. S6 verification.
8. S7 "Wait for CI".
9. S8 records.

## 9. Refinements for the S3–S8 approval (2026-12-05)

Written after S1 and S2 were approved. Nothing here has been implemented; each hosted step still needs its own approval.

### 9.1 Single-maintainer approval (S3a, S4)

- **Settings:**
  - The `staging` environment has one required reviewer, the owner.
  - "Prevent self-review" is **off**.
  - "Allow administrators to bypass configured protection rules" is **off**.
  - Deployment branches: `main` only.
- **Flow:**
  1. The owner starts "Promote to staging" on `main` with the commit and a reason.
  2. The read-only `check` job decides.
  3. The `promote` job then waits in "Waiting for review".
  4. The owner opens the run, checks the commit and the check job's summary, and approves with a comment.
  5. GitHub records who started the run, who approved it, when, and the comment.
- **What the approval gives:**
  - a deliberate second confirmation;
  - an audit trail;
  - a pause in which the check result can be read before anything moves.
- **What it does not give:** a second person's review.
- **If a second maintainer joins:** turn "Prevent self-review" on, so the person who starts a promotion cannot also approve it.

### 9.2 How `Protect staging` lets the promotion through (S3b, S4)

- **What the promote job does:** it moves `staging` with the workflow's own token (`contents: write` on that job only), through the Git references API, with `force: false`.
- **Rules:** deletion blocked; force pushes blocked; the five `main` checks required (source: GitHub Actions); "up to date" off; "Do not require status checks on creation" **off**; bypass list empty.
- **Why each rule lets the promotion through:**
  - **Force-push rule:** satisfied, because the move is a fast-forward. `promotion-check.cjs` also refuses anything else.
  - **Required-checks rule:** satisfied, because checks belong to a commit, and the promoted commit already passed all five on `main`.
  - **No "Restrict creations" or "Restrict updates":** either would also block the workflow, because the bypass list stays empty.
- **What blocks a stray push:** a direct push of an untested commit has no green checks. One that has green checks but did not come from `main` makes `staging` diverge, and the next promotion is refused ("only forward").
- **First promotion (S4):** it is also the test of the ruleset. If GitHub refuses to create the branch, nothing changes. The fallback is in section 8.

### 9.3 The expected version-check failure at S4

- **Why it fails:** at S4 Railway staging still runs the feature branch (`cfaef81`). That code has neither `/api/version` nor `/api/health/ready`.
- **Expected result:** the verification job that follows the promotion fails, after waiting 15 minutes, with exactly these two failed checks:
  - "the deployed backend reports the promoted commit": *no answer*;
  - "readiness": HTTP 404.

  The run summary is recorded in the journal **before** S5.
- **What counts as genuine:**
  - any other failed check (liveness, catalogue, artwork, image, public content, admin refusal, headers);
  - a different failure text, for example a commit that is reported but wrong;
  - any failure in the `check` or `promote` job.

  Any of these is a stop. The verification is not rerun to make S4 look green.
- **S6 must pass with no failed check:** `/api/version` must report the exact promoted commit, and readiness must answer 200.
- **Optional later improvement:** a `verify` input on the promotion workflow, so the first promotion can skip the verification explicitly. That is a separate, reviewed change, not part of this plan.

### 9.4 Branch-switch rollback (S5), exact procedure

1. **Open the right page.** Railway → project → environment selector **staging** (the page must show the staging domain) → the backend service → Settings → Source.
2. **Switch back.** Under "Branch connected to staging", change the branch from `staging` back to `feature/ARCH-INV-10-inventory-ops-hardening`. That branch is unchanged at `cfaef81`; it must not be pushed to or deleted until this change is closed.
3. **Let it deploy.** Railway deploys `cfaef81`. If it does not, redeploy the latest `cfaef81` deployment from the Deployments tab.
4. **Check staging.** Compare with the S1 baseline:
   - `/api/health` returns 200;
   - `/api/version` returns 404 (expected for `cfaef81`);
   - maintenance mode off;
   - the public artwork count and catalogue checksum equal the S1 values, unless staging data changed in between.
5. **Check production.** The production service still tracks `main` with automatic deployment off, and still runs `711d469`. Vercel production is unchanged.
6. **Leave the branch alone.** The `staging` branch is not deleted or moved back; it is simply no longer deployed. Record the rollback in the journal.

Faster alternative, when only the release is bad and the mapping is fine: redeploy the previous staging deployment (section 5).

### 9.5 Is Railway "Wait for CI" safe and necessary? (S7)

- **No new CI run.** A promotion moves `staging` with the workflow's token, and GitHub starts no workflow for pushes made by that token. No CI run therefore follows a promotion on `staging`; the commit's checks are already complete from `main`.
- **Unknown Railway behaviour.** Railway documents "Wait for CI" as waiting for the workflows of the pushed commit. With none started by the push, it may deploy at once (the commit's checks are complete) or wait indefinitely. That has not been observed.
- **Safe:** yes. The worst case is a deployment that waits. The rollback is to turn the setting off, which changes nothing else.
- **Necessary:** no.
  - Only the promotion workflow moves `staging`, and it requires green `main` CI, including the browser check, for the exact commit.
  - `Protect staging` requires the same checks for any other push.
- **Recommendation:** treat S7 as **optional**. Either skip it, or enable it once as an observed experiment on a later promotion, with the off-switch as rollback.

### 9.6 Browser tests on hosted staging without production APIs or real customer data (P3.6)

- **What exists today.** The current harness has a `staging` profile: a local backend on the staging database (Gate 3B tooling). In that profile the browser's network filter allows every address. It is refused in CI.
- **Requirements for a hosted run:**
  1. Run against the protected Vercel `staging` preview, whose API address is built in as the staging backend. Reaching it needs Vercel's "Protection Bypass for Automation" secret, kept in the `staging` GitHub environment.
  2. A new network allow-list for that profile: the preview host, the staging API host and Vercel's asset hosts only. Every host in `promotion-policy.json` `productionHosts` is refused explicitly, and the run fails if any request to them is attempted (as the `:5000` proxy check does in CI).
  3. Read-only suites first. Write journeys only with a staging-only test administrator account, on records with a test prefix. Clean-up hides or cancels records and never deletes them.
  4. Data: S2 records what the staging database holds. Any record that is not clearly synthetic is treated as real customer data: never displayed in evidence, never changed.
- Each of these is a separate decision (section 7).

### 9.7 Vercel Preview access to the backend

The risk assessment is kept in the private notes, as agreed for security findings. A remedy would be a reviewed code change, decided separately.

## 10. S1 and S2 results (2026-12-05)

**S1, read-only baseline.** All values match section 2.
- **Railway production:** backend on `711d469`, tracking `main`, automatic deployment off, "Wait for CI" off.
- **Railway staging:** backend on `cfaef81` (the feature branch), automatic deployment on, "Wait for CI" off.
- **Databases:** staging and production run **different PostgreSQL major versions**, behind different proxy endpoints. A production database web address contains the word "staging", so no step identifies a database by name. The identifiers are in the private notes.
- **Vercel:** production deployment `711d469`; automatic assignment of production domains off. The `9f6f422` build is staged and not promoted.
- **GitHub:** no `staging` branch; no `staging` environment.
- **Health:** staging and production `/api/health` 200; maintenance mode off on both; public artworks: production 42, staging 39.
- **Backups:** Railway holds no backup of the staging database, and creating Railway backups needs a paid plan. The S2 runner is therefore the staging backup capability.

**S2, backup and restore verification.** PASS.

| Check | Result |
|---|---|
| Target identity | Git-ignored configuration with one `DATABASE_URL` for the stated staging endpoint; production endpoint and major version refused; owner attestation; read-only session, write probe refused; 1 `STAG-*` shipment and 40 `GATE3B-TEST` records; all 39 artworks served by the staging API present |
| Schema and migrations | Identical to the repository's `current` schema (all migrations applied); 14 objects newer than `pre_inv10` |
| Records in the snapshot | 16 tables: artworks 85, artwork sizes 80, physical inventory 45, inventory movements 185, shipments 23, shipment items 29, order requests 12, order request items 12, categories 7, users 1, plus 6 settings and content tables |
| Backup | One consistent snapshot, custom format, 12,036,657 bytes; 113 archive entries including all 16 table-data entries; SHA-256 written, re-read and re-verified independently; readable by the owner's account only |
| Restore | New throwaway PostgreSQL cluster on loopback, database `chitrakala_scratch_stagingrestore` |
| Comparison | 16/16 tables with equal row counts and identical full-row fingerprints; 7 sequence positions equal; schema identical (169 columns, 44 constraints, 36 indexes, 7 sequences); 13 check, 12 foreign-key, 16 primary-key and 3 unique constraints, all validated |
| Staging unchanged | Re-read after the restore: all 16 tables identical to the snapshot. The public catalogues and health of staging and production are identical before and after; no deployment |
| Clean-up | Configuration file overwritten and deleted; throwaway cluster and its password removed. The backup, its checksum, the results, the schema snapshot and the log are kept in the private artifact area |

## 11. S3 results (2026-12-05)

Approved separately for S3a and S3b only. Configured by Claude in the owner's signed-in GitHub session; no passkey
prompt appeared. Verified afterwards through the public GitHub API and the settings pages.

**S3a, environment `staging`.**

| Setting | Value |
|---|---|
| Required reviewers | the repository owner (one reviewer) |
| Prevent self-review | off (section 9.1: otherwise nobody could approve) |
| Allow administrators to bypass | off |
| Wait timer, custom protection rules | off |
| Deployment branches and tags | selected branches: `main` only (one branch rule) |
| Secrets, variables | none |

**Before saving**, the promotion workflow was checked on `main`: the `check`, `promote` and `smoke` jobs all run only
when `github.ref == 'refs/heads/main'`, and only `promote` uses the environment. A run started from `main` therefore
satisfies the `main`-only branch policy.

**S3b, ruleset "Protect staging".**

| Setting | Value |
|---|---|
| Target | branch `staging` only (`refs/heads/staging`); applies to 0 branches today |
| Enforcement | Active |
| Bypass list | empty |
| Rules | deletion blocked; force pushes blocked; status checks required |
| Required checks (source GitHub Actions) | Repository guards (self-test, test classification, tracked files, secrets, server syntax); Backend tests (database-free suites only); Frontend tests and production build; Database tests (disposable PostgreSQL 17, schema built from repository migrations); Browser acceptance tests (synthetic data, loopback only) |
| Up to date | off |
| "Do not require status checks on creation" | off |
| Restrict creations, restrict updates, pull request, linear history, signed commits, deployments, code scanning, code quality, coverage, Copilot review | off |

**Bootstrap check (before activation).** The question was whether the workflow can create `staging` at a green `main`
commit, and later move it forward, with the checks enforced on creation and no bypass.
- **GitHub's documented rule:** after all required checks pass, commits may be pushed directly to the protected branch.
  The rule's own text in the settings page reads: "commits must first be pushed to another ref where the checks pass".
  A promoted commit has already done exactly that on `main`.
- **The checks are on the commit, not the branch:** the current `main` head carries all five checks, each completed and
  `success`, from GitHub Actions. That is the same source the ruleset requires.
- **No new run follows a promotion:** the ref update uses the workflow's token, and GitHub does not start workflows for
  events caused by that token. The checks GitHub evaluates are therefore exactly the ones from `main`.
- **The workflow is stricter than the ruleset:** it refuses a commit that has any failed run of a required check.
- **Not exercised directly:** the only proof is to create the branch, which was not authorised. The first promotion (S4)
  is that proof.

**Enforcement evidence.**
- **Rulesets API:** two Active rulesets. `Protect staging` has the rules and five checks listed above.
- **Branch rules API:** `staging` resolves to the rules deletion, non-fast-forward and required status checks.
- **Protect main unchanged:** last modified at 15:50:34Z, before S3. It still has five checks, up to date, pull request,
  deletion and force-push rules, and its existing "do not require checks on creation".
- **Unchanged elsewhere:**
  - no `staging` branch; "Promote to staging" and "Staging verification" have 0 runs; no `staging` deployment record;
  - Railway and Vercel not opened or changed;
  - public health, maintenance mode, catalogues (42 and 39 artworks, same fingerprints) and the site bundle identical to S1/S2;
  - no database was contacted.

**First-promotion compatibility risks (for S4).**
1. **Branch creation refused by the required-checks rule.** Unlikely, given the evidence above. If it happens, the
   workflow fails at `POST /git/refs`, no branch is created and nothing else changes. Recommended alternative, which
   needs separate approval: turn on "Do not require status checks on creation" in `Protect staging`, as `Protect main`
   already has. Updates stay check-protected, and creation stays limited to the workflow's own checks.
2. **The explicit deployment record may be refused.** The promote step records a GitHub deployment with the commit SHA as
   its ref, and the `main`-only branch policy may reject a SHA ref. This is non-fatal by design: the step logs a note,
   and the run summary remains the audit record, together with the record GitHub creates for the `promote` job itself.
   That second record names the workflow commit on `main`, not necessarily the promoted commit.
3. **Approval wait.** The run pauses at `promote` until the owner approves it. With administrator bypass off, approval
   cannot be skipped. An unapproved run expires after 30 days without changing anything.
4. **The verification job is expected to time out at S4**, because Railway is still on the feature branch (section 9.3).
5. **A failed re-run of a required check on the promoted commit** later makes the workflow refuse that commit again
   (fail-closed). This is not a ruleset issue.

## 12. S4 results (2026-12-05)

Approved separately for S4 only. Claude started the run in the owner's GitHub session; the owner approved the
`promote` job in their own account.

**Preflight.** Every condition held, so the run was started:
- `main` is `9f6f422a34827b084494d748700e62ee9d791451`, resolved from GitHub. Its push run of CI on `main` passed, and all
  five required checks succeeded on it, from GitHub Actions.
- **Environment `staging`:** the owner is the required reviewer, self-review is allowed and the administrator bypass is
  off.
- **`Protect staging`:** Active, five checks, empty bypass list.
- **Branch:** no `staging` branch.
- **Railway staging:** still on the feature branch at `cfaef81`, "Wait for CI" off.
- **Railway production:** still on `main` at `711d469`, automatic deployment off.
- **Vercel:** automatic assignment of production domains off.
- **Credentials:** the promotion and verification workflows use only the workflow's own token, and no database,
  Railway or Vercel credential.

**Run.** "Promote to staging" #1, started from `main` with these inputs:
- `commit` = the full SHA above;
- `create_staging_branch` = true;
- reason "ARCH-CICD-01 S4 — initial controlled staging branch bootstrap."

| Job | Result |
|---|---|
| Check (read-only) | PROMOTABLE; current staging: branch does not exist; action `create` |
| Approval | The run waited for the `staging` environment. The owner approved it ("approved", `staging`). |
| Promote | Success: "staging is now `9f6f422…` (create); previous (none); started by NarlaSR; reason recorded" |
| Verify (read-only smoke) | **FAIL, as expected: 15/17 checks passed.** The two failures are listed below. |

**Result.**
- **Branch:** `staging` exists at `9f6f422a34827b084494d748700e62ee9d791451`, exactly the approved commit. GitHub reports it as
  protected, with the rules of `Protect staging`: deletion, non-fast-forward and the five required checks.
- **Bootstrap answered:** GitHub accepted the creation with checks enforced on creation and no bypass. The fallback in
  section 11 is not needed.
- **Audit record:** a GitHub deployment to `staging` with ref = the promoted SHA, state `success` ("staging -> 9f6f422
  (create)"). Its payload holds:
  - the promoted commit, with no previous staging commit;
  - mode `create`;
  - initiator NarlaSR;
  - the run;
  - the reason, word for word.
- **Second record:** GitHub also recorded the `promote` job's own deployment (ref `main`, waiting, then success).
  The SHA ref was not refused (risk 2 in section 11 did not occur).
- **No CI run:** no CI run started for `staging`, as expected for a change made with the workflow token.

**Verification (expected bootstrap limitation, not a hosted verification).** Railway staging still runs the
feature-branch code `cfaef81`, which predates both endpoints the release check needs.
- `/api/version`: FAIL, "reported no answer after 900s" (HTTP 404, as before).
- `/api/health/ready`: FAIL, HTTP 404.
- **Passed:**
  - liveness and the maintenance flag (off);
  - the catalogue (39 artworks) and the check that it carries no private field;
  - one artwork, and its image served from staging and not from production;
  - About, Contact and settings, each with no private field;
  - the admin endpoint refuses an anonymous request;
  - security headers are present.

Nothing was weakened or re-run, and the run stays marked as failed. A passing hosted verification needs S5, then S6.

**Unchanged.**
- **`main`:** still `9f6f422`.
- **Railway:** both environments keep the same active deployment, with no new or building deployment, and their
  branch settings are untouched.
- **Vercel:** no deployment of the `staging` branch and no new deployment; production is not promoted and the live
  bundle is unchanged.
- **Public state:** health, maintenance mode, catalogues (42 and 39 artworks, same fingerprints) and the site bundle
  are identical before and after.
- **Databases:** none was contacted.

**Before S5 (separate approval).**
- **Code:** the `staging` commit `9f6f422` descends from `cfaef81`. Its only runtime changes on the backend are
  `server/deploymentInfo.js` and `server/server.js` (the release and readiness endpoints). There is no migration and no
  schema change; staging already has every migration (S2).
- **Backup:** the S2 staging backup (taken earlier on 2026-12-05) is the restore point. Take a fresh one with the S2
  runner if staging data changed since.
- **Rollback:** section 9.4. The feature branch must stay at `cfaef81`, not pushed and not deleted.

## 13. S5 and S6 results (2026-12-05)

Approved together. Claude made the Railway change and started the verification in the owner's signed-in sessions.

**Preflight.** Every condition held:
- `main` and `staging` are both `9f6f422a34827b084494d748700e62ee9d791451`, and all five required checks succeeded on it.
- **The S2 backup is the restore point.** Its checksum is valid and its restore was proven.
- **No material data change since the backup.** The public catalogue, About, Contact and settings fingerprints are
  unchanged, and the staging request log shows no write request since before the backup. A fresh backup was therefore
  not needed.
- **Baseline recorded:** health, readiness, version, maintenance mode, catalogue counts and checksums, and the site bundle
  of both environments, plus the Railway and Vercel settings and the active deployments.

**S5, branch switch.**
- The staging environment was selected explicitly. The page showed the staging domain, the backend service and its
  active `cfaef81` deployment before any change.
- Only "Branch connected to staging" was changed, from `feature/ARCH-INV-10-inventory-ops-hardening` to `staging`.
  "Wait for CI" stayed off.
- **One correction before deploying.** The first selection in the branch list landed on a different branch, because the
  list scrolled. Railway only stages such a change, so it was caught in the staged-change review and discarded; nothing
  was deployed. The branch was then picked by typing its name, and the staged details ("staging") were checked before
  Deploy.
- **Result:** Railway deployed `9f6f422` ("Merge pull request #37"), "Deployment successful". It also recorded a GitHub
  deployment ("chitrakala_arts / staging", state success). The previous `cfaef81` deployment is now history.
- **No downtime observed.** `/api/health` answered 200 throughout. `/api/version` reports the full commit, and
  `/api/health/ready` returns 200 with the database `ok`.

**S6, read-only verification.** "Staging verification (read-only)" #1 was started from `main` for the same commit.
Result: **PASS, 17/17**.
- **Release:** expected and reported commit are equal.
- **Health and maintenance:** liveness and readiness pass; maintenance mode is off.
- **Catalogue:** 39 public artworks, with no private field. One artwork and its image are served from staging, and no
  image address points at production.
- **Public content:** About, Contact and settings answer with no private field.
- **Admin:** refuses an anonymous request.
- **Security headers:** present (CSP, referrer policy, content-type options, frame options).

**Production isolation, after S6.**
- **Railway production:** still on `main`, automatic deployment off, "Wait for CI" off. Its active deployment is the
  same `711d469` release, with nothing building.
- **Vercel:** no new deployment since before S5. Production is not promoted, and the site serves the same bundle.
- **Public state:** production health 200, maintenance off, 42 artworks with the same catalogue checksum, and About,
  Contact and settings unchanged. Staging's catalogue checksum (39 artworks) and public content are also unchanged.
- **Databases:** no schema change and no write; none was contacted directly.

**Audit evidence.**
- **GitHub:** promotion run #1 and its deployment record (S4), verification run #1 (S6), and Railway's own deployment
  record for the `staging` deployment.
- **Railway:** the deployment history of the staging service.

**Rollback:** not needed. The feature branch is kept unchanged at `cfaef81` as the section 9.4 rollback until the change
is closed.

**Next.**
- **S7, separate approval:** "Wait for CI". It is optional (section 9.5).
- **S8:** the documentation close-out.

## 14. S7 decision and S8 close-out (2026-12-05)

**S7 skipped (owner decision, intentional).** Railway "Wait for CI" stays **off** on staging. It is not an open task. The
deployment controls are on the GitHub side:
- **Who and what:** only the promotion workflow moves `staging`. It accepts only a commit already on `main` with green
  `main` CI, moves forward only, and waits for the owner's approval in the `staging` environment.
- **Required checks:** `Protect staging` requires the same five checks for any other push and blocks force pushes and
  deletion.
- **Why not Wait for CI as well:** it would add no check that is not already enforced. Its behaviour after a promotion,
  where no new CI run starts, is unconfirmed (section 9.5).

**Final checks (read-only, before the close-out pull request).**
- **Staging:**
  - `/api/version` reports `9f6f422a34827b084494d748700e62ee9d791451` with the same start time as at S5, so there was no
    redeploy;
  - readiness 200, maintenance off;
  - 39 artworks, with catalogue and public-content fingerprints unchanged.
  - The hosted verification result stands at 17/17 (S6).
- **Production:**
  - health 200, maintenance off;
  - 42 artworks with the same catalogue checksum;
  - About, Contact and settings unchanged;
  - the site serves the same bundle.
- **Hosting:**
  - Railway production still tracks `main` with automatic deployment off.
  - Vercel's automatic assignment of production domains is still disabled.
  - The unused duplicate Railway project has no connected branch.
  - So merging to `main` deploys nothing live.
- **Branches:** `main` = `staging` = `9f6f422`. The feature branch is unchanged at `cfaef81` and is kept; deleting it is a
  separate owner decision.

**Close-out pull request.**
- **Contents:** the outstanding local commits only. These are:
  - the staging backup runner (`server/scripts/staging/*`) and its database-free test, registered in the test manifest;
  - a comment-only wording update in `promotion-policy.json`;
  - these documents;
  - the documentation rule in `CLAUDE.md`.
- **Not included:** no workflow, application code, migration or deployment setting.
- **After the merge:** `staging` stays at `9f6f422`. A later promotion is a separate, approved run.

**Phase 3 result.**
- **Done:** P3.1–P3.5 and P3.7.
- **Not started:** P3.6 (hosted browser and write tests) awaits owner decisions.
- **Deployment controls in force:**
  - Railway production: automatic deployment off.
  - Vercel: automatic promotion off.
  - Staging: changes only through the approved promotion.

## 15. Final merge and verification record (2026-12-06)

- **Close-out pull request #38:** nine files, as reviewed. Pull-request and push CI runs were green in all five
  required checks. Merged under `Protect main` with a merge commit: `main` = `c13d4268e9fc4ec4f3a3538560b9d39de1d3ed27`
  (parents `9f6f422` and the reviewed branch head). Its tree is identical to the reviewed head.
- **CI on `main`:** green in all five checks.
- **After the merge:**
  - `staging` is still `9f6f422`, and Railway staging still runs it, with the same start time as at S5.
  - Railway production still runs `711d469`, with nothing building.
  - Vercel built a staged production deployment of `c13d426` and did not promote it; the live site serves the same
    bundle.
  - The production and staging public fingerprints are identical to before the merge.
