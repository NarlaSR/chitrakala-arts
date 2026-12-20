'use strict';
// ARCH-POS-01 (POS-1, POS-6) on the screens: a staff sign-in (to the sales screen) and the refusal to delete an artwork with history.
// Disposable environment only (it creates and removes its own account and artwork).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch, newPage, goto, shot, layoutHealth } = require('../lib/browser');
const { connect, requireDisposable } = require('../lib/db');

const bcrypt = require(path.join(__dirname, '..', '..', 'server', 'node_modules', 'bcryptjs'));
const STAFF = { username: 'e2e-pos-staff', password: `e2e-staff-${process.pid}-${Date.now()}` };
const ARTWORK = { id: 'e2e-pos1-history', title: 'POS1 synthetic artwork with history' };

describe('POS-1 screens', () => {
  let browser; let pool;
  before(async () => {
    requireDisposable();
    pool = connect();
    await pool.query('DELETE FROM users WHERE username = $1', [STAFF.username]);
    await pool.query("INSERT INTO users (id, username, password, role) VALUES ('e2e-pos-staff', $1, $2, 'staff')",
      [STAFF.username, await bcrypt.hash(STAFF.password, 10)]);
    await pool.query('INSERT INTO artworks (id, title, category, price, show_on_website) VALUES ($1, $2, $3, 100, false)',
      [ARTWORK.id, ARTWORK.title, 'paintings']);
    await pool.query("INSERT INTO physical_inventory (artwork_id, status) VALUES ($1, 'AVAILABLE')", [ARTWORK.id]);
    browser = await launch();
  });
  after(async () => {
    if (browser) await browser.close();
    if (pool) {
      await pool.query('DELETE FROM physical_inventory WHERE artwork_id = $1', [ARTWORK.id]);
      await pool.query('DELETE FROM artworks WHERE id = $1', [ARTWORK.id]);
      await pool.query('DELETE FROM users WHERE username = $1', [STAFF.username]);
      await pool.end();
    }
  });

  for (const [name, width] of [['desktop', 1280], ['phone', 390]]) {
    it(`a staff sign-in opens the sales screen, not administration (${name})`, async () => {
      const { page, context, blockedRequests } = await newPage(browser, { width, height: 850 });
      try {
        await goto(page, '/ckk-secure-admin');
        await page.fill('#username', STAFF.username);
        await page.fill('#password', STAFF.password);
        await page.click('button[type=submit]');
        await page.getByRole('heading', { name: 'New sale' }).waitFor();
        assert.match(page.url(), /\/ckk-secure-admin\/pos$/);
        assert.equal(await page.getByRole('link', { name: 'Dashboard' }).count(), 0);
        await goto(page, '/ckk-secure-admin/dashboard');
        await page.waitForURL('**/ckk-secure-admin/pos');
        await shot(page, 'POS1', `staff-sign-in-${name}`);
        const health = await layoutHealth(page);
        assert.equal(health.horizontalOverflow, false);
        assert.deepEqual(blockedRequests, []);
      } finally { await context.close(); }
    });
  }

  it('deleting an artwork with history shows why it cannot be deleted, and the artwork stays', async () => {
    const { page, context } = await newPage(browser, { width: 1280, admin: true });
    try {
      const messages = [];
      page.on('dialog', (d) => { messages.push(d.message()); d.accept(); });
      await goto(page, '/ckk-secure-admin/dashboard');
      const row = page.locator('tr', { hasText: ARTWORK.title }).first();
      await row.locator('.btn-delete').click();
      await page.waitForTimeout(1500);
      assert.equal(messages.length, 2, messages.join(' | '));
      assert.match(messages[1], /has history \(1 inventory unit\) and cannot be deleted.*Show on Website/);
      assert.equal((await pool.query('SELECT 1 FROM artworks WHERE id = $1', [ARTWORK.id])).rows.length, 1);
      assert.ok(await row.isVisible());
      await shot(page, 'POS1', 'delete-refused-dashboard');
    } finally { await context.close(); }
  });
});
