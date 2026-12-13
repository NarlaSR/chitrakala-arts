'use strict';
// ARCH-POS-01 (POS-1): who may call what.
//
//   owner  users.role = 'admin'  — everything. Every existing admin route requires this role.
//   staff  users.role = 'staff'  — sales work only. POS routes opt in with requireAccount; no existing admin route does.
//
// A deactivated staff account keeps its row (and therefore its name in every record it created): the role becomes
// 'staff_disabled' and the password is replaced by a value no password can match. The password part matters because a
// build from before this file checks no role at all; an unusable password stops the account signing in there too.
const OWNER_ROLE = 'admin';
const STAFF_ROLE = 'staff';
const DEACTIVATED_STAFF_ROLE = 'staff_disabled';
const UNUSABLE_PASSWORD = '!deactivated'; // not a bcrypt hash: bcrypt.compare() is false for every input

const isActiveRole = (role) => role === OWNER_ROLE || role === STAFF_ROLE;

function createAccessControl({ jwt, secret, findUser }) {
  function withToken(req, res, next) {
    const authHeader = req.headers.authorization;
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Access token required' });
    return jwt.verify(token, secret, (err, user) => {
      if (err) return res.status(403).json({ error: 'Invalid or expired token' });
      return next(user);
    });
  }

  // Owner only. The role in the signed token is enough: staff tokens never carry it.
  function requireOwner(req, res, next) {
    withToken(req, res, (user) => {
      if (user.role !== OWNER_ROLE) {
        return res.status(403).json({ error: 'Only the owner account can do this.', code: 'OWNER_ONLY' });
      }
      req.user = user;
      return next();
    });
  }

  // Owner or active staff. The account row is read on every request, so deactivating it takes effect at once.
  function requireAccount(req, res, next) {
    withToken(req, res, async (user) => {
      try {
        const row = await findUser(user.username);
        if (!row || String(row.id) !== String(user.id) || !isActiveRole(row.role)) {
          return res.status(403).json({ error: 'This account is not active.', code: 'ACCOUNT_INACTIVE' });
        }
        req.user = { id: row.id, username: row.username, role: row.role };
        return next();
      } catch (error) {
        console.error('Account check failed:', error.message);
        return res.status(500).json({ error: 'Server error' });
      }
    });
  }

  return { requireOwner, requireAccount };
}

module.exports = { createAccessControl, isActiveRole, OWNER_ROLE, STAFF_ROLE, DEACTIVATED_STAFF_ROLE, UNUSABLE_PASSWORD };
