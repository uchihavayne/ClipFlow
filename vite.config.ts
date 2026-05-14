import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'node:path';

// Vite config — same React app powers both the Tauri webview (desktop) and the
// installable PWA the desktop serves to phones for cross-device clipboard.
// The Tauri build runs without service worker; PWA build adds it.

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    VitePWA({
      // CRITICAL: the desktop server lives on the LAN, content changes
      // every release, and iOS Safari clings to old precached JS like a
      // limpet — leaving "Pairing… stuck" or blank-screen symptoms that
      // look like crypto failures but are really stale-bundle bugs.
      //
      // We still keep the manifest (so the phone can "Add to Home Screen"
      // and install ClipFlow as a real PWA), but the service worker is
      // configured to:
      //   1. Never precache anything (globPatterns empty)
      //   2. Cleanup any precaches left over from older builds
      //   3. Take control of open clients on activation (clientsClaim)
      //   4. Skip the standard SW lifecycle wait so updates apply on next
      //      navigation, not after a forced kill (skipWaiting)
      //
      // Net effect: every page load hits the network, the desktop binary
      // is always the source of truth, and the only thing the SW does is
      // make the manifest installable. If we ever want offline support,
      // re-enable globPatterns — but pair it with a `revision` strategy
      // that survives version bumps.
      registerType: 'autoUpdate',
      includeAssets: ['icons/*.png'],
      manifest: {
        name: 'ClipFlow',
        short_name: 'ClipFlow',
        description: 'Cross-device clipboard — peer-to-peer, no cloud, no account.',
        theme_color: '#7c3aed',
        background_color: '#0f1014',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: [],            // no precache — always go to network
        cleanupOutdatedCaches: true, // wipe caches from older builds
        clientsClaim: true,
        skipWaiting: true,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  build: {
    target: 'esnext',
    sourcemap: false,
    outDir: 'dist',
  },
  // Tauri uses a fixed port for the dev webview.
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    hmr: { port: 1421 },
  },
  // Don't try to obscure variable names — Tauri's webview already isolated.
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_'],
}));
