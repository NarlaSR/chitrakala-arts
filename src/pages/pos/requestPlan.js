// ARCH-POS-01 (POS-8): how the pieces of a website request are given. The screen suggests; the server checks.

// Reserved piece first, then stock, then made to order. A made-to-order request is not filled from stock by itself: the
// customer may be waiting for a new piece, and stock stays for others unless the seller chooses it.
export function suggestPlan(items) {
  const taken = new Set();
  const plan = {};
  for (const item of items) {
    const reserved = !!(item.reserved_unit && item.reserved_unit.usable);
    let left = item.quantity - (reserved ? 1 : 0);
    const units = [];
    if (!item.made_to_order_allowed) {
      for (const id of item.available_units) {
        if (units.length >= left) break;
        if (!taken.has(id)) { units.push(id); taken.add(id); }
      }
    }
    left -= units.length;
    plan[item.item_id] = {
      reserved, units, madeToOrder: item.made_to_order_allowed && left > 0 ? String(left) : '0',
      leaveOut: false, reason: '', decision: '', price: '', discount: '', discountReason: '',
    };
  }
  return plan;
}

export function countItem(item, choice) {
  const madeToOrder = Math.max(Number(choice.madeToOrder) || 0, 0);
  const sold = (choice.reserved ? 1 : 0) + choice.units.length + madeToOrder;
  return { madeToOrder, sold, notSold: item.quantity - sold };
}

export const priceOfItem = (item, choice) => (item.quoted_price !== null ? item.quoted_price : choice.price);
