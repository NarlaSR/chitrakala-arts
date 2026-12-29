// ARCH-INV-10 Gate 3A remediation — frontend unit tests for the pure helpers behind the fixed screens.
// Run (from the repo root): npx react-scripts test --watchAll=false
import {
  INTERNATIONAL_MARKUP, getLinePriceLabel, getCartItemPriceLabel, getSnapshotPriceLabel,
  calculateUsdPrice, isInrPriceUnchanged, previewUsdForSave,
} from '../utils/priceUtils';
import {
  FALLBACK_TRANSITIONS, getShipmentStatusOptions, getNextShipmentStatuses, isTerminalShipment,
} from '../utils/shipmentStatus';
import { PI_TRANSITIONS, getPiTransitions } from '../utils/physicalInventoryTransitions';
import { isTerminalOrderStatus, getEditableOrderStatusOptions, terminalOrderMessage } from '../utils/orderStatus';
import { getNoCandidatesMessage, isMadeToOrderItem } from '../utils/reservationMessages';

test('a line whose artwork was deleted says so instead of blaming a missing size', () => {
  const m = getNoCandidatesMessage({ artwork_id: null, artwork_size_id: null, snapshot_size_label: 'Small' });
  expect(m).toMatch(/no longer in the catalogue/);
  expect(m).not.toMatch(/no size recorded/);
});
import { aboutLoadErrorKind, ABOUT_MESSAGES, hasContactDetails } from '../utils/publicContent';
import {
  isSessionExpiredError, markSessionExpired, consumeSessionExpired, peekSessionExpired, SESSION_EXPIRED_MESSAGE,
} from '../utils/sessionExpiry';
import { PLACEHOLDER_IMAGE, handleImageError } from '../utils/imageFallback';

const fs = require('fs');
const path = require('path');
const serverPrice = require('../../server/priceUtils');
const { SHIPMENT_TRANSITION_MAP } = require('../../server/shipmentTransitions');

describe('currency consistency across the customer journey (supplemental W9/W10 cross-flow)', () => {
  // Gate 3A example: G3R-01 XL = INR 4000 / USD 84, Small = INR 1000 / USD 21
  const xl = { inr: 4000, usd: 84, sized: true };
  const small = { inr: 1000, usd: 21, sized: true };

  // Owner decision 2026-12-27: India is inquiry-only, so no amount and never a rupee amount.
  test('US shows USD, India is asked to contact us, international shows USD with the existing 15% markup', () => {
    expect(getLinePriceLabel(xl, 'US')).toBe('$84.00');
    expect(getLinePriceLabel(xl, 'IN')).toBe('Contact us for pricing');
    expect(getLinePriceLabel(xl, 'DE')).toBe(`$${(84 * INTERNATIONAL_MARKUP).toFixed(2)}`);
    expect(INTERNATIONAL_MARKUP).toBe(1.15);
  });

  test('the cart modal label (display copy of the public price) equals the artwork-page label for every country', () => {
    for (const cc of ['US', 'IN', 'GB']) {
      const cartItem = { artwork_size_id: 7, price_inr: small.inr, price_usd: small.usd };
      expect(getCartItemPriceLabel(cartItem, cc)).toBe(getLinePriceLabel(small, cc));
    }
  });

  test('the confirmation shows the stored snapshot in the customer currency and never recalculates it', () => {
    const line = { artwork_size_id: 7, snapshot_price_inr: '1000.00', snapshot_price_usd: '21.00' };
    const frozen = JSON.stringify(line);
    expect(getSnapshotPriceLabel(line, 'US')).toBe('$21.00');
    expect(getSnapshotPriceLabel(line, 'IN')).toBe('Contact us for pricing');
    expect(getSnapshotPriceLabel(line, 'FR')).toBe('$24.15');
    expect(JSON.stringify(line)).toBe(frozen); // snapshots untouched
  });

  test('a US customer never sees INR (the original defect) and a missing price reads "Price on request"', () => {
    expect(getCartItemPriceLabel({ artwork_size_id: 1, price_inr: 4000, price_usd: 84 }, 'US')).not.toMatch(/₹/);
    expect(getLinePriceLabel({ inr: 4000, usd: null, sized: true }, 'US')).toBe('Price on request');
    expect(getLinePriceLabel({ inr: 4000, usd: 84, sized: true }, 'IN')).toBe('Contact us for pricing');
  });

  test('an artwork without sizes keeps the long-standing getPriceForCountry behaviour', () => {
    expect(getCartItemPriceLabel({ artwork_size_id: null, price_inr: 5000, price_usd: 105 }, 'US')).toBe('$105.00');
    expect(getCartItemPriceLabel({ artwork_size_id: null, price_inr: 5000, price_usd: 105 }, 'IN')).toBe('Contact us for pricing');
  });
});

