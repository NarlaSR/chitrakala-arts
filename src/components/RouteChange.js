import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useCurrency } from '../context/CurrencyContext';

// On every move to another page: start at the top (in-app links keep the scroll position otherwise), and ask again where
// the site is being accessed from, so that a network change is noticed.
export default function RouteChange() {
  const { pathname } = useLocation();
  const { recheck } = useCurrency();
  const first = useRef(true);

  useEffect(() => {
    try { if (typeof window.scrollTo === 'function' && !/jsdom/i.test(navigator.userAgent)) window.scrollTo(0, 0); } catch { /* not scrollable */ }
    if (first.current) { first.current = false; return; }
    recheck();
  }, [pathname, recheck]);

  return null;
}
