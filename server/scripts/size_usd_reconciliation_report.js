'use strict';
// READ-ONLY report for decision D2-M: legacy artwork sizes (no persisted USD price) with the USD price customers see
// today and the price the approved tiers would give. It changes nothing: the whole run is one READ ONLY transaction.
//
//   cd server
//   node scripts/size_usd_reconciliation_report.js            (uses DATABASE_URL from server/.env)
//
// Use it to prepare the owner-approved, controlled repricing described in
// docs/inventory-operations/ARCH-INV-10-gate3a-audit-and-fix-plan.md (section 10). It never writes.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool } = require('pg');
const { calculateUsdPrice, calculateLegacyUsdPrice } = require('../priceUtils');

(async () => {
  if (!process.env.DATABASE_URL) { console.error('DATABASE_URL is not set.'); process.exit(2); }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const settings = Object.fromEntries((await client.query('SELECT key, value FROM pricing_settings')).rows.map(r => [r.key, r.value]));
    const fx = parseFloat(settings.fx_rate || 83);
    const multiplier = parseFloat(settings.usd_multiplier || 1.75);
    const hasCol = (await client.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'artwork_sizes' AND column_name = 'price_usd'`)).rows.length > 0;
    const rows = (await client.query(
      `SELECT s.id AS size_id, s.artwork_id, a.title, a.show_on_website, a.status, s.size_label, s.price,
              a.fx_rate_used, a.multiplier_used${hasCol ? ', s.price_usd' : ''}
         FROM artwork_sizes s JOIN artworks a ON a.id = s.artwork_id
        ORDER BY a.title, s.price`)).rows;
    const legacy = rows.filter(r => !hasCol || r.price_usd === null);
    console.log(`Current settings: FX ${fx}, multiplier ${multiplier}. Column artwork_sizes.price_usd present: ${hasCol}.`);
    console.log(`Sizes: ${rows.length} total, ${legacy.length} legacy (no persisted USD), ${rows.length - legacy.length} persisted.\n`);
    console.log('size_id | artwork | size | INR | published USD (legacy) | tiered USD (current settings) | change | public');
    for (const r of legacy) {
      const artFx = r.fx_rate_used ? parseFloat(r.fx_rate_used) : fx;
      const artMult = r.multiplier_used ? parseFloat(r.multiplier_used) : multiplier;
      const published = calculateLegacyUsdPrice(r.price, artFx, artMult);
      const tiered = calculateUsdPrice(r.price, fx, multiplier);
      const delta = tiered - published;
      const pct = published ? ((delta / published) * 100).toFixed(1) + '%' : 'n/a';
      console.log([r.size_id, `${r.title} (${r.artwork_id})`, r.size_label, Number(r.price), published, tiered,
        `${delta >= 0 ? '+' : ''}${delta.toFixed(2)} (${pct})`, r.show_on_website ? 'public' : 'hidden'].join(' | '));
    }
    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
})().catch((e) => { console.error('Report failed:', e.message); process.exit(1); });
