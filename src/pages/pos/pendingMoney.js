// ARCH-POS-14: a refund, return or kept deposit that was sent and is not yet known to be saved, kept on this device so
// that a reload or a closed browser cannot forget it. Only what is needed to ask the server again and to name it on the
// screen is kept: the request id, how many entries the sale had, and the kind, method and amount of each thing sent
// under that id. No customer details, reasons or bank references are written.
//
// While an attempt is kept, whatever is entered next of its kind on that sale goes under the same request id, so the
// first request and the retry cannot both be saved. Which of them was saved is the server's to say: what it recorded is
// what is named, never what was typed last. Once it is saved (or nothing sent can arrive any more) the attempt is
// forgotten, and the same figures entered again are another, separate entry.
import { money, methodName, newRequestId, toCents } from './posShared';

const key = (saleId, slot) => `posPending:${saleId}:${slot}`;
const unstored = new Map(); // only for what this browser would not store

export const pendingStore = {
  read(saleId, slot) {
    const name = key(saleId, slot);
    try {
      const value = JSON.parse(window.localStorage.getItem(name));
      if (value && typeof value.requestId === 'string') return value;
    } catch { /* storage unavailable, or not ours */ }
    return unstored.get(name) || null;
  },
  write(saleId, slot, value) {
    const name = key(saleId, slot);
    try { window.localStorage.setItem(name, JSON.stringify(value)); unstored.delete(name); } catch { unstored.set(name, value); }
  },
  // Only the attempt that was settled: a later one kept under the same name stays.
  clear(saleId, slot, requestId) {
    const name = key(saleId, slot);
    if (pendingStore.read(saleId, slot)?.requestId !== requestId) return;
    unstored.delete(name);
    try { window.localStorage.removeItem(name); } catch { /* storage unavailable */ }
  },
};

const figures = ({ kind, method, amount }) => ({ ...(kind ? { kind } : {}), ...(method ? { method } : {}), ...(amount !== undefined ? { amount: String(amount) } : {}) });
const cents = (amount) => (amount === undefined ? null : toCents(amount));
const same = (a, b) => a.kind === b.kind && a.method === b.method && cents(a.amount) === cents(b.amount);

/** Writes the attempt down before it is sent. */
export function beginAttempt(sale, slot, details) {
  const earlier = pendingStore.read(sale.id, slot);
  const requestId = earlier ? earlier.requestId : newRequestId();
  const mine = figures(details);
  const kept = {
    requestId,
    // The most entries any sending of it has seen: a screen that is behind must not make an earlier one look impossible.
    seen: Math.max(sale.entry_count, earlier?.seen ?? 0),
    sends: (earlier?.sends || 0) + 1,
    ...mine,
    tried: [...(earlier?.tried || []).filter((t) => !same(t, mine)), mine],
  };
  pendingStore.write(sale.id, slot, kept);
  return {
    requestId,
    earlier,
    saved: () => pendingStore.clear(sale.id, slot, requestId),
    // No answer: written down again if another tab has let go of it meanwhile.
    unanswered: () => { if (!pendingStore.read(sale.id, slot)) pendingStore.write(sale.id, slot, kept); },
    // Refused outright: this sending left nothing. An earlier one may still be on its way, so it is kept as it was.
    refused: () => {
      const now = pendingStore.read(sale.id, slot);
      if (now?.requestId !== requestId || now.sends !== kept.sends) return; // sent again since, from another tab
      if (earlier) pendingStore.write(sale.id, slot, earlier); else pendingStore.clear(sale.id, slot, requestId);
    },
  };
}

const returnWords = { ALLOWANCE: 'the price adjustment', CORRECTION: 'the reversal of the whole sale', RETURN: 'the return' };
export const attemptName = (slot, entry) => (slot === 'refund' ? `${money(entry.amount)} by ${methodName[entry.method] || entry.method}`
  : slot === 'forfeit' ? `retaining ${money(entry.amount)} of the deposit` : returnWords[entry.kind] || 'the return');
const names = (slot, entries, joint) => entries.map((e) => attemptName(slot, e)).join(joint);

/** Said whenever more than one sending could be the one saved: kind and figures do not tell them apart. */
export const ONE_SAVED = 'More than one entry was sent and only one was saved: compare the list with what you last entered.';

