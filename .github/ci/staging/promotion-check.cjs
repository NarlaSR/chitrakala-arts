'use strict';
// ARCH-CICD-01 Phase 3: decides whether a commit may be promoted to staging, and (with --apply) moves the staging branch.
//
//   node .github/ci/staging/promotion-check.cjs --commit <40-char sha> [--create-staging-branch] [--apply --reason <text>]
//
// Needs GITHUB_TOKEN and GITHUB_REPOSITORY (set by GitHub Actions). Without --apply it only reads.
//
// A commit is promotable only when ALL of the following hold (evaluatePromotion, pure and unit-tested):
//   1. it is a full 40-character commit that exists in this repository;
//   2. it is on main: main contains it (compare main...<sha> is "behind" or "identical");
//   3. CI ran on main for exactly this commit: a push run of ci.yml on branch main whose head is this commit concluded
//      "success" (a pull-request run or a run on another branch does not count);
//   4. each required check (promotion-policy.json: the four the main ruleset requires, plus promotionChecks) has a
//      completed, successful check run from GitHub Actions on this commit, and none of them failed;
//   4a. the "staging" GitHub environment exists and has at least one required reviewer (GitHub would otherwise create an
//      unprotected environment on first use);
//   5. staging only moves forward: the current staging commit is contained in the new one (fast-forward), or staging is
//      already at it (nothing to do). A missing staging branch is created only with --create-staging-branch (first
//      promotion, a change-controlled step).
// --apply re-reads everything immediately before the update, then moves the branch with force=false (GitHub refuses a
// non-fast-forward), records a GitHub deployment (environment "staging") naming the commit, the previous staging commit,
// who started it and why, and writes the same record to promotion-record.json and the job summary.
const fs = require('node:fs');
const path = require('node:path');

const POLICY = JSON.parse(fs.readFileSync(path.join(__dirname, 'promotion-policy.json'), 'utf8'));
const SHA_RE = /^[0-9a-f]{40}$/;

// ── pure decision ──────────────────────────────────────────────────────────────────────────────────────────────────
// input: { sha, commitExists, mainCompareStatus, mainPushRuns: [{event, head_branch, head_sha, path, status, conclusion}],
//          checkRuns: [{name, app_id, status, conclusion}], stagingSha (null = branch missing), stagingCompareStatus,
//          environmentReviewers (required reviewers of the staging environment), createStagingBranch, policy }
function evaluatePromotion(input) {
  const p = input.policy || POLICY;
  const reasons = [];
  const sha = String(input.sha || '');
  if (!SHA_RE.test(sha)) return { ok: false, mode: null, reasons: ['the commit must be a full 40-character lowercase SHA'] };
  if (!input.commitExists) reasons.push('the commit does not exist in this repository');
  if (!['behind', 'identical'].includes(input.mainCompareStatus)) reasons.push(`the commit is not on ${p.mainBranch} (compare status: ${input.mainCompareStatus || 'unknown'})`);

  const okRun = (input.mainPushRuns || []).some((r) => r.event === 'push' && r.head_branch === p.mainBranch && r.head_sha === sha
    && String(r.path || '').endsWith(`/${p.ciWorkflowFile}`) && r.status === 'completed' && r.conclusion === 'success');
  if (!okRun) reasons.push(`no successful push run of ${p.ciWorkflowFile} on ${p.mainBranch} for this commit`);

  const runs = (input.checkRuns || []).filter((c) => c.app_id === p.githubActionsAppId);
  for (const name of [...p.requiredChecks, ...(p.promotionChecks || [])]) {
    const mine = runs.filter((c) => c.name === name);
    if (!mine.some((c) => c.status === 'completed' && c.conclusion === 'success')) reasons.push(`required check "${name}" has no successful run on this commit`);
    if (mine.some((c) => c.status === 'completed' && !['success', 'skipped', 'neutral'].includes(c.conclusion))) reasons.push(`required check "${name}" has a failed run on this commit`);
  }

  if (!(Number(input.environmentReviewers) >= (p.minimumEnvironmentReviewers || 1))) {
    reasons.push(`the "${p.stagingEnvironment}" environment has no required reviewer (create it with a required reviewer before promoting)`);
  }

  let mode = null;
  if (input.stagingSha === null || input.stagingSha === undefined) {
    if (input.createStagingBranch) mode = 'create';
    else reasons.push(`the ${p.stagingBranch} branch does not exist (the first promotion must be run with create_staging_branch)`);
  } else if (input.createStagingBranch) {
    reasons.push(`create_staging_branch was requested but ${p.stagingBranch} already exists`);
  } else if (input.stagingSha === sha) {
    mode = 'no-change';
  } else if (input.stagingCompareStatus === 'ahead') {
    mode = 'fast-forward';
  } else {
    reasons.push(`${p.stagingBranch} cannot move forward to this commit (compare ${p.stagingBranch}...commit: ${input.stagingCompareStatus || 'unknown'}); `
      + 'promoting an older or unrelated commit is refused (roll back staging in Railway instead)');
  }
  return { ok: reasons.length === 0, mode: reasons.length ? null : mode, reasons };
}

// ── GitHub API ─────────────────────────────────────────────────────────────────────────────────────────────────────
function github() {
  const token = process.env.GITHUB_TOKEN; const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_TOKEN and GITHUB_REPOSITORY are required');
  const base = (process.env.GITHUB_API_URL || 'https://api.github.com') + `/repos/${repo}`;
  return async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => null);
    return { status: r.status, body: j };
  };
}