describe('admin USD preview equals the persisted value (W4.9)', () => {
  test('calculateUsdPrice is the server function (tiered psychological rounding, decision D2 revised 2026-11-28)', () => {
    for (const [inr, fx, m] of [[10000, 83, 1.75], [2100, 83, 1.75], [999, 90, 2], [4000, 83.4, 1.7], [0, 83, 1.75]]) {
      expect(calculateUsdPrice(inr, fx, m)).toBe(serverPrice.calculateUsdPrice(inr, fx, m));
    }
    expect(calculateUsdPrice(2100, 83, 1.75)).toBe(44.99); // 44.30 -> .99 tier
  });

  test('same INR price on an existing artwork previews the STORED USD price', () => {
    const existing = { price_inr: '10000.00', price_usd: '211.00' };
    expect(previewUsdForSave({ existingArtwork: existing, priceInr: '10000', fxRate: 90, multiplier: 2 }))
      .toEqual({ usd: 211, source: 'stored' });
  });

  test('a changed INR price (or a new artwork) previews the calculated value', () => {
    const existing = { price_inr: '10000.00', price_usd: '211.00' };
    expect(previewUsdForSave({ existingArtwork: existing, priceInr: '12000', fxRate: 90, multiplier: 2 }))
      .toEqual({ usd: 269, source: 'calculated' });
    expect(previewUsdForSave({ existingArtwork: null, priceInr: '12000', fxRate: 90, multiplier: 2 }).source).toBe('calculated');
    expect(previewUsdForSave({ existingArtwork: null, priceInr: '', fxRate: 90, multiplier: 2 }).source).toBe('none');
  });

  test('the "unchanged" rule matches the server rule, including legacy rows without a stored USD', () => {
    const cases = [
      [{ price_inr: '10000.00', price_usd: '211.00' }, 10000],
      [{ price_inr: '10000.00', price_usd: '211.00' }, 10000.004],
      [{ price_inr: '10000.00', price_usd: '211.00' }, 10001],
      [{ price_inr: '10000.00', price_usd: null }, 10000],
      [{ price_inr: null, price: '10000.00', price_usd: '211.00' }, 10000],
      [{ price_inr: null, price: null, price_usd: '211.00' }, 10000],
    ];
    for (const [art, inr] of cases) {
      expect(isInrPriceUnchanged(art, inr)).toBe(serverPrice.isInrPriceUnchanged(art, inr));
    }
  });
});

describe('shipment status UI (W5.12 / W5.13)', () => {
  test('the fallback transition table is identical to the server map', () => {
    const server = Object.fromEntries(Object.entries(SHIPMENT_TRANSITION_MAP).map(([k, v]) => [k, [...v]]));
    expect(FALLBACK_TRANSITIONS).toEqual(server);
  });

  test('DELIVERED offers Closed (the original failure) and only that', () => {
    expect(getShipmentStatusOptions({ status: 'DELIVERED' })).toEqual(['DELIVERED', 'CLOSED']);
  });

  test('CLOSED and CANCELLED are terminal: read-only with no next statuses', () => {
    for (const status of ['CLOSED', 'CANCELLED']) {
      expect(isTerminalShipment({ status })).toBe(true);
      expect(getNextShipmentStatuses({ status })).toEqual([]);
    }
    expect(isTerminalShipment({ status: 'DELIVERED' })).toBe(false);
  });

  test('the server-provided list wins over the fallback, and only legal moves are offered', () => {
    expect(getShipmentStatusOptions({ status: 'SHIPPED', allowed_next_statuses: ['IN_TRANSIT'] })).toEqual(['SHIPPED', 'IN_TRANSIT']);
    expect(getShipmentStatusOptions({ status: 'DRAFT' })).toEqual(['DRAFT', 'READY_TO_SHIP', 'SHIPPED', 'CANCELLED']);
    expect(getShipmentStatusOptions(null)).toEqual([]);
  });
});

