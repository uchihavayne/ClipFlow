import React, { useEffect, useState } from 'react';
import { invokeTauri } from '../lib/env';
import { setThemePref, ThemePref, getThemePref } from '../lib/theme';
import { setLangPref, Lang, getLangPref, useT } from '../lib/i18n';

/** Mirror of App.tsx's tag — re-declared here so the About row works
 *  without circular imports. Keep in sync on each release. */
const DESKTOP_BUILD_TAG = 'v1.0.0 · desktop-c1';

interface Settings {
  auto_paste: boolean;
  auto_start: boolean;
  history_limit: number;
  keep_history_days: number;
  notify_on_sync: boolean;
  minimize_to_tray: boolean;
  theme: string;
  language: string;
  require_approval: boolean;
}

const DEFAULTS: Settings = {
  auto_paste: true,
  auto_start: false,
  history_limit: 200,
  keep_history_days: 30,
  notify_on_sync: true,
  minimize_to_tray: true,
  theme: 'auto',
  language: 'auto',
  require_approval: false,
};

/** Available accent colors. Adding a new one is a one-line append +
 *  CSS injection in applyAccent. */
const ACCENTS: Array<{ name: string; primary: string; secondary: string }> = [
  { name: 'Violet',   primary: '#7c3aed', secondary: '#a78bfa' },
  { name: 'Pink',     primary: '#ec4899', secondary: '#f9a8d4' },
  { name: 'Emerald',  primary: '#10b981', secondary: '#6ee7b7' },
  { name: 'Sky',      primary: '#0ea5e9', secondary: '#7dd3fc' },
  { name: 'Amber',    primary: '#f59e0b', secondary: '#fcd34d' },
  { name: 'Rose',     primary: '#f43f5e', secondary: '#fda4af' },
  { name: 'Slate',    primary: '#64748b', secondary: '#cbd5e1' },
];
const ACCENT_KEY = 'clipflow.accent.v1';

function applyAccent(primary: string, secondary: string) {
  const root = document.documentElement;
  root.style.setProperty('--accent', primary);
  root.style.setProperty('--accent-2', secondary);
  try { localStorage.setItem(ACCENT_KEY, JSON.stringify({ primary, secondary })); } catch {}
}

/** Run this once at module load so accent applies before React mounts —
 *  no flash of default-violet on reload. */
(function () {
  try {
    const raw = localStorage.getItem(ACCENT_KEY);
    if (raw) {
      const a = JSON.parse(raw);
      if (a?.primary && a?.secondary) applyAccent(a.primary, a.secondary);
    }
  } catch {/* default accent stays */}
})();

