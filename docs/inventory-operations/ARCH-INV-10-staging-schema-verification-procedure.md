# ARCH-INV-10 — Staging Schema Verification Procedure (read-only, Gate 2 preparation)

*Status: procedure only. **Nothing here has been run against staging.** Executing it needs separate, explicit approval.*

## 1. Purpose and rules

Confirm that the **staging database schema** matches the schema the ARCH-INV-10 code was tested against (the local development schema used in Gate 1), **before** any staging application validation.

- **Do not start the application.** Backend startup executes DDL, default-row inserts, a categories upsert and possibly default-admin creation (see release checklist section 2.6). It is not read-only.
- **Catalog queries only** (`pg_catalog`, `information_schema`). **No `SELECT` from `artworks`, `order_requests`, `order_request_items`, customer or any business table**, and no `pg_dump` of data. Row data needs separate approval.
- No writes of any kind, no migrations, no "fix-ups". Differences are reported, not repaired.
- Credentials go in `PG*` environment variables in the operator's shell only. Never pass a connection URL as an argument, never paste credentials into chat, files or commits.

## 2. Connection safeguards

1. Obtain the staging connection details out-of-band; set `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, and `PGSSLMODE=require` (per provider). Use a **read-only role** if one exists.
2. Force read-only sessions: `PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=15000"`.
3. **Prove the target before inspecting.** First query: `select current_database(), inet_server_addr(), current_setting('transaction_read_only');` — expect the **staging** database name, **not** production, and `on`. Stop if the host or name is production or unexpected.
4. Confirm a harmless write is refused: `create temp table _probe(x int);` must fail with "read-only transaction". If it succeeds, stop.
5. Run every query inside `BEGIN READ ONLY; ... ROLLBACK;`. Save output to a local file outside the repository; do not commit raw output.
6. `psql` at `C:\Program Files\PostgreSQL\18\bin\psql.exe` (not on PATH). If `pg_dump` is used, only `--schema-only`, with `PG*` variables and a plain database name, never a URL.

## 3. Baseline (local, safe)

Run the **same** query pack against the local development database (`chitrakala_dev`, or a fresh schema-only scratch copy) to produce the baseline output. Save both outputs and compare with `fc` / `diff`. The query pack only reads catalogs, so output is deterministic and contains no business data.

## 4. Query pack

Each query is catalog-only and ordered, so results diff cleanly.

**A. Tables and columns** (names, types, nullability, defaults)
```sql
select table_name, ordinal_position, column_name, data_type, character_maximum_length, is_nullable, column_default
from information_schema.columns
where table_schema='public'
  and table_name in ('artworks','artwork_sizes','shipments','shipment_items','physical_inventory',
                     'inventory_movements','order_requests','order_request_items','users','categories',
                     'pricing_settings','app_settings')
order by table_name, ordinal_position;
```

**B. Constraints** (primary key, unique, foreign key with delete rule, check definitions)
```sql
select c.conrelid::regclass as tbl, c.conname, c.contype, pg_get_constraintdef(c.oid) as definition
from pg_constraint c
join pg_namespace n on n.oid = c.connamespace
where n.nspname='public'
order by 1::text, c.conname;
```
Expected to match local, in particular:
- `physical_inventory.status` check (PENDING_SHIPMENT … ARCHIVED), `inventory_movements.movement_type` check (CREATED … ARCHIVED), and any shipment status check present in the local baseline (compare whatever the baseline has).
- **Foreign keys and delete rules:** `inventory_movements.physical_inventory_id → physical_inventory` **ON DELETE SET NULL**; `physical_inventory.artwork_id` and `shipment_items.artwork_id → artworks` **ON DELETE RESTRICT**; `shipment_items.shipment_id → shipments` **CASCADE**; `physical_inventory.shipment_id` SET NULL; every `artwork_size_id` FK **SET NULL**; `order_request_items.order_request_id → order_requests` CASCADE; `order_request_items.physical_inventory_id → physical_inventory` SET NULL.
- **ARCH-INV-08 reservation constraint:** `uq_ori_physical_inventory_id` — `UNIQUE (physical_inventory_id)` on `order_request_items`. **Its absence is a hard stop**: one unit could be reserved twice.

**C. Indexes**
```sql
select schemaname, tablename, indexname, indexdef
from pg_indexes where schemaname='public' order by tablename, indexname;
```
Expect at least: `idx_artworks_sku_unique` (partial unique on SKU), `idx_artwork_sizes_artwork_id`, shipment / shipment_items / physical_inventory (artwork, status, shipment) indexes, `inventory_movements` (physical_inventory_id, artwork_id, movement_type) indexes, `order_requests` (status, created_at), `order_request_items` (order_request_id, artwork_id, physical_inventory_id), and the unique index behind `shipments.reference_number`.

**D. Triggers, functions, views** (expected: none beyond defaults; the local schema has no triggers, so movement append-only-ness is application-enforced)
```sql
select event_object_table, trigger_name, action_statement from information_schema.triggers where trigger_schema='public';
select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public';
```

**E. Migration-state indicators (structure only, no row data)**
```sql
select c.relname, c.relkind, c.reltuples::bigint as approx_rows   -- planner estimate, not a count
from pg_class c join pg_namespace n on n.oid=c.relnamespace
where n.nspname='public' and c.relkind in ('r','v') order by 1;
```
Use `reltuples` estimates only; do **not** run `count(*)` on business tables unless separately approved.

**F. Identity / privileges**
```sql
select current_database(), current_user, current_setting('transaction_read_only');
select has_table_privilege(current_user,'public.inventory_movements','UPDATE') as can_update_movements;
```

## 5. What to compare and expected result

| Area | Expected |
|---|---|
| Required tables | All of: artworks, artwork_sizes, shipments, shipment_items, physical_inventory, inventory_movements, order_requests, order_request_items (+ base tables) exist |
| Columns | Same names, types, nullability as local, including `artwork_sizes.id`, `*.artwork_size_id`, `physical_inventory.received_date/inspected_date/condition_notes`, `order_request_items.snapshot_*` and `physical_inventory_id`, `artworks.show_on_website/status/sku` |
| Foreign keys | Present with the delete rules in query B |
| Movement references | `inventory_movements.physical_inventory_id` nullable FK (SET NULL); `reference_type`/`reference_id` free text; type check includes all 13 types |
| Shipment/order relationships | shipment_items → shipments/artworks/artwork_sizes; physical_inventory → shipments/artworks/artwork_sizes; order_request_items → order_requests/artworks/artwork_sizes/physical_inventory |
| Reservation constraint | `uq_ori_physical_inventory_id` UNIQUE present |
| Indexes | Superset of those listed in query C |
| Differences from tested local schema | **None** is the target. Any difference is recorded and classified (cosmetic / needs migration / blocks validation) |

The code in ARCH-INV-10 requires **no migration**; any structural gap on staging comes from earlier phases not being applied there, and is resolved by a separately approved migration step, not by this procedure.

## 6. Decision rules

- **All match** → report PASS; request approval for Gate 2 application validation (and decide how the backend will be started given section 2.6 of the release checklist, e.g. a local scratch restore of an approved staging backup).
- **Missing reservation constraint, missing FK/check, or missing tables/columns** → **STOP**; report; do not start the application against staging.
- **Extra objects only** → report; usually informational.

## 7. After the run

Unset the `PG*` variables and close the shell, delete saved outputs once the findings are filed, and record only the comparison result (not credentials or raw output) in the results document.