describe('damaged inventory recovery UI (approved D4)', () => {
  const targets = (pi) => getPiTransitions(pi).map(t => t.status);

  test('a DAMAGED unit is never offered Mark Available', () => {
    expect(targets({ status: 'DAMAGED' })).toEqual(['INSPECTION_REQUIRED', 'ARCHIVED']);
    expect(PI_TRANSITIONS.DAMAGED.some(t => t.status === 'AVAILABLE')).toBe(false);
    expect(getPiTransitions({ status: 'DAMAGED' })[0].label).toBe('Request Re-inspection');
  });

  test('after re-inspection is requested, the inspection becomes a documented Recovery Inspection needing notes', () => {
    const pi = { status: 'INSPECTION_REQUIRED', needs_recovery_inspection: true };
    const inspect = getPiTransitions(pi).find(t => t.status === 'INSPECTED');
    expect(inspect.label).toBe('Record Recovery Inspection');
    expect(inspect.requiresNotes).toBe(true);
    expect(inspect.notesPlaceholder).toMatch(/required/i);
  });

  test('a never-damaged unit keeps the normal flow (no notes needed to inspect)', () => {
    const inspect = getPiTransitions({ status: 'RECEIVED', needs_recovery_inspection: false }).find(t => t.status === 'INSPECTED');
    expect(inspect.label).toBe('Mark Inspected');
    expect(inspect.requiresNotes).toBeUndefined();
    expect(targets({ status: 'INSPECTED' })).toContain('AVAILABLE');
  });

  test('a unit whose latest damage is unanswered is never offered Mark Available, whatever its status', () => {
    expect(targets({ status: 'INSPECTED', needs_recovery_inspection: true })).not.toContain('AVAILABLE');
  });
});

describe('terminal order protection UI (W8.14)', () => {
  test('FULFILLED and CANCELLED are terminal and offer no editable status options', () => {
    for (const s of ['FULFILLED', 'CANCELLED']) {
      expect(isTerminalOrderStatus(s)).toBe(true);
      expect(getEditableOrderStatusOptions(s)).toEqual([]);
      expect(terminalOrderMessage(s)).toMatch(/cannot be changed/i);
    }
    expect(terminalOrderMessage('FULFILLED')).toMatch(/Fulfilled/);
    expect(terminalOrderMessage('CANCELLED')).toMatch(/Cancelled/);
  });

  test('non-terminal orders keep the dropdown, and FULFILLED is only reachable through the Fulfill action', () => {
    for (const s of ['NEW', 'REVIEWING', 'QUOTE_SENT', 'CONFIRMED']) {
      expect(isTerminalOrderStatus(s)).toBe(false);
      const opts = getEditableOrderStatusOptions(s);
      expect(opts).toContain(s);
      expect(opts).not.toContain('FULFILLED');
    }
  });
});

describe('reservation messages', () => {
  test('a line with no size explains the real cause (no size recorded), not just "inventory must be received"', () => {
    expect(getNoCandidatesMessage({ artwork_size_id: null })).toMatch(/no size recorded/i);
  });
  test('a sized line points at units recorded without a size', () => {
    const msg = getNoCandidatesMessage({ artwork_size_id: 5, snapshot_size_label: 'Small' });
    expect(msg).toMatch(/"Small"/);
    expect(msg).toMatch(/without a size/i);
  });
  test('made-to-order lines are recognised (business rules unchanged)', () => {
    expect(isMadeToOrderItem({ snapshot_availability: 'MADE_TO_ORDER' })).toBe(true);
    expect(isMadeToOrderItem({ snapshot_availability: 'IN_STOCK' })).toBe(false);
  });
});

