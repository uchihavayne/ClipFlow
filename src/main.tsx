import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { applyTheme, getThemePref } from './lib/theme';
import { applyInitialLang } from './lib/i18n';
import { warmupIdentity } from './lib/crypto';
import { isMobilePwa } from './lib/env';

// Apply persisted theme + language BEFORE React renders so the UI never
// flashes the wrong colors / locale on reload. Both helpers are sync and
// idempotent — safe to call multiple times.
applyTheme(getThemePref());
applyInitialLang();

// On the phone PWA, kick off identity load IMMEDIATELY (before React
// even mounts). The noble X25519 path on iOS Safari is ~200–800 ms;
// running it in parallel with React's first render means pairing has
// the keypair ready by the time the effect runs. The Tauri desktop
// doesn't need this — its identity is in Rust state — so guard the
// call to keep desktop boot lean.
if (isMobilePwa()) {
  warmupIdentity().catch((e) => console.warn('[ClipFlow] identity warmup failed', e));
}

createRoot(document.getElementById('root')!).render(<App />);
