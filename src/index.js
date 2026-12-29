import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/index.css';

import App from './App';
import { RequestCartProvider } from './context/RequestCartContext';
import { HomeViewProvider } from './context/HomeViewContext';
import { CurrencyProvider } from './context/CurrencyContext';
import { shouldResetTestState, clearTestState, withoutResetParam } from './utils/geoOverride';
import { markRelease } from './utils/release';

// The commit this bundle was built from, as <html data-release="...">, for deployment checks (ARCH-CICD-01 Phase 3).
markRelease(document, {
  REACT_APP_VERCEL_GIT_COMMIT_SHA: process.env.REACT_APP_VERCEL_GIT_COMMIT_SHA,
  REACT_APP_GIT_COMMIT_SHA: process.env.REACT_APP_GIT_COMMIT_SHA,
});

// Local testing only (ignored by production builds): ?resetTestState=1 clears the synthetic browser state
// (request cart, last confirmation, remembered country, geo override) before the app starts, then continues normally.
if (shouldResetTestState(window.location.search)) {
  clearTestState(window.sessionStorage);
  try { window.localStorage.removeItem('pricingCountry'); } catch { /* storage unavailable */ }
  window.history.replaceState({}, '', window.location.pathname + withoutResetParam(window.location.search) + window.location.hash);
}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    <CurrencyProvider>
      <RequestCartProvider>
        <HomeViewProvider>
          <App />
        </HomeViewProvider>
      </RequestCartProvider>
    </CurrencyProvider>
  </React.StrictMode>
);
