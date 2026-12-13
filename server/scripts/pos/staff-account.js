'use strict';
// ARCH-POS-01 (POS-1): the owner manages sales-staff accounts. Never touches the owner account.
//
//   node server/scripts/pos/staff-account.js list       --database <name>
//   node server/scripts/pos/staff-account.js create     <username> --database <name>
//   node server/scripts/pos/staff-account.js deactivate <username> --database <name>
//   node server/scripts/pos/staff-account.js reactivate <username> --database <name>
//
// DATABASE_URL must be set in the environment (no .env file is read) and --database must repeat its database name, so a
// command cannot reach a database nobody named. The password comes from STAFF_PASSWORD, never from the command line.
// Accounts are never deleted: deactivation keeps the row and the name on every record.
const path = require('node:path');
const { createRequire } = require('node:module');
const serverRequire = createRequire(path.join(__dirname, '..', '..', 'server.js'));
const { Pool } = serverRequire('pg');
const bcrypt = serverRequire('bcryptjs');
const crypto = require('node:crypto');
const { STAFF_ROLE, DEACTIVATED_STAFF_ROLE, UNUSABLE_PASSWORD } = require('../../accessControl');

const MIN_PASSWORD = 12;
const stop = (message) => { throw Object.assign(new Error(message), { expected: true }); };

function newPasswordHash(env) {
  const password = env.STAFF_PASSWORD || '';
  if (password.length < MIN_PASSWORD || password.length > 100) stop(`STAFF_PASSWORD must be ${MIN_PASSWORD} to 100 characters.`);
  return bcrypt.hash(password, 10);
}

async function run(argv, env) {
  const at = argv.indexOf('--database');
  const database = at >= 0 ? argv[at + 1] : undefined;
  const [command, username] = argv.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  if (!['list', 'create', 'deactivate', 'reactivate'].includes(command)) stop('Use: list | create | deactivate | reactivate.');
  if (command !== 'list' && !/^[A-Za-z0-9._-]{3,50}$/.test(username || '')) stop('A username of 3 to 50 letters, digits, . _ - is required.');
  if (!env.DATABASE_URL) stop('DATABASE_URL is not set.');
  const url = new URL(env.DATABASE_URL);
  const actual = decodeURIComponent(url.pathname.slice(1));
  if (!database || database !== actual) stop(`Pass --database ${actual} to confirm the database to change.`);

  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const pool = new Pool({ connectionString: env.DATABASE_URL, ...(local ? {} : { ssl: { rejectUnauthorized: false } }) });
  try {
    if (command === 'list') {
      const rows = (await pool.query('SELECT username, role FROM users ORDER BY username')).rows;
      return rows.map((r) => `${r.username}\t${r.role}`).join('\n');
    }
    if (command === 'create') {
      const hash = await newPasswordHash(env);
      const taken = await pool.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1)', [username]);
      if (taken.rows.length) stop(`The username ${username} already exists.`);
      await pool.query('INSERT INTO users (id, username, password, role) VALUES ($1, $2, $3, $4)',
        [`staff-${crypto.randomUUID()}`, username, hash, STAFF_ROLE]);
      return `Staff account ${username} created on ${actual}.`;
    }
    const [from, to, hash] = command === 'deactivate'
      ? [STAFF_ROLE, DEACTIVATED_STAFF_ROLE, UNUSABLE_PASSWORD]
      : [DEACTIVATED_STAFF_ROLE, STAFF_ROLE, await newPasswordHash(env)];
    const changed = await pool.query('UPDATE users SET role = $1, password = $2 WHERE LOWER(username) = LOWER($3) AND role = $4',
      [to, hash, username, from]);
    if (changed.rowCount !== 1) stop(`No ${from} account named ${username} on ${actual}. Nothing was changed.`);
    return `Staff account ${username} ${command}d on ${actual}.`;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  run(process.argv.slice(2), process.env)
    .then((message) => console.log(message))
    .catch((error) => {
      // Driver errors can carry the host or user name, so only this script's own messages are printed.
      console.error(error.expected ? error.message : `The command failed (${error.code || 'no code'}). Nothing more was changed.`);
      process.exitCode = 1;
    });
}

module.exports = { run };
