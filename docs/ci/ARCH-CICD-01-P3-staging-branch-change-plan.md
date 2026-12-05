# ARCH-CICD-01 Phase 3: change-control plan for the staging branch

Status: **PLAN ONLY, not approved, nothing executed.** Written 2026-12-05. Phase 3 is merged (`9f6f422`); the read-only
readiness review in section 8 recommends a few changes to the steps before they are executed.
Railway staging keeps its current branch and "Wait for CI" stays off until the owner approves this plan and each step is
executed under change control. Environment-specific identifiers and the backup procedure details are kept outside the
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
| S1 | Claude, read-only | Snapshots (precondition 3) | Values match section 2 |
| S2 | Owner-approved; Claude or owner | Staging database backup and restore test (precondition 4) | Restored row counts equal the source counts |
| S3a | Owner, GitHub settings | Create environment **`staging`**: required reviewer = owner; deployment branches = `main` only; **no secrets** | `promotion-check.cjs` reports a reviewer (it refuses to promote without one) |
| S3b | Owner, GitHub settings | Create ruleset **"Protect staging"** (target `staging`): block deletion; block force pushes; require the four `main` checks plus the browser check; no bypass | A direct push of a new, untested commit to `staging` is refused (it has no green checks). A promoted `main` commit already has them. |
| S4 | Owner starts "Promote to staging" on `main` | Inputs: the Phase 3 merge commit, a reason, `create_staging_branch` = true. The reviewer approves the `promote` job. | The job summary says `create`; a GitHub deployment record names the commit, the person who started it and the reason. Railway is still on the feature branch, so the verification job **is expected to time out here**. |
| S5 | Owner, Railway staging service settings | Change the source branch from the feature branch to `staging`. Leave "Wait for CI" off. **Touch nothing on the production service.** | Railway builds and deploys the `staging` commit |
| S6 | Owner starts "Staging verification (read-only)" with the same commit | Read-only smoke | PASS: `/api/version` reports the commit, readiness is 200, the catalogue and images answer, admin refuses an anonymous request. Recheck the production service (still `main`, automatic deployment off) and Vercel production (unchanged). |
| S7 | Owner, Railway staging service settings (separate approval) | Turn on "Wait for CI" | The next promotion deploys only after GitHub reports the commit's checks as green |
| S8 | Claude, documentation | Record the outcome in the journal and tracker. Keep the feature branch (it is the rollback) until the change is closed. | |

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
