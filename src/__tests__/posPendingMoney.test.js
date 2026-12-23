// ARCH-POS-14: what is kept on the device about a money entry that got no answer, where two tabs, a screen that is
// behind or a sale that has moved on would otherwise lose it. The screens themselves are covered by the browser tests.
import { pendingStore, beginAttempt, askAfter, attemptMessage, replacedBy, referenceMark, ONE_SAVED } from '../pages/pos/pendingMoney';

jest.mock('../services/api', () => ({ salesAPI: {}, adminAPI: {}, default: {} }));

const at = (entries) => ({ id: 7, entry_count: entries });
const kept = () => pendingStore.read(7, 'refund');
const cash = (amount) => ({ method: 'CASH', amount });
const answer = (outcome, entries, recorded = null) => async () => ({ outcome, recorded, sale: { entry_count: entries } });

beforeEach(() => window.localStorage.clear());

test('a screen that is behind does not make an earlier sending look impossible, even when it gets no answer itself', async () => {
  beginAttempt(at(3), 'refund', cash('100.00')).unanswered();
  beginAttempt(at(2), 'refund', cash('107.00')).unanswered();
  expect(kept().seen).toBe(3);
  const found = await askAfter(7, 'refund', answer('NOT_RECORDED', 3));
  expect(found.state).toBe('absent');
  expect(kept()).not.toBeNull();
});

test('a refused retry leaves the earlier sending as it was; a refused first sending leaves nothing', () => {
  const first = beginAttempt(at(1), 'refund', cash('100.00'));
  const earlier = kept();
  beginAttempt(at(1), 'refund', cash('50.00')).refused();
  expect(kept()).toEqual(earlier);
  window.localStorage.clear();
  beginAttempt(at(1), 'refund', cash('100.00')).refused();
  expect(kept()).toBeNull();
  expect(first.requestId).toBeTruthy();
});

test('a refusal in one tab does not let go of what another tab has sent since, under the same id', () => {
  const one = beginAttempt(at(1), 'refund', cash('100.00'));
  const two = beginAttempt(at(1), 'refund', cash('100.00'));
  expect(two.requestId).toBe(one.requestId);
  one.refused();
  expect(kept().requestId).toBe(one.requestId);
});

test('an unanswered sending is written down again if another tab has let go of it', () => {
  const one = beginAttempt(at(1), 'refund', cash('100.00'));
  pendingStore.clear(7, 'refund', one.requestId);
  one.unanswered();
  expect(kept().requestId).toBe(one.requestId);
});

test('it is not judged impossible if it was sent again while the server was being asked', async () => {
  beginAttempt(at(1), 'refund', cash('100.00'));
  const found = await askAfter(7, 'refund', async () => {
    beginAttempt(at(2), 'refund', cash('100.00'));
    return { outcome: 'NOT_RECORDED', sale: { entry_count: 2 } };
  });
  expect(found.state).toBe('absent');
  expect(kept().seen).toBe(2);
  expect(attemptMessage('refund', found).text).not.toContain('can no longer arrive');
});

test('what was saved is what the server says, and every other figure sent is named as not recorded', async () => {
  beginAttempt(at(1), 'refund', cash('107.00'));
  beginAttempt(at(1), 'refund', cash('50.00'));
  beginAttempt(at(1), 'refund', cash('20.00'));
  const found = await askAfter(7, 'refund', answer('RECORDED', 2, { method: 'CASH', amount: '107.00' }));
  const said = attemptMessage('refund', found);
  expect(said.text).toBe(`The refund was saved: $107.00 by Cash. Not recorded: $50.00 by Cash or $20.00 by Cash. If that money was also sent, check the list, then enter it. ${ONE_SAVED}`);
  expect(said.lead).toBe('Check the list before sending or entering anything.');
  expect(kept()).toBeNull();
});

// Two returns, or two transfers of the same amount, look alike here: the screen must not say which one was saved.
test('two sendings with the same figures are never reported as though the last one was saved', async () => {
  for (const [slot, details] of [['return', { kind: 'RETURN' }], ['return', { kind: 'ALLOWANCE' }], ['refund', { method: 'ZELLE', amount: '50.00' }]]) {
    window.localStorage.clear();
    beginAttempt(at(1), slot, details);
    beginAttempt(at(1), slot, details);
    const said = attemptMessage(slot, await askAfter(7, slot, answer('RECORDED', 2, details)));
    expect(said.text).toContain(ONE_SAVED);
    expect(said.lead).toMatch(/^Check the list before/);
    expect(said.kind).toBe('warning');
  }
});

test('a single sending that is found saved is said so plainly', async () => {
  beginAttempt(at(1), 'refund', cash('50.00'));
  const said = attemptMessage('refund', await askAfter(7, 'refund', answer('RECORDED', 2, cash('50.00'))));
  expect(said).toEqual({ lead: 'Do not send or enter it again.', text: 'The refund was saved: $50.00 by Cash.' });
});

test('a retry that is recorded says what became of the earlier sending', () => {
  beginAttempt(at(1), 'refund', cash('107.00'));
  expect(replacedBy('refund', beginAttempt(at(1), 'refund', cash('107')), cash('107'))).toBe(' An earlier attempt got no answer: only this one entry is recorded. Check the list.');
  expect(replacedBy('refund', beginAttempt(at(1), 'refund', cash('50.00')), cash('50.00'))).toContain('The earlier attempt for $107.00 by Cash was not recorded as well.');
});

test('only a short mark of a bank reference is made, the same however it was typed', () => {
  expect(referenceMark('zl 4471 ab')).toBe(referenceMark('ZL4471AB'));
  expect(referenceMark('ZL4471AB')).toMatch(/^[0-9a-f]{2}$/);
  expect(referenceMark('')).toBeNull();
});
