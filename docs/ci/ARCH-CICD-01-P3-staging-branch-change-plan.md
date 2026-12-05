# ARCH-CICD-01 Phase 3: change-control plan for the staging branch

Status: **PLAN ONLY, not approved, nothing executed.** Written 2026-12-05.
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
- Whether to add the browser check to the `main` ruleset once it has been stable for a few runs.
