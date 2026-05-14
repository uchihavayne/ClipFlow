import React, { useEffect, useState } from 'react';
import { History } from './pages/History';
import { Devices } from './pages/Devices';
import { Pair } from './pages/Pair';
import { Settings } from './pages/Settings';
import { isMobilePwa, invokeTauri } from './lib/env';
import { PwaApp } from './pages/PwaApp';
import { applyTheme, getThemePref, watchSystemTheme } from './lib/theme';
import { useT } from './lib/i18n';
import { OnboardingTour, shouldShowOnboarding } from './components/OnboardingTour';

interface PendingToast {
  kind: string;
  message: string;
  created_at: number;
}

type Tab = 'history' | 'devices' | 'pair' | 'settings';

export function App() {
  // PWA on a phone — completely different UI path.
  if (isMobilePwa()) {
    return <PwaApp />;
  }

  const [tab, setTab] = useState<Tab>('history');
  const t = useT();
  const [showTour, setShowTour] = useState<boolean>(() => shouldShowOnboarding());

  // ── Keyboard shortcuts ───────────────────────────────────────────
  // Ctrl/Cmd + 1..4 jumps to History / Devices / Pair / Settings.
  // Ctrl/Cmd + , opens Settings (the platform-standard binding).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const map: Record<string, Tab> = {
        '1': 'history', '2': 'devices', '3': 'pair', '4': 'settings', ',': 'settings',
      };
      const target = map[e.key];
      if (target) { e.preventDefault(); setTab(target); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Backend → frontend toast queue. The server pushes onto this when
  // something user-facing happens (auto-paste failed, a file arrived,
  // a peer connected). We drain it once a second and show them in the
  // bottom-right corner with a short auto-dismiss. Visible regardless
  // of which tab the user is on.
  const [toasts, setToasts] = useState<Array<PendingToast & { id: string }>>([]);

  useEffect(() => {
    applyTheme(getThemePref());
    return watchSystemTheme(() => applyTheme(getThemePref()));
  }, []);

  useEffect(() => {
    let alive = true;
    async function poll() {
      try {
        const fresh = await invokeTauri<PendingToast[]>('pop_pending_toasts');
        if (!alive || !fresh || fresh.length === 0) return;
        const stamped = fresh.map((t, i) => ({
          ...t,
          id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
        }));
        setToasts((prev) => [...prev, ...stamped].slice(-5));
        // Auto-dismiss each new toast after 6 s.
        stamped.forEach((toast) => {
          window.setTimeout(() => {
            setToasts((prev) => prev.filter((p) => p.id !== toast.id));
          }, 6000);
        });
      } catch {/* not in Tauri, e.g. unit tests */}
    }
    const handle = window.setInterval(poll, 1000);
    poll();
    return () => { alive = false; window.clearInterval(handle); };
  }, []);

  function dismissToast(id: string) {
    setToasts((prev) => prev.filter((p) => p.id !== id));
  }

  return (
    <div style={{ maxWidth: 480, margin: '0 auto', padding: '16px 16px 32px' }}>
      <Header tagline={t('app.tagline')} />

      <div className="tab-bar">
        <button className={`tab-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          📋 {t('tab.history')}
        </button>
        <button className={`tab-btn ${tab === 'devices' ? 'active' : ''}`} onClick={() => setTab('devices')}>
          📱 {t('tab.devices')}
        </button>
        <button className={`tab-btn ${tab === 'pair' ? 'active' : ''}`} onClick={() => setTab('pair')}>
          + {t('tab.pair')}
        </button>
        <button className={`tab-btn ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          ⚙
        </button>
      </div>

      {tab === 'history' && <History />}
      {tab === 'devices' && <Devices />}
      {tab === 'pair' && <Pair />}
      {tab === 'settings' && <Settings />}

      {showTour && <OnboardingTour onDone={() => setShowTour(false)} />}

      {toasts.length > 0 && (
        <div style={{
          position: 'fixed',
          right: 16,
          bottom: 16,
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          zIndex: 100,
          maxWidth: 320,
        }}>
          {toasts.map((toast) => {
            const bg = toast.kind === 'err' ? 'var(--danger)' :
                       toast.kind === 'warn' ? '#f59e0b' :
                       'var(--success)';
            return (
              <div
                key={toast.id}
                onClick={() => dismissToast(toast.id)}
                style={{
                  background: bg,
                  color: '#fff',
                  padding: '10px 14px',
                  borderRadius: 8,
                  fontSize: 13,
                  cursor: 'pointer',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  animation: 'slideIn 200ms ease-out',
                }}
              >
                {toast.message}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Bumped every time the desktop UI is reshipped. Surfaced in the header
 *  so the user can confirm at a glance that they're running the latest
 *  MSI vs. accidentally still on an older install. */
const DESKTOP_BUILD_TAG = 'desktop-c1';

function Header({ tagline }: { tagline: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 18 }}>
      <div style={{
        width: 36, height: 36, borderRadius: 9,
        background: 'linear-gradient(135deg, #7c3aed, #a78bfa)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 18,
      }}>📋</div>
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 700, fontSize: 16 }}>ClipFlow</div>
        <div style={{ fontSize: 11, color: 'var(--muted)' }}>{tagline}</div>
      </div>
      <div style={{
        fontSize: 9, color: 'var(--muted)', opacity: 0.55,
        fontFamily: "'JetBrains Mono', monospace",
      }}>
        {DESKTOP_BUILD_TAG}
      </div>
    </div>
  );
}
