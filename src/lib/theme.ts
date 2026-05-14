// Theme controller — flips `theme-light` / `theme-dark` classes on
// <html> so the CSS custom properties in `styles.css` re-resolve. Reads
// the user preference from localStorage (so it persists across reloads
// and applies BEFORE React mounts, avoiding a flash of wrong theme) and
// falls back to system `prefers-color-scheme`.

export type ThemePref = 'auto' | 'light' | 'dark';

const STORAGE_KEY = 'clipflow.theme';

/** Read the persisted preference. Defaults to 'auto'. */
export function getThemePref(): ThemePref {
  const v = localStorage.getItem(STORAGE_KEY);
  if (v === 'light' || v === 'dark' || v === 'auto') return v;
  return 'auto';
}

/** Persist + apply. Call this from the settings UI. */
export function setThemePref(pref: ThemePref) {
  localStorage.setItem(STORAGE_KEY, pref);
  applyTheme(pref);
}

/** Apply a preference to <html> immediately. Idempotent. */
export function applyTheme(pref: ThemePref) {
  const root = document.documentElement;
  const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const wantDark = pref === 'dark' || (pref === 'auto' && sysDark);
  root.classList.toggle('theme-light', !wantDark);
  root.classList.toggle('theme-dark', wantDark);
}

/** Subscribe to system theme changes so 'auto' tracks them live.
 *  Returns an unsubscribe function. */
export function watchSystemTheme(onChange: () => void): () => void {
  const mql = window.matchMedia('(prefers-color-scheme: dark)');
  const handler = () => onChange();
  mql.addEventListener('change', handler);
  return () => mql.removeEventListener('change', handler);
}
