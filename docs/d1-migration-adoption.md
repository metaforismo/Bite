# D1 migration adoption

`worker/migrations/` is the only schema-migration source of truth. Migrations
are reviewed SQL applied by Wrangler; Drizzle Kit does not generate or own the
history.

## New databases

Run `npm run db:migrate:check` first, then apply locally or remotely with the
documented package scripts. The check builds a database from nothing and also
tests the pre-consolidation adoption path.

## Existing databases created before migration consolidation

Do **not** run the remote migration command blindly. Older installations may
already contain the 0001-0003 schema without matching rows in
`d1_migrations`. Wrangler would then try to recreate existing tables.

1. Export a D1 backup.
2. Inspect the ledger:

   ```sh
   wrangler d1 execute bite_db --remote --command "SELECT name, applied_at FROM d1_migrations ORDER BY id"
   ```

3. Inspect the expected base tables and columns against
   `migrations/0001_initial.sql` through `0003_v2_tables.sql`. If any object is
   missing or differs, stop and write a repair migration; do not baseline it.
4. Only after exact verification, insert the missing historical ledger names:

   ```sql
   INSERT INTO d1_migrations(name)
   VALUES ('0001_initial.sql'),
          ('0002_food_and_lab_columns.sql'),
          ('0003_v2_tables.sql');
   ```

5. List pending migrations, apply them, and verify schema plus application
   health before serving traffic.

This ledger adoption records already-applied history; it does not execute or
modify the base schema. Production adoption requires an operator-reviewed
backup and schema comparison.
