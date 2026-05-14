// Runtime environment detection — distinguishes the Tauri desktop webview
// (where we have access to Tauri's `invoke` API) from the PWA running in a
// phone browser (where we use plain `fetch` + WebSocket).

export function isTauri(): boolean {
  return typeof (window as any).__TAURI_INTERNALS__ !== 'undefined'
      || typeof (window as any).__TAURI__ !== 'undefined';
}

/** PWA on a phone — anything that isn't Tauri AND is small + touch. */
export function isMobilePwa(): boolean {
  if (isTauri()) return false;
  // Phones / small tablets in portrait, OR explicit `?pwa` query.
  const small = window.innerWidth < 700;
  const touch = ('ontouchstart' in window) || (navigator.maxTouchPoints ?? 0) > 0;
  const standalone = window.matchMedia('(display-mode: standalone)').matches;
  return standalone || (small && touch);
}

/** Available on both Tauri webview and PWA. Returns null on PWA. */
export async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauri()) return null;
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}
