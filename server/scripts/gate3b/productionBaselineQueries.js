'use strict';
// Read-only baseline queries shared by run_production_backup.js (capture) and scripts/production/run_inv11_production.js (compare).
const fs = require('node:fs');
const path = require('node:path');

const body = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').split('\n').filter((l) => !/^\s*--/.test(l) && !/^\s*\\echo/.test(l) && !/^\s*(BEGIN READ ONLY|ROLLBACK);\s*$/i.test(l)).join('\n').trim().replace(/;\s*$/, '');
const EXTRA = {
  categories: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from categories x",
  settings: "select count(*)::int n, md5(coalesce(string_agg((to_jsonb(x) - 'logo_data')::text || coalesce(md5(to_jsonb(x)->>'logo_data'), ''), E'\\n' order by (to_jsonb(x) - 'logo_data')::text), '')) h from settings x",
  app_settings: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from app_settings x",
  users: "select count(*)::int n, md5(coalesce(string_agg(to_jsonb(x)::text, E'\\n' order by to_jsonb(x)::text), '')) h from users x",
  image_storage_references: "select count(*) filter (where image_data is not null) stored_in_database, count(*) filter (where image like '/api/images/%') api_path, count(*) filter (where image like 'http%') absolute_url, count(*) filter (where image like '%/uploads/%') filesystem_uploads_path, count(*) filter (where image is null or image = '') empty from artworks",
  sequences: "select sequencename, last_value from pg_sequences where schemaname = 'public' order by 1",
  identity_corroboration: "select (select story_image from about where id = 1) like '%chitrakalaarts-production%' as about_image_is_production_host, (select count(*) from shipments where reference_number like 'STAG-%')::int as staging_test_shipments, (select count(*) from order_requests)::int as order_requests, (select count(*) from artworks)::int as artworks",
};

module.exports = { body, EXTRA };
