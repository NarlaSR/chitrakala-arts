import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import { fetchAccess } from '../services/storefront';

const CurrencyContext = createContext();

// ARCH-POS-14 (owner decision 2026-12-27): whether prices are shown follows the location the site is accessed from, as
// the server reports it. The visitor chooses nothing, and nothing stored in the browser is believed.
//
//   status        'checking' until the server has answered, and again whenever the answer may have changed
//   showsAmounts  true only for a confirmed location that is shown prices
//   countryCode   the access location's country, or null when it is not known
//   epoch         changes when a new answer differs from the last one: pages load their artworks again
const CHECKING = { status: 'checking', showsAmounts: false, countryCode: null };
const keyOf = (access) => `${access.showsAmounts}:${access.countryCode}`;
// What a visitor sees: no price, the United States price, or the price for other countries.
const tierOf = (access) => (!access.showsAmounts ? 'none' : access.countryCode === 'US' ? 'us' : 'international');

export const CurrencyProvider = ({ children }) => {
  const [access, setAccess] = useState(CHECKING);
  const [epoch, setEpoch] = useState(0);
  const [priceChange, setPriceChange] = useState(null); // said once the prices a visitor was looking at have changed
  const lastTier = useRef(null);
  const current = useRef(CHECKING);
  current.current = access;
  // The browser tab names the business as the page header does (D-3).
  useEffect(() => {
    document.title = `${access.countryCode === 'IN' ? 'Chitrakala Sanskriti' : 'Sainar Chitrakala Ventures'} - Art Portfolio`;
  }, [access.countryCode]);
  const turn = useRef(0);
  const lastKey = useRef(null);
  const retriedKey = useRef(null);
  const newest = useRef(null); // the latest question asked

  const hide = useCallback(() => {
    turn.current += 1; // an answer still on its way is out of date
    setAccess((a) => (a.status === 'checking' ? a : { ...a, status: 'checking', showsAmounts: false }));
  }, []);

  /** Asks again. With `hide`, amounts disappear until the answer arrives. Resolves to the newest answer asked for. */
  const recheck = useCallback(({ hide: hideFirst = false } = {}) => {
    if (hideFirst) hide();
    turn.current += 1;
    const mine = turn.current;
    const run = (async () => {
      const answer = await fetchAccess();
      const next = {
        status: 'ready',
        showsAmounts: answer.mode === 'shown' && Boolean(answer.country) && answer.country !== 'IN',
        countryCode: answer.country || null,
      };
      // Overtaken by a later question: its answer counts, and is what this caller is told.
      if (mine !== turn.current) return newest.current === run ? next : newest.current;
      const key = keyOf(next);
      if (lastKey.current !== null && lastKey.current !== key) setEpoch((n) => n + 1);
      lastKey.current = key;
      const tier = tierOf(next);
      if (lastTier.current !== null && lastTier.current !== tier) {
        setPriceChange(tier === 'none' ? 'hidden' : lastTier.current === 'none' ? 'shown' : 'updated');
      }
      lastTier.current = tier;
      setAccess(next);
      return next;
    })();
    newest.current = run;
    return run;
  }, [hide]);

  useEffect(() => { recheck(); }, [recheck]);

  // The network can change while a tab is open. Amounts are taken off the screen as the page is left, so that nothing out
  // of date is seen on return, and the server is asked again.
  useEffect(() => {
    const leave = () => flushSync(hide); // before the browser keeps a picture of the page
    const onVisibility = () => { if (document.visibilityState === 'hidden') leave(); else recheck(); };
    const onPageShow = (event) => { if (event.persisted) recheck({ hide: true }); };
    const onOnline = () => recheck({ hide: true });
    const onFocus = () => recheck();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
    };
  }, [hide, recheck]);

  /** A record that was answered for another location than the one shown: ask again, and reload once if need be. */
  const observe = useCallback((record) => {
    const now = current.current;
    if (!record?.public_pricing || now.status !== 'ready') return;
    const differs = (a) => (record.public_pricing === 'shown') !== a.showsAmounts || (record.pricing_for || null) !== a.countryCode;
    if (!differs(now)) return;
    recheck().then((next) => {
      if (next && differs(next) && retriedKey.current !== keyOf(next)) {
        retriedKey.current = keyOf(next);
        setEpoch((n) => n + 1);
      }
    });
  }, [recheck]);

  const value = {
    ...access,
    inquiryOnly: access.status === 'ready' && !access.showsAmounts,
    epoch,
    priceChange,
    dismissPriceChange: () => setPriceChange(null),
    recheck,
    observe,
  };

  return (
    <CurrencyContext.Provider value={value}>
      {children}
    </CurrencyContext.Provider>
  );
};

export const useCurrency = () => {
  const context = useContext(CurrencyContext);
  if (!context) {
    throw new Error('useCurrency must be used within a CurrencyProvider');
  }
  return context;
};
