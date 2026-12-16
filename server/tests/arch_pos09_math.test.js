'use strict';
// ARCH-POS-01 (POS-9): the arithmetic of returns and refunds, without a database. Every figure is invented.
//   node --test server/tests/arch_pos09_math.test.js
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { splitLine, refundTax, roundDiv } = require('../sales/returns');

// A small deterministic generator, so a failure can be repeated.
const random = (seed) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

describe('POS-9: returning part of a line', () => {
  it('rounds half up, and the last piece takes the rest, so the parts are exactly the whole', () => {
    // 3 pieces for 94.99 after a 5.00 discount, with 6.65 tax: 3166 + 3167 + 3166 and 222 + 222 + 221 cents.
    const line = { quantity: 3, net: 9499, tax: 665, done: { qty: 0, goods: 0, tax: 0 } };
    const one = splitLine(line, { quantity: 1 });
    assert.deepEqual(one, { quantity: 1, goods: 3166, tax: 222 });
    const two = splitLine({ ...line, done: { qty: 1, goods: 3166, tax: 222 } }, { quantity: 1 });
    assert.deepEqual(two, { quantity: 1, goods: 3167, tax: 222 });
    const last = splitLine({ ...line, done: { qty: 2, goods: 6333, tax: 444 } }, { quantity: 1 });
    assert.deepEqual(last, { quantity: 1, goods: 3166, tax: 221 });
    assert.equal(one.goods + two.goods + last.goods, 9499);
    assert.equal(one.tax + two.tax + last.tax, 665);
  });

  it('refuses more than is left, nothing, and an allowance larger than the price left', () => {
    const line = { quantity: 2, net: 1000, tax: 70, done: { qty: 1, goods: 500, tax: 35 } };
    assert.throws(() => splitLine(line, { quantity: 2 }), (e) => e.code === 'RETURN_TOO_MANY');
    assert.throws(() => splitLine({ ...line, done: { qty: 2, goods: 1000, tax: 70 } }, { quantity: 1 }), (e) => e.code === 'ALREADY_RETURNED');
    assert.throws(() => splitLine(line, { amount: 501 }), (e) => e.code === 'ALLOWANCE_TOO_LARGE');
    assert.throws(() => splitLine({ ...line, done: { qty: 1, goods: 1000, tax: 70 } }, { amount: 1 }), (e) => e.code === 'NOTHING_LEFT');
    assert.deepEqual(splitLine(line, { amount: 500 }), { quantity: 0, goods: 500, tax: 35 });
  });

  it('for a thousand random lines, any way of returning them gives back exactly the price and the tax charged', () => {
    const next = random(20261215);
    for (let n = 0; n < 1000; n++) {
      const quantity = 1 + Math.floor(next() * 12);
      const net = Math.floor(next() * 500000);
      const tax = Math.floor(next() * net * 0.2);
      const done = { qty: 0, goods: 0, tax: 0 };
      while (done.qty < quantity || (done.goods < net && next() < 0.5)) {
        const left = quantity - done.qty;
        const allowance = (left === 0 || next() < 0.2) && net - done.goods > 0;
        const ask = allowance ? { amount: 1 + Math.floor(next() * (net - done.goods)) } : { quantity: 1 + Math.floor(next() * left) };
        const got = splitLine({ quantity, net, tax, done }, ask);
        assert.ok(got.goods >= 0 && got.tax >= 0 && got.tax <= got.goods + got.tax);
        done.qty += got.quantity; done.goods += got.goods; done.tax += got.tax;
        assert.ok(done.goods <= net && done.tax <= tax, 'never more than was charged');
        if (done.qty === quantity && done.goods === net) break;
        if (left === 0) break;
      }
      assert.equal(done.qty, quantity);
      assert.equal(done.goods, net, 'all of the price');
      assert.equal(done.tax, tax, 'all of the tax');
    }
  });
});

describe('POS-9: the tax inside a refund', () => {
  it('is proportional, never more than the money or the goods left, and the last refund takes the rest', () => {
    // 107.00 owed, 7.00 of it tax; refunded in three transfers.
    let back = 0; let taxPaid = 0;
    const pay = (amount) => { const t = refundTax({ amount, due: 10700, back, tax: 700, taxPaid }); back += amount; taxPaid += t; return t; };
    assert.equal(pay(5000), 327);
    assert.equal(pay(3000), 196);
    assert.equal(pay(2700), 177);
    assert.equal(back, 10700);
    assert.equal(taxPaid, 700);
  });

  it('refuses a refund of nothing or of more than is owed', () => {
    assert.throws(() => refundTax({ amount: 0, due: 100, back: 0, tax: 7, taxPaid: 0 }));
    assert.throws(() => refundTax({ amount: 101, due: 100, back: 0, tax: 7, taxPaid: 0 }));
    assert.throws(() => refundTax({ amount: 60, due: 100, back: 50, tax: 7, taxPaid: 3 }));
  });

  it('for a thousand random sets of returns and refunds, the tax refunded is exactly the tax charged, never ahead of the money', () => {
    const next = random(77);
    for (let n = 0; n < 1000; n++) {
      let due = 0; let tax = 0; let back = 0; let taxPaid = 0;
      for (let step = 0; step < 8; step++) {
        if (next() < 0.35 || due === back) { // another return is recorded
          const goods = Math.floor(next() * 20000); const t = Math.floor(next() * goods * 0.2);
          due += goods + t; tax += t;
        }
        if (due === back) continue;
        const amount = next() < 0.3 ? due - back : 1 + Math.floor(next() * (due - back));
        const t = refundTax({ amount, due, back, tax, taxPaid });
        assert.ok(t >= 0 && t <= amount, 'tax within the money');
        assert.ok(t <= tax - taxPaid, 'never more tax than is left');
        assert.ok(amount - t <= (due - tax) - (back - taxPaid), 'never more goods than are left');
        back += amount; taxPaid += t;
      }
      if (back === due) assert.equal(taxPaid, tax, 'when everything is refunded, so is all of the tax');
    }
  });

  it('roundDiv rounds half up', () => {
    assert.deepEqual([roundDiv(1, 2), roundDiv(1, 3), roundDiv(2, 3), roundDiv(5, 10), roundDiv(0, 7)], [1, 0, 1, 1, 0]);
  });
});
