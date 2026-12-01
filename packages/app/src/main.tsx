/**
 * Entry point.
 *
 * Mounts the app inside the provider that owns the sync client. Kept deliberately
 * thin: everything meaningful lives in `App` and below, so this file never needs
 * to change as the product grows.
 */

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App.tsx';
import { MineCalProvider } from './data/store.tsx';

import './styles/global.css';
import './styles/animations.css';

const container = document.getElementById('root');
if (!container) throw new Error('#root is missing from index.html');

createRoot(container).render(
  <StrictMode>
    <MineCalProvider>
      <App />
    </MineCalProvider>
  </StrictMode>,
);

// Register the service worker so the app can be installed to a phone's home
// screen and opened without a network. Failures are non-fatal: the app works
// fine without offline caching, it just cannot be installed.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      /* offline caching unavailable; the app still runs */
    });
  });
}
