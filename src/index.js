import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/index.css';

import App from './App';
import { RequestCartProvider } from './context/RequestCartContext';
import { HomeViewProvider } from './context/HomeViewContext';
import { CurrencyProvider } from './context/CurrencyContext';
import { shouldResetTestState, clearTestState, withoutResetParam } from './utils/geoOverride';

// Local testing only (ignored by production builds): ?resetTestState=1 clears the synthetic browser state
// (request cart, last confirmation, remembered country, geo override) before the app starts, then continues normally.
if (shouldResetTestState(window.location.search)) {
  clearTestState(window.sessionStorage);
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