describe('About / Contact graceful handling (W10.6)', () => {
  test('404 means not configured; anything else is unavailable; neither uses the old wording', () => {
    expect(aboutLoadErrorKind({ response: { status: 404 } })).toBe('NOT_CONFIGURED');
    expect(aboutLoadErrorKind({ response: { status: 500 } })).toBe('UNAVAILABLE');
    expect(aboutLoadErrorKind(new Error('Network Error'))).toBe('UNAVAILABLE');
    for (const m of Object.values(ABOUT_MESSAGES)) expect(m).not.toMatch(/Unable to load about page content/);
  });
  test('hasContactDetails is false for an empty configuration and true once any channel is shown', () => {
    expect(hasContactDetails(null)).toBe(false);
    expect(hasContactDetails({ emails: [], showAddress: true, address: {}, showSocial: true, social: {} })).toBe(false);
    expect(hasContactDetails({ emails: ['a@example.invalid'] })).toBe(true);
    expect(hasContactDetails({ phone: '555' })).toBe(true);
    expect(hasContactDetails({ showSocial: true, social: { facebook: 'https://example.invalid' } })).toBe(true);
    expect(hasContactDetails({ showSocial: false, social: { facebook: 'https://example.invalid' } })).toBe(false);
  });
});

describe('expired admin session messaging', () => {
  const err = (status, message, url = '/admin/artworks') => ({ response: { status, data: { error: message } }, config: { url } });
  test('401/403 token rejections are recognised; a failed login attempt is not', () => {
    expect(isSessionExpiredError(err(403, 'Invalid or expired token'))).toBe(true);
    expect(isSessionExpiredError(err(401, 'Access token required'))).toBe(true);
    expect(isSessionExpiredError(err(401, 'Invalid credentials', '/auth/login'))).toBe(false);
    expect(isSessionExpiredError(err(403, 'Invalid or expired token', '/auth/login'))).toBe(false);
    expect(isSessionExpiredError(err(409, 'Cannot change the status of a FULFILLED order'))).toBe(false);
    expect(isSessionExpiredError({})).toBe(false);
    // A sign-in the account no longer backs ends too; an ordinary owner-only refusal of a seller does not.
    const coded = (code) => ({ response: { status: 403, data: { error: 'no', code } }, config: { url: '/sales' } });
    expect(isSessionExpiredError(coded('ACCOUNT_INACTIVE'), { role: 'staff' })).toBe(true);
    expect(isSessionExpiredError(coded('OWNER_ONLY'), { role: 'admin' })).toBe(true);
    expect(isSessionExpiredError(coded('OWNER_ONLY'), { role: 'staff' })).toBe(false);
    expect(isSessionExpiredError(coded('PRICE_OVERRIDE_OWNER_ONLY'), { role: 'admin' })).toBe(false);
  });
  test('the notice survives repeated page mounts (peek) and is cleared once consumed on sign-in', () => {
    window.sessionStorage.clear();
    expect(consumeSessionExpired()).toBe(false);
    markSessionExpired();
    expect(peekSessionExpired()).toBe(true);
    expect(peekSessionExpired()).toBe(true);
    expect(consumeSessionExpired()).toBe(true);
    expect(consumeSessionExpired()).toBe(false);
    expect(SESSION_EXPIRED_MESSAGE).toMatch(/sign in again/i);
  });
});

describe('missing artwork image fallback (W2.3)', () => {
  test('the placeholder asset exists in public/ (the old placeholder.jpg did not)', () => {
    const file = path.join(__dirname, '..', '..', 'public', PLACEHOLDER_IMAGE.replace(/^\//, ''));
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(path.join(__dirname, '..', '..', 'public', 'assets', 'images', 'placeholder.jpg'))).toBe(false);
  });
  test('a failed image swaps to the placeholder once and never loops', () => {
    const attrs = {};
    const img = { src: 'x', getAttribute: (k) => attrs[k], setAttribute: (k, v) => { attrs[k] = v; } };
    handleImageError({ currentTarget: img });
    expect(img.src).toBe(PLACEHOLDER_IMAGE);
    img.src = 'broken-again';
    handleImageError({ currentTarget: img });
    expect(img.src).toBe('broken-again');
  });
  test('no source file still references the nonexistent placeholder.jpg', () => {
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
    const offenders = walk(path.join(__dirname, '..'))
      .filter(f => /\.(js|css)$/.test(f) && !f.includes('__tests__'))
      .filter(f => fs.readFileSync(f, 'utf8').includes('placeholder.jpg'));
    expect(offenders).toEqual([]);
  });
});
