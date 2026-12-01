BEGIN READ ONLY;
-- Catalog-only schema snapshot as ONE JSON document (no business data, no row counts). Compared across production, staging and local by schema_diff.js.
SELECT jsonb_pretty(jsonb_build_object(
  'server_version', current_setting('server_version'),
  'tables', (SELECT coalesce(jsonb_agg(jsonb_build_object('table', c.table_name, 'column', c.column_name, 'position', c.ordinal_position, 'type', c.data_type, 'udt', c.udt_name,
        'length', c.character_maximum_length, 'precision', c.numeric_precision, 'scale', c.numeric_scale, 'nullable', c.is_nullable, 'default', c.column_default,
        'identity', c.is_identity, 'generated', c.is_generated) ORDER BY c.table_name, c.ordinal_position), '[]'::jsonb)
        FROM information_schema.columns c JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'),
  'constraints', (SELECT coalesce(jsonb_agg(jsonb_build_object('table', cl.relname, 'name', k.conname, 'type', k.contype::text, 'definition', pg_get_constraintdef(k.oid)) ORDER BY cl.relname, k.conname), '[]'::jsonb)
        FROM pg_constraint k JOIN pg_class cl ON cl.oid = k.conrelid JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE n.nspname = 'public'),
  'indexes', (SELECT coalesce(jsonb_agg(jsonb_build_object('table', tablename, 'name', indexname, 'definition', indexdef) ORDER BY tablename, indexname), '[]'::jsonb) FROM pg_indexes WHERE schemaname = 'public'),
  'sequences', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', sequencename, 'type', data_type::text, 'start', start_value, 'increment', increment_by, 'min', min_value, 'max', max_value, 'cycle', cycle) ORDER BY sequencename), '[]'::jsonb) FROM pg_sequences WHERE schemaname = 'public'),
  'sequence_owners', (SELECT coalesce(jsonb_agg(jsonb_build_object('sequence', s.relname, 'table', t.relname, 'column', a.attname) ORDER BY s.relname), '[]'::jsonb)
        FROM pg_class s JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i') JOIN pg_class t ON t.oid = d.refobjid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
        JOIN pg_namespace n ON n.oid = s.relnamespace WHERE s.relkind = 'S' AND n.nspname = 'public'),
  'triggers', (SELECT coalesce(jsonb_agg(jsonb_build_object('table', cl.relname, 'name', tg.tgname, 'definition', pg_get_triggerdef(tg.oid)) ORDER BY cl.relname, tg.tgname), '[]'::jsonb)
        FROM pg_trigger tg JOIN pg_class cl ON cl.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = cl.relnamespace WHERE NOT tg.tgisinternal AND n.nspname = 'public'),
  'functions', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', p.proname, 'arguments', pg_get_function_identity_arguments(p.oid), 'body_md5', md5(p.prosrc)) ORDER BY p.proname, pg_get_function_identity_arguments(p.oid)), '[]'::jsonb)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'),
  'views', (SELECT coalesce(jsonb_agg(jsonb_build_object('name', viewname, 'definition_md5', md5(definition)) ORDER BY viewname), '[]'::jsonb) FROM pg_views WHERE schemaname = 'public'),
  'materialized_views', (SELECT coalesce(jsonb_agg(matviewname ORDER BY matviewname), '[]'::jsonb) FROM pg_matviews WHERE schemaname = 'public'),
  'extensions', (SELECT coalesce(jsonb_agg(extname ORDER BY extname), '[]'::jsonb) FROM pg_extension),
  'enums', (SELECT coalesce(jsonb_agg(jsonb_build_object('type', t.typname, 'labels', (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)) ORDER BY t.typname), '[]'::jsonb)
        FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e' AND n.nspname = 'public'),
  'schemas', (SELECT coalesce(jsonb_agg(nspname ORDER BY nspname), '[]'::jsonb) FROM pg_namespace WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'),
  'migration_history_tables', (SELECT coalesce(jsonb_agg(table_name ORDER BY table_name), '[]'::jsonb) FROM information_schema.tables WHERE table_schema = 'public' AND (table_name ILIKE '%migration%' OR table_name ILIKE '%schema_version%'))
)) AS schema_snapshot;
ROLLBACK;
