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
// (e.g., "@vite/client" + "WebSocket closed without opened" / "[vite] failed to connect to websocket")
// without masking real transcription, API, auth, memory, media, or React errors.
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
  ).trim();
  const stack = String(innerObj?.stack ?? obj?.stack ?? '');
  const filename = String(obj?.filename ?? innerObj?.filename ?? '');

  const msgLower = message.toLowerCase();
  const sourceLower = `${stack}\n${filename}`.toLowerCase();
  const combinedLower = `${msgLower}\n${sourceLower}`;

  // Never swallow real application, transcription, API, auth, memory, or media errors
  if (
    combinedLower.includes('transcription') ||
    combinedLower.includes('not_found') ||
    combinedLower.includes('unauthenticated') ||
    combinedLower.includes('api key') ||
    combinedLower.includes('gemini') ||
    combinedLower.includes('memory') ||
    combinedLower.includes('quota') ||
    combinedLower.includes('mediarecorder') ||
    combinedLower.includes('audiocontext') ||
    combinedLower.includes('ffmpeg') ||
    combinedLower.includes('/api/')
  ) {
    return false;
  }

  const isFromViteClient =
    sourceLower.includes('@vite/client') || msgLower.includes('[vite]');

  if (msgLower.includes('[vite] failed to connect to websocket')) {
    return true;
  }
  if (msgLower.includes('websocket closed without opened')) {
    if (sourceLower.trim().length > 0) {
      return isFromViteClient;
    }
    return true;
  }
  return isFromViteClient && msgLower.includes('failed to connect to websocket');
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