async function gather(gh, sha, createStagingBranch) {
  const commit = await gh('GET', `/commits/${sha}`);
  const commitExists = commit.status === 200 && commit.body && commit.body.sha === sha;
  const cmpMain = commitExists ? await gh('GET', `/compare/${POLICY.mainBranch}...${sha}`) : { body: null };
  const runs = commitExists ? await gh('GET', `/actions/workflows/${POLICY.ciWorkflowFile}/runs?head_sha=${sha}&event=push&branch=${POLICY.mainBranch}&per_page=50`) : { body: null };
  const checks = commitExists ? await gh('GET', `/commits/${sha}/check-runs?per_page=100&filter=all`) : { body: null };
  const ref = await gh('GET', `/git/ref/heads/${POLICY.stagingBranch}`);
  const stagingSha = ref.status === 200 && ref.body && ref.body.object ? ref.body.object.sha : (ref.status === 404 ? null : undefined);
  if (stagingSha === undefined) throw new Error(`could not read the ${POLICY.stagingBranch} branch (HTTP ${ref.status})`);
  const env = await gh('GET', `/environments/${POLICY.stagingEnvironment}`);
  const environmentReviewers = env.status === 200 && env.body ? (env.body.protection_rules || [])
    .filter((r) => r.type === 'required_reviewers').reduce((n, r) => n + ((r.reviewers || []).length), 0) : 0;
  let stagingCompareStatus = null;
  if (stagingSha && stagingSha !== sha && commitExists) stagingCompareStatus = ((await gh('GET', `/compare/${stagingSha}...${sha}`)).body || {}).status || null;
  return {
    sha, commitExists, createStagingBranch,
    mainCompareStatus: cmpMain.body ? cmpMain.body.status : null,
    mainPushRuns: ((runs.body && runs.body.workflow_runs) || []).map((r) => ({ event: r.event, head_branch: r.head_branch, head_sha: r.head_sha, path: r.path, status: r.status, conclusion: r.conclusion, id: r.id })),
    checkRuns: ((checks.body && checks.body.check_runs) || []).map((c) => ({ name: c.name, app_id: c.app && c.app.id, status: c.status, conclusion: c.conclusion })),
    stagingSha, stagingCompareStatus, environmentReviewers,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : null; };
  const sha = String(arg('commit') || '').trim().toLowerCase();
  const createStagingBranch = args.includes('--create-staging-branch');
  const apply = args.includes('--apply');
  const out = (l) => { console.log(l); if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, l + '\n'); };
  const gh = github();

  const facts = await gather(gh, sha, createStagingBranch);
  const d = evaluatePromotion(facts);
  out(`### Staging promotion check: ${d.ok ? 'PROMOTABLE' : 'REFUSED'}`);
  out(`- commit: \`${sha || '(none)'}\``);
  out(`- current ${POLICY.stagingBranch}: \`${facts.stagingSha || '(branch does not exist)'}\``);
  if (d.ok) out(`- action: ${d.mode}`); else for (const r of d.reasons) out(`- refused: ${r}`);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `mode=${d.mode || ''}\n`);
  if (!d.ok) process.exit(1);
  if (!apply) return;

  const reason = String(arg('reason') || '').trim();
  if (reason.length < 5) throw new Error('--reason (at least 5 characters) is required with --apply');
  // re-read immediately before changing anything
  const again = evaluatePromotion(await gather(gh, sha, createStagingBranch));
  if (!again.ok || again.mode !== d.mode) { out('- refused: the situation changed during the check; nothing was changed'); process.exit(1); }

  if (d.mode === 'create') {
    const r = await gh('POST', '/git/refs', { ref: `refs/heads/${POLICY.stagingBranch}`, sha });
    if (r.status !== 201) throw new Error(`creating ${POLICY.stagingBranch} failed (HTTP ${r.status})`);
  } else if (d.mode === 'fast-forward') {
    const r = await gh('PATCH', `/git/refs/heads/${POLICY.stagingBranch}`, { sha, force: false });
    if (r.status !== 200) throw new Error(`moving ${POLICY.stagingBranch} failed (HTTP ${r.status}); nothing was forced`);
  }
  const record = { promotedCommit: sha, previousStagingCommit: facts.stagingSha, mode: d.mode, reason,
    initiatedBy: process.env.GITHUB_ACTOR || null, workflowRun: process.env.GITHUB_RUN_ID || null, at: new Date().toISOString() };
  const dep = await gh('POST', '/deployments', { ref: sha, environment: 'staging', auto_merge: false, required_contexts: [], production_environment: false,
    transient_environment: false, description: `Promoted by ${record.initiatedBy} (run ${record.workflowRun})`.slice(0, 140), payload: record });
  if (dep.status === 201) {
    await gh('POST', `/deployments/${dep.body.id}/statuses`, { state: 'success', description: `${POLICY.stagingBranch} -> ${sha.slice(0, 7)} (${d.mode})` });
    record.githubDeploymentId = dep.body.id;
  } else out(`- note: the GitHub deployment record could not be created (HTTP ${dep.status}); the workflow run is the audit record`);
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP || '.', 'promotion-record.json'), JSON.stringify(record, null, 1));
  out(`- **${POLICY.stagingBranch} is now \`${sha}\`** (${d.mode}); previous \`${facts.stagingSha || '(none)'}\`; started by ${record.initiatedBy}; reason recorded.`);
}

if (require.main === module) main().catch((e) => { console.error(`PROMOTION FAILED: ${e.message}`); process.exit(1); });
module.exports = { evaluatePromotion, gather, POLICY };
