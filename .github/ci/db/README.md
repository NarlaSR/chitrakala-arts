# ARCH-CICD-01 Phase 2 — database tests and migration safety

The backend database suites run only against a **disposable** PostgreSQL database whose schema is built from this
repository. They never use `chitrakala_dev`, staging or production.

## The rule (one place: `server/tests/helpers/dbTargetSafety.js`)

A test database is accepted only if `DATABASE_URL`:

- is a `postgres://` or `postgresql://` URL with exactly one host, and that host is this machine (`127.0.0.1`, `localhost`
  or `::1`);
- names a database matching `chitrakala_scratch_<lowercase letters, digits, _>`;
- has no query parameter except `sslmode=disable`.

No `PGHOST`, `PGHOSTADDR`, `PGDATABASE`, `PGSERVICE` or `PGSERVICEFILE` variable may be set either. Anything else is
refused before a connection is attempted, and the suite fails. It is never skipped.

The rule is enforced in three places:

1. **Every database suite** calls `assertScratchDatabase()` at load time, right after reading `server/.env`. A suite started
   by hand with the developer's `server/.env` (which points at `chitrakala_dev`) therefore fails instead of using it.
2. **In CI,** `.github/ci/db-safety-guard.cjs` is preloaded into every test process. It checks the rule at start-up and
   again on every `pg` connection, using the host and database the client actually resolved. It also refuses every TCP
   connection that is not to a loopback address.
3. **The schema builder** applies the same rule to the database it creates or drops.

## Building a test database

```
DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:<port>/chitrakala_scratch_<name> \
  node .github/ci/db/build-test-database.cjs --profile current      # or pre_inv10
node .github/ci/db/build-test-database.cjs --drop                     # discard it
```

The builder drops and re-creates that one scratch database, then:

1. runs `server/db.js` `initializeDatabase()`;
2. runs the schema migrations listed in `schema-build.json`, in order.

The first error stops the build with exit code 1 and names the file. Nothing after it is applied.

| Profile | Schema |
|---|---|
| `current` | Every migration. This is the production schema since the ARCH-INV-10 release. |
| `pre_inv10` | Without `migrate_arch_inv10_customer_pricing.sql`: the older production schema. The code must still work on it. |

`expected-schema/<profile>.json` is the reviewed result of each profile, a catalog-only snapshot with no data. The
`cicd02_*` suites fail if a build differs from it. So any change to `server/db.js` or to a migration must update this file
in the same pull request, where the reviewer sees it.

## Migration safety (`check-migrations.cjs`, no database)

- Every `.sql` file in `server/dbMigration` must be classified in `schema-build.json` as one of: a schema migration, a
  rollback, a one-off data correction (never run by CI) or a read-only check.
- Destructive or risky statements must be recorded in `migration-review.json` for the file's exact content (SHA-256 of
  the text with LF line endings). These are DROP, TRUNCATE, DELETE, UPDATE, type changes, RENAME, SET/DROP NOT NULL,
  DROP DEFAULT, ON DELETE CASCADE and privilege changes. Editing a reviewed file needs a new review in the same pull
  request.
- A read-only check may not write.
- A new schema migration needs a rollback script.

## Running the database job locally

You need a disposable PostgreSQL server reachable on a loopback address, with a role that may create databases. For
example, run the `postgres:17` image bound to `127.0.0.1`, or a separate throwaway cluster made with `initdb`. Never use
the server that holds `chitrakala_dev`. Then, for each profile:

```
export DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:<port>/chitrakala_scratch_ci_current CHITRAKALA_SCHEMA_PROFILE=current
node .github/ci/db/build-test-database.cjs --profile current
NODE_OPTIONS="--require $PWD/.github/ci/db-safety-guard.cjs" node --test --test-concurrency=1 \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=./.github/ci/node-test-json-reporter.mjs --test-reporter-destination=db.jsonl \
  $(node -p "require('./.github/ci/test-manifest.json').backend.db.files.join(' ')")
node .github/ci/check-test-results.cjs --backend-db db.jsonl --profile current
node .github/ci/db/build-test-database.cjs --drop
```

The role needs a password. One suite checks that the password never appears in a report, and that check needs a
non-empty password.
