// ARCH-CICD-01 Phase 3: which Git commit this frontend bundle was built from.
// Vercel exposes the commit to Create React App builds as REACT_APP_VERCEL_GIT_COMMIT_SHA (system environment variables
// are exposed by default); REACT_APP_GIT_COMMIT_SHA lets CI or a local build state it. Only a full 40-character
// hexadecimal commit is used; anything else is "unknown". The value is published as
// <html data-release="..."> so a deployment check can read it without any API call.
const COMMIT_RE = /^[0-9a-f]{40}$/;

export function releaseCommit(env) {
  const e = env || {};
  for (const v of [e.REACT_APP_VERCEL_GIT_COMMIT_SHA, e.REACT_APP_GIT_COMMIT_SHA]) {
    const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
    if (COMMIT_RE.test(s)) return s;
  }
  return 'unknown';
}

export function markRelease(doc, env) {
  const commit = releaseCommit(env);
  if (doc && doc.documentElement) doc.documentElement.setAttribute('data-release', commit);
  return commit;
}
