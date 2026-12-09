import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

declare global {
  interface Window {
    __CLIPGENIUS_MOUNTED__?: boolean;
  }
}

window.__CLIPGENIUS_MOUNTED__ = true;
try {
  window.sessionStorage.removeItem('clipgenius_boot_retry');
} catch {
  // ignore sessionStorage errors
}

// Safely ignore benign Vite dev-server WebSocket connection errors in hosted previews
// (e.g., "WebSocket closed without opened" from @vite/client) without masking real app errors.
function isBenignViteWebSocketError(eventOrReason: unknown): boolean {
  if (!eventOrReason) return false;
  const obj =
    typeof eventOrReason === 'object' && eventOrReason !== null
      ? (eventOrReason as Record<string, unknown>)
      : null;
  const inner = obj ? (obj.reason ?? obj.error ?? obj) : eventOrReason;
  const innerObj =
    typeof inner === 'object' && inner !== null ? (inner as Record<string, unknown>) : null;

  const message = String(
    innerObj?.message ?? obj?.message ?? (typeof inner === 'string' ? inner : '')
  );
  const stack = String(innerObj?.stack ?? obj?.stack ?? '');
  const filename = String(obj?.filename ?? innerObj?.filename ?? '');
  const combined = `${message}\n${stack}\n${filename}`.toLowerCase();

  return (
    combined.includes('websocket closed without opened') ||
    combined.includes('failed to connect to websocket') ||
    (combined.includes('@vite/client') &&
      (combined.includes('websocket') || combined.includes('hmr')))
  );
}

window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
  if (isBenignViteWebSocketError(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
});

window.addEventListener('error', (event: ErrorEvent) => {
  if (isBenignViteWebSocketError(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
});

// Auto-recover if Vite encounters a stale dynamic import / preload error after a server restart
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  try {
    const key = 'clipgenius_preload_reload';
    const last = Number(window.sessionStorage.getItem(key) || '0');
    if (Date.now() - last > 8000) {
      window.sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    }
  } catch {
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
