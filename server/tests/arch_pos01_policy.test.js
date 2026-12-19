'use strict';
// ARCH-POS-01 (POS-1): the access rules and the CORS policy. No database.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const { createAccessControl, UNUSABLE_PASSWORD } = require('../accessControl');
const { isAllowedOrigin } = require('../corsPolicy');

const SECRET = 'pos1-unit-test-secret';
const ROWS = {
  owner: { id: '1', username: 'owner', role: 'admin' },
  seller: { id: 'staff-1', username: 'seller', role: 'staff' },
  gone: { id: 'staff-2', username: 'gone', role: 'staff_disabled' },
};
const tokenFor = (claims, secret = SECRET) => jwt.sign(claims, secret, { expiresIn: '5m' });

async function call(middleware, token) {
  const req = { headers: token ? { authorization: `Bearer ${token}` } : {} };
  const out = { status: 200, body: null, passed: false, user: null };
  await new Promise((resolve) => {
    const res = { status(code) { out.status = code; return res; }, json(body) { out.body = body; resolve(); return res; } };
    middleware(req, res, () => { out.passed = true; out.user = req.user; resolve(); });
  });
  return out;
}

const access = createAccessControl({ jwt, secret: SECRET, findUser: async (name) => ROWS[name] });

describe('POS-1 access rules', () => {
  it('owner-only: the owner passes; staff, deactivated staff and an unknown role do not', async () => {
    assert.equal((await call(access.requireOwner, tokenFor(ROWS.owner))).passed, true);
    for (const claims of [ROWS.seller, ROWS.gone, { id: '9', username: 'x', role: 'ADMIN' }, { id: '9', username: 'x' }]) {
      const r = await call(access.requireOwner, tokenFor(claims));
      assert.deepEqual([r.passed, r.status, r.body.code], [false, 403, 'OWNER_ONLY']);
    }
  });

  it('no token is 401; a forged or expired token is 403 "Invalid or expired token" (the screen signs out on that)', async () => {
    for (const middleware of [access.requireOwner, access.requireAccount]) {
      assert.equal((await call(middleware)).status, 401);
      const forged = await call(middleware, tokenFor(ROWS.owner, 'another-secret'));
      assert.deepEqual([forged.status, forged.body.error], [403, 'Invalid or expired token']);
      const expired = await call(middleware, jwt.sign({ ...ROWS.owner, exp: Math.floor(Date.now() / 1000) - 10 }, SECRET));
      assert.equal(expired.status, 403);
    }
  });

  it('owner-only: the account row decides, so a demoted, deactivated or removed owner is refused with the same token', async () => {
    const rows = { boss: { id: '7', username: 'boss', role: 'admin' } };
    const now = createAccessControl({ jwt, secret: SECRET, findUser: async (name) => rows[name] });
    const token = tokenFor(rows.boss);
    assert.equal((await call(now.requireOwner, token)).passed, true);
    const became = async (row, code) => {
      rows.boss = row;
      const r = await call(now.requireOwner, token);
      assert.deepEqual([r.passed, r.status, r.body.code], [false, 403, code]);
    };
    await became({ id: '7', username: 'boss', role: 'staff' }, 'OWNER_ONLY');
    await became({ id: '7', username: 'boss', role: 'staff_disabled' }, 'ACCOUNT_INACTIVE');
    await became({ id: '8', username: 'boss', role: 'admin' }, 'ACCOUNT_INACTIVE');
    await became(undefined, 'ACCOUNT_INACTIVE');
    const broken = createAccessControl({ jwt, secret: SECRET, findUser: async () => { throw new Error('synthetic: database away'); } });
    assert.equal((await call(broken.requireOwner, token)).status, 500, 'a failed check refuses');
  });

  it('account routes: owner and active staff pass, with the role taken from the account row, not from the token', async () => {
    assert.equal((await call(access.requireAccount, tokenFor(ROWS.owner))).user.role, 'admin');
    const staffClaimingOwner = await call(access.requireAccount, tokenFor({ ...ROWS.seller, role: 'admin' }));
    assert.equal(staffClaimingOwner.user.role, 'staff');
  });

  it('account routes: a deactivated or removed account, or a reused name with another id, is refused at once', async () => {
    for (const claims of [{ ...ROWS.gone, role: 'staff' }, { id: '5', username: 'nobody', role: 'staff' }, { ...ROWS.seller, id: 'staff-other' }]) {
      const r = await call(access.requireAccount, tokenFor(claims));
      assert.deepEqual([r.passed, r.status, r.body.code], [false, 403, 'ACCOUNT_INACTIVE']);
    }
  });

  it('the refusals for a signed-in account never mention a token, so the screen does not treat them as an expired session', async () => {
    const a = await call(access.requireOwner, tokenFor(ROWS.seller));
    const b = await call(access.requireAccount, tokenFor(ROWS.gone));
    for (const r of [a, b]) assert.doesNotMatch(r.body.error, /token/i);
  });

  it('a deactivated account\'s password matches nothing, in any build (bcrypt refuses a non-hash)', async () => {
    for (const attempt of ['', UNUSABLE_PASSWORD, 'password123']) assert.equal(await bcrypt.compare(attempt, UNUSABLE_PASSWORD), false);
  });
});

describe('POS-1 CORS policy', () => {
  const production = { RAILWAY_ENVIRONMENT_NAME: 'production' };
  const staging = { RAILWAY_ENVIRONMENT_NAME: 'staging' };
  const preview = 'https://chitrakala-arts-git-feature-x-sanjays-projects-7230cec0.vercel.app';

  it('production: the site addresses and FRONTEND_URL only', () => {
    for (const origin of ['https://www.chitrakala-arts.com', 'https://chitrakala-arts.vercel.app']) assert.equal(isAllowedOrigin(origin, production), true, origin);
    assert.equal(isAllowedOrigin('https://shop.example.test', { ...production, FRONTEND_URL: 'https://shop.example.test' }), true);
    for (const origin of [preview, 'http://localhost:3000', 'https://evil-sanjays-projects-7230cec0.vercel.app', 'null', 'https://www.chitrakala-arts.com.evil.test']) {
      assert.equal(isAllowedOrigin(origin, production), false, origin);
    }
  });

  it('staging and local: also this project\'s previews and local servers, still not another project\'s', () => {
    for (const env of [staging, {}]) {
      assert.equal(isAllowedOrigin(preview, env), true);
      assert.equal(isAllowedOrigin('http://localhost:3000', env), true);
      for (const origin of ['https://other-app-sanjays-projects-7230cec0.vercel.app', 'http://chitrakala-arts-x-sanjays-projects-7230cec0.vercel.app',
        `${preview}.evil.test`, 'https://evil.test']) assert.equal(isAllowedOrigin(origin, env), false, origin);
    }
  });

  it('a request without an Origin (health checks, scripts) is not a cross-origin browser request', () => {
    assert.equal(isAllowedOrigin(undefined, production), true);
  });
});
