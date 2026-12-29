'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { FRONT, EVIDENCE, adminLogin, isAllowedUrl, backendAddressFor } = require('./env');

// The browser already installed on the machine (no download): Windows Chrome/Edge, or Chrome/Chromium on Linux (GitHub's
// Ubuntu runners have Google Chrome at /usr/bin/google-chrome). CHROME_PATH wins.
const CANDIDATES = {
  win32: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
};
const CHROME = process.env.CHROME_PATH || (CANDIDATES[process.platform] || []).find((p) => fs.existsSync(p));

async function launch() {
  if (!CHROME) throw new Error('No Chrome/Edge/Chromium found: set CHROME_PATH');
  return chromium.launch({ executablePath: CHROME, headless: true });
}

/**
 * Public prices follow the country the site is accessed from. Locally there is no website host to report it, so the
 * development server (src/setupProxy.js) takes it from this cookie. country: null is a visitor whose country cannot be
 * established.
 */
async function setNetwork(context, country) {
  await context.clearCookies({ name: 'ck_sim_country' });
  if (country) await context.addCookies([{ name: 'ck_sim_country', value: country, url: FRONT }]);
}

/**
 * A fresh browser context at a viewport; optionally signed in as the throwaway admin (token injected, no UI login),
 * connecting from "country" (the United States unless the test says otherwise).
 */
async function newPage(browser, { width = 1440, height = 900, admin = false, country = 'US', timezoneId = undefined } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true, ...(timezoneId ? { timezoneId } : {}) });
  const consoleErrors = []; const failedRequests = []; const blockedRequests = [];
  // Network allowlist (ARCH-CICD-01 Phase 3): anything that is not loopback is aborted before it leaves the machine and
  // reported (it also appears in failedRequests, which the tests check).
  await context.route('**/*', (route) => {
    const url = route.request().url();
    const direct = backendAddressFor(url); // the frontend's own /api/ and /uploads/ requests: to the backend under test
    if (direct && isAllowedUrl(direct)) return route.continue({ url: direct });
    if (isAllowedUrl(url)) return route.continue();
    blockedRequests.push(url.split('?')[0].slice(0, 160));
    return route.abort('blockedbyclient');
  });
  if (admin) {
    const { token, user } = await adminLogin();
    await context.addInitScript(([t, u]) => { localStorage.setItem('authToken', t); localStorage.setItem('user', u); }, [token, JSON.stringify(user)]);
  }
  await setNetwork(context, country);
  const page = await context.newPage();
  // A failed resource load names its path, so a report says which request failed. The text the tests filter on is
  // otherwise unchanged; a path containing "favicon" is not appended, so no existing filter matches more than before.
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    let where = '';
    if (/^Failed to load resource/.test(m.text()) && m.location() && m.location().url) {
      let p = '?'; try { p = new URL(m.location().url).pathname; } catch { /* keep ? */ }
      if (!/favicon/i.test(p)) where = ` [${p}]`;
    }
    consoleErrors.push(m.text() + where);
  });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  page.on('requestfailed', (r) => failedRequests.push(`${r.method()} ${r.url()} ${r.failure() && r.failure().errorText}`));
  return { page, context, consoleErrors, failedRequests, blockedRequests };
}

const goto = async (page, route) => {
  await page.goto(FRONT + route, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(400);
};

/** Opens the request list and waits until its prices have been checked for this connection. */
async function openRequestList(page) {
  await page.locator('.request-cart-btn:visible').first().click();
  await page.waitForSelector('.request-cart-modal');
  await page.waitForFunction(() => !document.querySelector('.request-cart-modal')?.textContent.includes('Checking price'));
}

/** Waits for the request confirmation and until it has checked the prices for this connection. */
async function waitForConfirmation(page) {
  await page.waitForURL(/request-confirmation/, { timeout: 15000 });
  await page.waitForFunction(() => {
    const main = document.querySelector('.request-confirmation-page');
    return main && !main.textContent.includes('Checking price');
  });
}

async function shot(page, group, name) {
  const dir = path.join(EVIDENCE, group);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

/**
 * Layout health of the page as rendered (used by the responsive tests): never a pass just because a screenshot exists.
 *  - horizontalOverflow: the document is wider than the viewport
 *  - headerOverlap: the fixed header covers the start of the page content
 *  - brokenImages: <img> that failed to load or have zero size
 *  - overflowingElements: visible elements whose right edge is beyond the viewport (first few)
 */
async function layoutHealth(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out = { viewport: vw, horizontalOverflow: document.documentElement.scrollWidth > vw + 1, scrollWidth: document.documentElement.scrollWidth };
    const header = document.querySelector('header');
    const main = document.querySelector('main, .main-content, .admin-header, [class^="admin-"]');
    if (header) {
      const hb = header.getBoundingClientRect();
      const style = getComputedStyle(header);
      out.header = { height: Math.round(hb.height), position: style.position };
      const firstContent = [...document.querySelectorAll('.main-content > *, .main-content h1, .main-content h2')].find((e) => e.getBoundingClientRect().height > 0);
      if (firstContent && style.position === 'fixed') out.headerOverlap = Math.round(hb.bottom - firstContent.getBoundingClientRect().top);
    }
    out.brokenImages = [...document.images].filter((i) => i.complete && (i.naturalWidth === 0) && i.getBoundingClientRect().width > 0).map((i) => i.src.slice(0, 120));
    out.overflowingElements = [...document.querySelectorAll('body *')].filter((e) => {
      const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
      return r.width > 0 && r.right > vw + 2 && s.visibility !== 'hidden' && s.display !== 'none' && !e.closest('.pi-table-wrap,.asd-table-wrap,.or-table-wrap,.imv-table-wrap,table,[class*="table-wrap"],[class*="scroll"]');
    }).slice(0, 5).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 40)} right=${Math.round(e.getBoundingClientRect().right)}`);
    return out;
  });
}

module.exports = { launch, newPage, setNetwork, goto, openRequestList, waitForConfirmation, shot, layoutHealth };
