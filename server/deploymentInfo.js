'use strict';
// ARCH-CICD-01 Phase 3: deployment verification.
//
//   GET /api/version       -> which Git commit this backend was deployed from (no database access)
//   GET /api/health/ready  -> whether the database answers a trivial read-only query (cached, single-flight)
//
// Pure helpers, so they can be unit-tested without starting the server or opening a database connection.
// Nothing here returns an environment variable other than a validated commit identifier, an error message, a host
// name, a connection string or any other infrastructure detail.

const COMMIT_RE = /^[0-9a-f]{40}$/;

// The deployed commit. Railway sets RAILWAY_GIT_COMMIT_SHA for deployments from GitHub; GIT_COMMIT_SHA lets CI or a local
// run state it. Only a full 40-character lowercase hexadecimal commit is reported; anything else is reported as unknown
// (never echoed, in case a variable holds something unexpected).
function releaseInfo(env, startedAt) {
  const candidates = [env && env.RAILWAY_GIT_COMMIT_SHA, env && env.GIT_COMMIT_SHA];
  const commit = candidates.map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : '')).find((v) => COMMIT_RE.test(v)) || null;
  return {
    service: 'chitrakala-arts-api',
    commit,
    commitShort: commit ? commit.slice(0, 7) : null,
    startedAt: startedAt instanceof Date ? startedAt.toISOString() : null,
  };
}

// Readiness: one `SELECT 1` at most every `cacheMs` milliseconds, whatever the request rate. Concurrent requests share the
// query in flight. A query slower than `timeoutMs` counts as not ready. The result says only ready / not ready.
function createReadinessCheck({ query, configured = true, cacheMs = 5000, timeoutMs = 2000, now = () => Date.now() } = {}) {
  if (typeof query !== 'function') throw new TypeError('createReadinessCheck needs a query function');
  let last = null;      // { ready, at }
  let inFlight = null;  // Promise<{ ready, at }>

  const probe = async () => {
    if (!configured) return { ready: false, at: now() };
    let timer;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); });
      const r = await Promise.race([query('SELECT 1 AS ok'), timeout]);
      const ok = !!(r && r.rows && r.rows[0] && Number(r.rows[0].ok) === 1);
      return { ready: ok, at: now() };
    } catch {
      return { ready: false, at: now() };
    } finally {
      clearTimeout(timer);
    }
  };

  return async function check() {
    if (last && now() - last.at < cacheMs) return { ready: last.ready, cached: true };
    if (!inFlight) inFlight = probe().then((r) => { last = r; inFlight = null; return r; });
    const r = await inFlight;
    return { ready: r.ready, cached: false };
  };
}

// The HTTP response for a readiness result: 200 when ready, 503 otherwise; never an error detail.
function readinessResponse(result) {
  return result && result.ready
    ? { status: 200, body: { status: 'ready', database: 'ok' } }
    : { status: 503, body: { status: 'not_ready', database: 'unavailable' } };
}

module.exports = { releaseInfo, createReadinessCheck, readinessResponse, COMMIT_RE };
