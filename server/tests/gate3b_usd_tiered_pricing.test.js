'use strict';
// Approved decision D2 (revised 2026-11-28): tiered psychological USD pricing. Pure unit tests (no database).
// Run: node --test server/tests/gate3b_usd_tiered_pricing.test.js
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  tieredUsdPrice, calculateUsdPrice, calculateLegacyUsdPrice, rawUsdValue, isInrPriceUnchanged,
} = require('../priceUtils');

describe('D2 tiered USD price — tier rules', () => {
  it('below $100: next price ending in .99', () => {
    const cases = [[0.01, 0.99], [0.5, 0.99], [0.99, 0.99], [1, 1.99], [44.3, 44.99], [44.99, 44.99], [45, 45.99], [79, 79.99], [79.99, 79.99], [99, 99.99], [99.99, 99.99]];
    for (const [raw, want] of cases) assert.equal(tieredUsdPrice(raw), want, `raw ${raw}`);
  });

  it('$100-$499: next whole dollar ending in 9', () => {
    const cases = [[100, 109], [108.5, 109], [109, 109], [109.01, 119], [140, 149], [149, 149], [149.01, 159], [240.2, 249], [395, 399], [399, 399], [498, 499], [499, 499]];
    for (const [raw, want] of cases) assert.equal(tieredUsdPrice(raw), want, `raw ${raw}`);
  });

  it('$500 and above: next multiple of $50', () => {
    const cases = [[500, 500], [500.01, 550], [549.5, 550], [550, 550], [551, 600], [749, 750], [1210, 1250], [1250, 1250], [1250.5, 1300], [10000, 10000]];
    for (const [raw, want] of cases) assert.equal(tieredUsdPrice(raw), want, `raw ${raw}`);
  });

  it('boundary at $100: no decrease, no jump beyond the tier step', () => {
    assert.equal(tieredUsdPrice(99.98), 99.99);
    assert.equal(tieredUsdPrice(99.99), 99.99);
    assert.equal(tieredUsdPrice(99.994), 99.99);   // rounds to cents first: 99.99
    assert.equal(tieredUsdPrice(99.995), 109);     // cents round to 100.00 -> tier 2 (never 100.99)
    assert.equal(tieredUsdPrice(100), 109);
    assert.equal(tieredUsdPrice(100.01), 109);
    assert.ok(109 - 99.99 <= 10, 'the largest step at the boundary is under $10');
  });

  it('boundary at $500: no decrease, no jump beyond one increment', () => {
    assert.equal(tieredUsdPrice(498.99), 499);
    assert.equal(tieredUsdPrice(499), 499);
    assert.equal(tieredUsdPrice(499.01), 500);     // would be 509 in tier 2: hands over to tier 3
    assert.equal(tieredUsdPrice(499.9), 500);
    assert.equal(tieredUsdPrice(500), 500);
    assert.equal(tieredUsdPrice(500.01), 550);
  });

  it('never rounds below the calculated USD value, and is monotonic (checked for every cent up to $3,000)', () => {
    let prev = 0;
    for (let cents = 1; cents <= 300000; cents++) {
      const raw = cents / 100;
      const price = tieredUsdPrice(raw);
      assert.ok(price >= raw - 1e-9, `price ${price} is below the calculated ${raw}`);
      assert.ok(price >= prev, `price decreased at ${raw}: ${prev} -> ${price}`);
      prev = price;
    }
  });

  it('every output has the approved shape for its tier', () => {
    for (let cents = 1; cents <= 300000; cents += 7) {
      const price = tieredUsdPrice(cents / 100);
      if (price < 100) assert.equal(Math.round(price * 100) % 100, 99, `${price} must end in .99`);
      else if (price < 500) { assert.ok(Number.isInteger(price) && price % 10 === 9, `${price} must be a whole dollar ending in 9`); }
      else assert.ok(Number.isInteger(price) && price % 50 === 0, `${price} must be a multiple of 50`);
    }
  });

  it('jumps stay modest: at most $10 below $500 and at most $50 from $500 up', () => {
    let worst = 0;
    for (let cents = 100; cents <= 300000; cents++) {
      const raw = cents / 100;
      const jump = tieredUsdPrice(raw) - raw;
      worst = Math.max(worst, jump);
      assert.ok(jump <= (raw < 500 ? 10 : 50) + 1e-9, `jump ${jump} at ${raw}`);
    }
    assert.ok(worst <= 50);
  });

  it('invalid input gives 0 (same contract as before)', () => {
    for (const bad of [0, -5, NaN, Infinity, undefined, null]) assert.equal(tieredUsdPrice(bad), 0);
    assert.equal(calculateUsdPrice(0, 90, 2), 0);
    assert.equal(calculateUsdPrice(1000, 0, 2), 0);
    assert.equal(calculateUsdPrice(1000, 90, 0), 0);
  });
});

describe('D2 calculateUsdPrice and the legacy derivation', () => {
  it('calculateUsdPrice = tiered(INR / FX x multiplier), using the settings in the dev database (92.4 / 2.25)', () => {
    // 2,000 INR -> 48.70 -> 48.99 ; 4,000 -> 97.40 -> 97.99 ; 8,300 -> 202.1 -> 209 ; 25,000 -> 608.8 -> 650
    assert.equal(calculateUsdPrice(2000, 92.4, 2.25), 48.99);
    assert.equal(calculateUsdPrice(4000, 92.4, 2.25), 97.99);
    assert.equal(calculateUsdPrice(8300, 92.4, 2.25), 209);
    assert.equal(calculateUsdPrice(25000, 92.4, 2.25), 650);
    assert.equal(rawUsdValue(2000, 92.4, 2.25) > 48 && rawUsdValue(2000, 92.4, 2.25) < 49, true);
  });

  it('the legacy whole-dollar derivation is unchanged, so derived size prices do not move', () => {
    assert.equal(calculateLegacyUsdPrice(2000, 92.4, 2.25), 49);
    assert.equal(calculateLegacyUsdPrice(8300, 92.4, 2.25), 202);
    assert.equal(calculateLegacyUsdPrice(0, 92.4, 2.25), 0);
    assert.equal(calculateLegacyUsdPrice(10000, 83, 1.75), Math.round(10000 / 83 * 1.75));
  });

  it('an unchanged INR price keeps the stored USD (rule preserved from Gate 3A W4.9)', () => {
    assert.equal(isInrPriceUnchanged({ price_inr: '2000.00', price_usd: '49.00' }, 2000), true);
    assert.equal(isInrPriceUnchanged({ price_inr: '2000.00', price_usd: '49.00' }, 2100), false);
  });
});