export function Settings() {
  const t = useT();
  const [s, setS] = useState<Settings>(() => ({
    ...DEFAULTS,
    theme: getThemePref(),
    language: getLangPref(),
  }));
  const [autostartLive, setAutostartLive] = useState<boolean>(false);
  // Updater state.
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'checking' | 'uptodate' | 'downloading' | 'error'>('idle');
  const [updateMsg, setUpdateMsg] = useState<string>('');
  const [accentIdx, setAccentIdx] = useState(() => {
    try {
      const raw = localStorage.getItem(ACCENT_KEY);
      if (raw) {
        const a = JSON.parse(raw);
        const idx = ACCENTS.findIndex((x) => x.primary === a?.primary);
        if (idx >= 0) return idx;
      }
    } catch {}
    return 0;
  });

  async function load() {
    const cur = await invokeTauri<Settings>('get_settings');
    if (cur) {
      setS((prev) => ({ ...cur, theme: prev.theme, language: prev.language }));
    }
    // Reconcile the toggle with reality (the user may have disabled
    // ClipFlow via Task Manager → Startup since we last saved).
    const live = await invokeTauri<boolean>('is_autostart_enabled');
    if (typeof live === 'boolean') setAutostartLive(live);
  }
  useEffect(() => { load(); }, []);

  async function update<K extends keyof Settings>(key: K, value: Settings[K]) {
    setS({ ...s, [key]: value });

    if (key === 'theme') {
      setThemePref(value as ThemePref);
      return;
    }
    if (key === 'language') {
      setLangPref(value as Lang);
      return;
    }
    if (key === 'auto_start') {
      // Toggle the OS-level registration AND persist — this command
      // does both for us, see commands::set_autostart.
      try {
        await invokeTauri('set_autostart', { enabled: !!value });
        setAutostartLive(!!value);
      } catch (e: any) {
        alert(`Autostart toggle failed: ${e?.message ?? e}`);
        // Revert UI to live state if the OS rejected the change.
        setS({ ...s, [key]: autostartLive as any });
      }
      return;
    }

    await invokeTauri<Settings>('set_setting', {
      key: key as string,
      value: String(value),
    });
  }

  function pickAccent(idx: number) {
    const a = ACCENTS[idx];
    if (!a) return;
    setAccentIdx(idx);
    applyAccent(a.primary, a.secondary);
  }

  // ── Auto-update ─────────────────────────────────────────────────
  // Triggers a check against the configured updater endpoint. The
  // plugin downloads + signature-verifies + relaunches.
  async function checkForUpdates() {
    setUpdateStatus('checking');
    setUpdateMsg('');
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const { relaunch } = await import('@tauri-apps/plugin-process');
      const update = await check();
      if (!update) {
        setUpdateStatus('uptodate');
        setUpdateMsg(`You're on the latest version.`);
        return;
      }
      setUpdateStatus('downloading');
      setUpdateMsg(`Downloading ${update.version}…`);
      let total = 0;
      let received = 0;
      await update.downloadAndInstall((ev) => {
        if (ev.event === 'Started') {
          total = ev.data.contentLength ?? 0;
        } else if (ev.event === 'Progress') {
          received += ev.data.chunkLength;
          const pct = total > 0 ? Math.round((received / total) * 100) : 0;
          setUpdateMsg(`Downloading… ${pct}%`);
        } else if (ev.event === 'Finished') {
          setUpdateMsg('Restarting…');
        }
      });
      await relaunch();
    } catch (e: any) {
      setUpdateStatus('error');
      setUpdateMsg(String(e?.message ?? e));
    }
  }

  // ── History import (paired with the existing export) ────────────
  async function importHistory() {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const picked = await open({
        multiple: false,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const path = picked as string;
      const b64: string = await invokeTauri('read_file_b64', { path }) as string;
      // Decode standard-no-pad base64 → JSON
      const norm = b64.replace(/-/g, '+').replace(/_/g, '/');
      const padded = norm + '='.repeat((4 - norm.length % 4) % 4);
      const bin = atob(padded);
      const text = decodeURIComponent(escape(bin)); // utf-8 safe for ascii+latin
      const data = JSON.parse(text);
      const items = data?.items;
      if (!Array.isArray(items)) throw new Error('No items array in file');
      if (!confirm(`Import ${items.length} item(s)? Existing pinned items are kept; duplicates are merged by id.`)) return;
      await invokeTauri('import_history', { items });
      alert(`Imported ${items.length} item(s).`);
    } catch (e: any) {
      alert(`Import failed: ${e?.message ?? e}`);
    }
  }

  async function exportHistory() {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const path = await save({
        defaultPath: `clipflow-history-${new Date().toISOString().slice(0,10)}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (!path) return;
      const list = await invokeTauri<any[]>('list_history', { limit: 100000 });
      const blob = new Blob([JSON.stringify({
        version: 1, exported_at: new Date().toISOString(), items: list ?? [],
      }, null, 2)], { type: 'application/json' });
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]!);
      const b64 = btoa(bin).replace(/=+$/, '');
      await invokeTauri('write_b64_to_path', { bytesB64: b64, dst: path });
      alert(`Exported ${list?.length ?? 0} items to:\n${path}`);
    } catch (e: any) {
      alert(`Export failed: ${e?.message ?? e}`);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Section title={t('settings.section.sync')}>
        <Toggle label={t('settings.auto_paste')} hint={t('settings.auto_paste.hint')}
          value={s.auto_paste} onChange={(v) => update('auto_paste', v)} />
        <Toggle label={t('settings.require_approval')} hint={t('settings.require_approval.hint')}
          value={s.require_approval} onChange={(v) => update('require_approval', v)} />
        <Toggle label={t('settings.notify_on_sync')} hint={t('settings.notify_on_sync.hint')}
          value={s.notify_on_sync} onChange={(v) => update('notify_on_sync', v)} />
      </Section>

      <Section title={t('settings.section.history')}>
        <Row label={t('settings.history_limit')}>
          <input type="number" className="field" min={0} max={1000} style={{ maxWidth: 100 }}
            value={s.history_limit} onChange={(e) => update('history_limit', Number(e.target.value) || 0)} />
        </Row>
        <Row label={t('settings.history_days')}>
          <input type="number" className="field" min={0} max={365} style={{ maxWidth: 100 }}
            value={s.keep_history_days} onChange={(e) => update('keep_history_days', Number(e.target.value) || 0)} />
        </Row>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
          {t('settings.history_hint')}
        </div>
      </Section>

      <Section title={t('settings.section.app')}>
        <Toggle label={t('settings.auto_start')} hint={t('settings.auto_start.hint')}
          value={s.auto_start} onChange={(v) => update('auto_start', v)} />
        <Toggle label={t('settings.minimize_to_tray')} hint={t('settings.minimize_to_tray.hint')}
          value={s.minimize_to_tray} onChange={(v) => update('minimize_to_tray', v)} />
        <Row label={t('settings.theme')}>
          <select className="field" style={{ maxWidth: 140 }}
            value={s.theme} onChange={(e) => update('theme', e.target.value as any)}>
            <option value="auto">{t('settings.theme.auto')}</option>
            <option value="dark">{t('settings.theme.dark')}</option>
            <option value="light">{t('settings.theme.light')}</option>
          </select>
        </Row>
        <Row label="Accent color">
          <div style={{ display: 'flex', gap: 6 }}>
            {ACCENTS.map((a, i) => (
              <button
                key={a.name}
                title={a.name}
                onClick={() => pickAccent(i)}
                style={{
                  width: 22, height: 22, borderRadius: '50%', padding: 0,
                  background: `linear-gradient(135deg, ${a.primary}, ${a.secondary})`,
                  border: `2px solid ${accentIdx === i ? 'var(--fg)' : 'transparent'}`,
                  cursor: 'pointer',
                }}
              />
            ))}
          </div>
        </Row>
        <Row label={t('settings.language')}>
          <select className="field" style={{ maxWidth: 140 }}
            value={s.language} onChange={(e) => update('language', e.target.value)}>
            <option value="auto">{t('settings.language.auto')}</option>
            <option value="en">English</option>
            <option value="tr">Türkçe</option>
            <option value="es">Español</option>
            <option value="de">Deutsch</option>
            <option value="fr">Français</option>
            <option value="it">Italiano</option>
            <option value="pt">Português</option>
            <option value="ja">日本語</option>
          </select>
        </Row>
      </Section>

      <Section title="Updates">
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
          ClipFlow checks the official release channel for a newer signed
          build, downloads it, verifies its signature, and relaunches.
          Nothing is sent during the check beyond a single conditional GET.
        </div>
        <button
          className="btn btn-primary"
          style={{ width: '100%' }}
          onClick={checkForUpdates}
          disabled={updateStatus === 'checking' || updateStatus === 'downloading'}
        >
          {updateStatus === 'checking' ? 'Checking…'
            : updateStatus === 'downloading' ? 'Updating…'
            : 'Check for updates'}
        </button>
        {updateMsg && (
          <div style={{
            fontSize: 11, marginTop: 8, padding: '6px 10px',
            background: updateStatus === 'error' ? 'rgba(251,113,133,0.08)' :
                        updateStatus === 'uptodate' ? 'rgba(52,211,153,0.08)' :
                        'var(--surface-2)',
            color: updateStatus === 'error' ? 'var(--danger)' : 'var(--muted)',
            borderRadius: 6,
          }}>{updateMsg}</div>
        )}
      </Section>

      <Section title="Backup">
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
          Save / restore a JSON snapshot of your history. Useful before
          resetting the database or moving to a new machine.
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" style={{ flex: 1 }} onClick={exportHistory}>
            📤 Export
          </button>
          <button className="btn" style={{ flex: 1 }} onClick={importHistory}>
            📥 Import
          </button>
        </div>
      </Section>

      <Section title={t('settings.section.about')}>
        <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.7 }}>
          <strong style={{ color: 'var(--fg)', fontSize: 13 }}>ClipFlow {DESKTOP_BUILD_TAG}</strong>
          <div style={{ marginTop: 6 }}>{t('settings.about.body')}</div>
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 4 }}>
            <a href="https://aionextensions.pages.dev/?privacy=clipflow"
               target="_blank" rel="noopener"
               style={{ color: 'var(--accent-2)' }}>Privacy policy</a>
            <a href="https://aionextensions.pages.dev"
               target="_blank" rel="noopener"
               style={{ color: 'var(--accent-2)' }}>Other AION Extensions</a>
            <a href="https://buymeacoffee.com/12hrsofficp"
               target="_blank" rel="noopener"
               style={{ color: 'var(--accent-2)' }}>☕ Buy me a coffee</a>
          </div>
          <div style={{ marginTop: 12, fontSize: 11, opacity: 0.6 }}>
            MIT licensed · End-to-end encrypted with X25519 ECDH +
            HKDF-SHA256 + AES-256-GCM · Open source ·{' '}
            No analytics, no telemetry, no remote logging.
          </div>
        </div>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card">
      <div style={{ fontSize: 12, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 10, fontWeight: 600 }}>{title}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>{children}</div>
    </div>
  );
}

function Toggle({ label, hint, value, onChange }: {
  label: string; hint?: string; value: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: 'pointer' }}>
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 2 }} />
      <div style={{ flex: 1 }}>
        <div style={{ fontSize: 13 }}>{label}</div>
        {hint && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{hint}</div>}
      </div>
    </label>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
      <div style={{ fontSize: 13 }}>{label}</div>
      {children}
    </div>
  );
}
