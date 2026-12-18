import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

function parseAppUrl(rawUrl?: string): URL | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

/**
 * Resolves Vite HMR configuration conditionally so hosted reverse-proxied previews
 * (such as *.run.app) do not fail with broken local WebSocket assumptions, while
 * keeping standard local `vite` dev HMR and production `vite build` intact.
 *
 * Env flags:
 * - DISABLE_HMR=true: Explicitly disables HMR and file watching (used in AI Studio containers).
 * - APP_URL=https://<host>: Indicates a hosted HTTPS reverse proxy. HMR stays disabled by
 *   default behind proxies unless ENABLE_PROXY_HMR=true is set, in which case WSS on port 443
 *   is configured for that proxy hostname with optional DISABLE_HMR_OVERLAY=true.
 */
function resolveHmrConfig():
  | boolean
  | {
      protocol: 'ws' | 'wss';
      host: string;
      clientPort: number;
      overlay: boolean;
    } {
  if (process.env.DISABLE_HMR === 'true') {
    return false;
  }

  const proxyUrl = parseAppUrl(process.env.APP_URL);
  const isHttpsProxy = proxyUrl?.protocol === 'https:';

  if (isHttpsProxy) {
    if (process.env.ENABLE_PROXY_HMR === 'true' && proxyUrl) {
      return {
        protocol: 'wss',
        host: proxyUrl.hostname,
        clientPort: proxyUrl.port ? Number(proxyUrl.port) : 443,
        overlay: process.env.DISABLE_HMR_OVERLAY !== 'true',
      };
    }
    return false;
  }

  return true;
}

export default defineConfig(() => {
  const hmr = resolveHmrConfig();

  return {
    base: '/',
    envPrefix: ['VITE_', 'GEMINI_'],
    build: {
      outDir: 'dist',
      assetsDir: 'assets',
      emptyOutDir: true,
      sourcemap: false,
    },
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-dom/client',
        'react/jsx-runtime',
        'react/jsx-dev-runtime',
        'lucide-react',
        'motion',
      ],
    },
    server: {
      allowedHosts: true as const,
      hmr,
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