/** What to add when something sent before under the same request has just been recorded. */
export function replacedBy(slot, attempt, details) {
  if (!attempt.earlier) return '';
  // A return is more than its kind, so it is only said that the list shows what was saved.
  if (slot === 'return') return ' An earlier attempt got no answer: only what is listed above is recorded.';
  const others = (attempt.earlier.tried || []).filter((t) => !same(t, figures(details)));
  if (!others.length) return ' An earlier attempt got no answer: only this one entry is recorded. Check the list.';
  const moved = slot === 'refund' ? ' If that money was also sent, check the list, then enter it.' : '';
  return ` The earlier attempt for ${names(slot, others, ' and for ')} was not recorded as well.${moved}`;
}

/**
 * Asks the server what became of the kept attempt. Returns null when nothing is kept; throws when the server cannot be
 * asked, leaving it kept. 'gone' means it was not saved and the sale has moved on past everything any sending had seen,
 * which the server refuses, so none of it can arrive later either.
 */
export async function askAfter(saleId, slot, ask) {
  const entry = pendingStore.read(saleId, slot);
  if (!entry) return null;
  const found = await ask(saleId, entry.requestId);
  let state = found.outcome === 'RECORDED' ? 'recorded' : found.sale.entry_count > entry.seen ? 'gone' : 'absent';
  let judged = entry;
  if (state === 'recorded') pendingStore.clear(saleId, slot, entry.requestId);
  if (state === 'gone') {
    // Sent again while this was being asked: that sending may still arrive, and has not been judged.
    const now = pendingStore.read(saleId, slot);
    if (now && now.sends !== entry.sends) { state = 'absent'; judged = now; } else pendingStore.clear(saleId, slot, entry.requestId);
  }
  return { state, entry: judged, saved: found.recorded ? figures(found.recorded) : null, sale: found.sale };
}

const past = 'Something else has been entered on this sale since, so that attempt can no longer arrive.';
/** The words for what was found, the same wherever it was asked from. `note` says why it was asked. */
export function attemptMessage(slot, { state, entry, saved }, note) {
  const tried = entry.tried?.length ? entry.tried : [entry];
  if (state === 'recorded') {
    const several = entry.sends > 1;
    const lead = several ? `Check the list before ${slot === 'refund' ? 'sending or ' : ''}entering anything.`
      : slot === 'refund' ? 'Do not send or enter it again.' : 'Do not enter it again.';
    const warn = several ? { kind: 'warning' } : {};
    const what = attemptName(slot, saved || entry);
    if (note) return { ...warn, lead, text: `${note} Saved: ${what}.` };
    const others = saved ? tried.filter((t) => !same(t, saved)) : [];
    const rest = !others.length ? '' : slot === 'refund'
      ? ` Not recorded: ${names(slot, others, ' or ')}. If that money was also sent, check the list, then enter it.`
      : ` Also entered and not recorded: ${names(slot, others, ' or ')}.`;
    const where = slot === 'return' ? ' It is in the list of returns above.' : '';
    return { ...warn, lead, text: `${slot === 'refund' ? 'The refund was saved' : 'It was saved'}: ${what}.${where}${rest}${several ? ` ${ONE_SAVED}` : ''}` };
  }
  const what = names(slot, tried, ' or ');
  if (slot === 'refund') {
    const lead = 'Do not send the refund again.';
    return state === 'absent'
      ? { kind: 'warning', lead, text: `Not recorded so far: ${what}. Check whether the money really went before entering it. It can be recorded only once.` }
      : { kind: 'warning', lead, text: `Not recorded: ${what}. ${past} Check the list, and whether the money really went, before entering it.` };
  }
  const where = slot === 'forfeit' ? 'the deposit' : 'the list of returns';
  return state === 'absent'
    ? { kind: 'warning', text: `Not recorded so far: ${what}. Check ${where} before entering it again. It can be recorded only once.` }
    : { kind: 'warning', text: `Not recorded: ${what}. ${past} Check ${where} before entering it again.` };
}

/** A short mark that usually tells two bank references apart and says too little to recover either. */
export function referenceMark(reference) {
  const text = String(reference || '').replace(/\s/g, '').toUpperCase();
  if (!text) return null;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return (hash >>> 24).toString(16).padStart(2, '0');
}
