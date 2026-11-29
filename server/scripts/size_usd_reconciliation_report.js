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
    console.log('size_id | artwork | size | INR | published USD (legacy) | tiered, SAME settings as published (rounding effect only) | tiered, CURRENT settings | change vs published | public');
    const stats = [];
    for (const r of legacy) {
      const artFx = r.fx_rate_used ? parseFloat(r.fx_rate_used) : fx;
      const artMult = r.multiplier_used ? parseFloat(r.multiplier_used) : multiplier;
      const published = calculateLegacyUsdPrice(r.price, artFx, artMult);
      const tiered = calculateUsdPrice(r.price, fx, multiplier);                 // current settings
      const tieredSame = calculateUsdPrice(r.price, artFx, artMult);              // the settings the artwork was priced with
      const delta = tiered - published;
      const pct = published ? (delta / published) * 100 : null;
      stats.push({ delta, pct, published, tiered, isPublic: !!r.show_on_website, deltaSame: tieredSame - published, pctSame: published ? ((tieredSame - published) / published) * 100 : null });
      console.log([r.size_id, `${r.title} (${r.artwork_id})`, r.size_label, Number(r.price), published, tieredSame, tiered,
        `${delta >= 0 ? '+' : ''}${delta.toFixed(2)} (${pct === null ? 'n/a' : pct.toFixed(1) + '%'})`, r.show_on_website ? 'public' : 'hidden'].join(' | '));
    }

    // Summary (nothing here is applied anywhere).
    const eps = 0.005;
    const up = stats.filter(s => s.delta > eps); const down = stats.filter(s => s.delta < -eps); const same = stats.length - up.length - down.length;
    const pcts = stats.map(s => s.pct).filter(p => p !== null);
    const fmt = (n) => (n === undefined || n === null ? 'n/a' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}`);
    console.log('\n=== SUMMARY (proposed changes are NOT applied) ===');
    console.log(`Legacy sizes affected: ${legacy.length} (${stats.filter(s => s.isPublic).length} on public artworks, ${stats.filter(s => !s.isPublic).length} hidden)`);
    console.log(`Would increase: ${up.length} | would decrease: ${down.length} | unchanged: ${same}`);
    if (stats.length) {
      const deltas = stats.map(s => s.delta);
      console.log(`Change in USD: smallest ${fmt(Math.min(...deltas))}, largest ${fmt(Math.max(...deltas))}, average ${fmt(deltas.reduce((a, b) => a + b, 0) / deltas.length)}`);
      if (pcts.length) console.log(`Change in percent: smallest ${Math.min(...pcts).toFixed(1)}%, largest ${Math.max(...pcts).toFixed(1)}%, average ${(pcts.reduce((a, b) => a + b, 0) / pcts.length).toFixed(1)}%`);
      const bands = { 'under $100': stats.filter(s => s.tiered < 100), '$100-$499': stats.filter(s => s.tiered >= 100 && s.tiered < 500), '$500 and above': stats.filter(s => s.tiered >= 500) };
      for (const [name, list] of Object.entries(bands)) console.log(`  tiered price ${name}: ${list.length} size(s)`);
      console.log(`Changes of 5% or more (review individually): ${stats.filter(s => s.pct !== null && Math.abs(s.pct) >= 5).length}`);

      // Separate the two effects: tier rounding alone vs re-basing to today's FX/multiplier.
      const same = stats.map(s => s.deltaSame); const pctSame = stats.map(s => s.pctSame).filter(p => p !== null);
      console.log('');
      console.log('--- Effect of the TIER ROUNDING alone (artwork priced with its own FX/multiplier) ---');
      console.log(`Would increase: ${stats.filter(s => s.deltaSame > eps).length} | decrease: ${stats.filter(s => s.deltaSame < -eps).length} | unchanged: ${stats.filter(s => Math.abs(s.deltaSame) <= eps).length}`);
      console.log(`Change in USD: smallest ${fmt(Math.min(...same))}, largest ${fmt(Math.max(...same))}; percent: smallest ${Math.min(...pctSame).toFixed(1)}%, largest ${Math.max(...pctSame).toFixed(1)}%`);
      const rebased = stats.filter(s => s.pct !== null && s.pctSame !== null && Math.abs(s.pct - s.pctSame) >= 5).length;
      console.log(`--- Effect of re-basing to the CURRENT FX/multiplier: ${rebased} size(s) differ by 5 points or more from the rounding-only result ---`);
    }
    await client.query('ROLLBACK');
  } finally {
    client.release();
    await pool.end();
  }
})().catch((e) => { console.error('Report failed:', e.message); process.exit(1); });
