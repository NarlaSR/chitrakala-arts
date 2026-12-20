// ARCH-POS-01 (POS-8): what the conversion screen suggests for a website request. The server checks the choice.
import { suggestPlan, countItem, priceOfItem } from '../pages/pos/requestPlan';

const item = (extra) => ({
  item_id: 1, quantity: 1, quoted_price: '100.00', reserved_unit: null, available_units: [], made_to_order_allowed: false, ...extra,
});

describe('suggested pieces for a website request', () => {
  it('takes the reserved piece first, then stock, and leaves a shortage for the seller to decide', () => {
    const asked = item({ quantity: 3, reserved_unit: { id: 5, usable: true }, available_units: [6] });
    const plan = suggestPlan([asked])[1];
    expect(plan).toMatchObject({ reserved: true, units: [6], madeToOrder: '0', leaveOut: false });
    expect(countItem(asked, plan)).toEqual({ madeToOrder: 0, sold: 2, notSold: 1 });
  });

  it('never suggests one piece for two items, nor a reservation that is broken', () => {
    const plan = suggestPlan([item({ available_units: [6, 7] }), item({ item_id: 2, available_units: [6, 7], reserved_unit: { id: 9, usable: false } })]);
    expect([plan[1].units, plan[2].units, plan[2].reserved]).toEqual([[6], [7], false]);
  });

  it('makes a made-to-order request to order rather than taking stock the customer did not ask for', () => {
    const asked = item({ quantity: 2, made_to_order_allowed: true, available_units: [6] });
    const plan = suggestPlan([asked])[1];
    expect(plan).toMatchObject({ units: [], madeToOrder: '2' });
    expect(countItem(asked, plan).notSold).toBe(0);
  });

  it('charges the quote where there is one, and otherwise only what was typed', () => {
    expect(priceOfItem(item(), { price: '1' })).toBe('100.00');
    expect(priceOfItem(item({ quoted_price: null }), { price: '' })).toBe('');
  });
});

describe('what is left out is a decision, not a default', () => {
  it('starts every choice with no reason and no release-or-keep decision, and nothing left out', () => {
    const plan = suggestPlan([item({ quantity: 2, available_units: [6] }), item({ item_id: 2, quantity: 1, reserved_unit: { id: 9, usable: true } })]);
    for (const choice of Object.values(plan)) expect(choice).toMatchObject({ leaveOut: false, reason: '', decision: '' });
    expect(countItem(item({ quantity: 2 }), plan[1])).toMatchObject({ notSold: 1 });
  });
});
