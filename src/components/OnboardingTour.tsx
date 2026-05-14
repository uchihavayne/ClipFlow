import React, { useState } from 'react';

/**
 * Three-step onboarding the desktop UI shows once on first launch.
 * Dismissal is persisted in localStorage so subsequent launches go
 * straight to History.
 *
 * Why three slides and not a tooltip overlay: the Tauri webview is
 * tiny (480×720) and tooltips at that scale get cramped. A full-screen
 * sequence is more legible and pairs nicely with the existing tab UI
 * underneath (we just dim it and pass-through the safe area).
 */

const ONBOARDING_KEY = 'clipflow.onboarding.done.v1';

export function shouldShowOnboarding(): boolean {
  try {
    return localStorage.getItem(ONBOARDING_KEY) !== '1';
  } catch {
    return false;
  }
}

export function markOnboardingDone() {
  try { localStorage.setItem(ONBOARDING_KEY, '1'); } catch {}
}

interface Step {
  emoji: string;
  title: string;
  body: string;
}

const STEPS: Step[] = [
  {
    emoji: '📋',
    title: 'Welcome to ClipFlow',
    body: 'Copy on your PC, paste on your phone. Files, screenshots, anything. ' +
          'Peer-to-peer over your local WiFi — no cloud, no account, ' +
          'end-to-end encrypted.',
  },
  {
    emoji: '📱',
    title: 'Pair your phone',
    body: 'Open the Pair tab. Your phone scans the QR code (or types the ' +
          '6-digit code into Safari). The first connection takes a second; ' +
          'reconnects are instant.',
  },
  {
    emoji: '✨',
    title: 'You\'re ready',
    body: 'Anything you copy is broadcast to your paired phones. From the ' +
          'phone, drop a file or type into the box to send the other way. ' +
          'No telemetry, no analytics — your data never leaves your devices.',
  },
];

export function OnboardingTour({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const last = step === STEPS.length - 1;

  function next() {
    if (last) {
      markOnboardingDone();
      onDone();
    } else {
      setStep(step + 1);
    }
  }
  function skip() {
    markOnboardingDone();
    onDone();
  }

  const s = STEPS[step]!;
  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
      backdropFilter: 'blur(8px)',
      zIndex: 200,
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 24,
    }}>
      <div style={{
        maxWidth: 380,
        width: '100%',
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 16,
        padding: 28,
        textAlign: 'center',
        boxShadow: '0 16px 48px rgba(0,0,0,0.32)',
        animation: 'tourFadeIn 240ms cubic-bezier(0.16, 1, 0.3, 1) both',
      }}>
        <div style={{ fontSize: 56, marginBottom: 12 }}>{s.emoji}</div>
        <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>{s.title}</div>
        <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.6 }}>{s.body}</div>

        {/* Progress dots */}
        <div style={{ display: 'flex', gap: 6, justifyContent: 'center', marginTop: 20 }}>
          {STEPS.map((_, i) => (
            <span key={i} style={{
              width: 7, height: 7, borderRadius: '50%',
              background: i === step ? 'var(--accent)' : 'var(--border-strong)',
              transition: 'background 200ms ease',
            }} />
          ))}
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
          <button className="btn" style={{ flex: 1 }} onClick={skip}>Skip</button>
          <button className="btn btn-primary" style={{ flex: 2 }} onClick={next}>
            {last ? 'Get started' : 'Next →'}
          </button>
        </div>
      </div>

      <style>{`
        @keyframes tourFadeIn {
          from { opacity: 0; transform: translateY(12px) scale(0.98); }
          to   { opacity: 1; transform: translateY(0) scale(1); }
        }
      `}</style>
    </div>
  );
}
