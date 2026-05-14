import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { invokeTauri } from '../lib/env';

interface PairingPayload {
  code: string;
  expires_at: number;
  url: string;
  ws_url: string;
  server_pub: string;
  qr_payload: string;
}

interface LocalEndpoint {
  ip: string;
  port: number;
  server_pub: string;
}

/** Reachability state of the local server, computed in the background
 *  so the user can see *why* a phone might fail to pair. The most common
 *  failure mode is Windows Firewall blocking inbound TCP — this panel
 *  surfaces it explicitly with a one-click fix. */
type FwStatus = 'unknown' | 'ok' | 'missing' | 'checking' | 'adding';

interface WsAttempt {
  at: number;
  remote: string;
  stage: string;
}

export function Pair() {
  const [payload, setPayload] = useState<PairingPayload | null>(null);
  const [qrSvg, setQrSvg] = useState<string>('');
  const [countdown, setCountdown] = useState<number>(0);
  const [endpoint, setEndpoint] = useState<LocalEndpoint | null>(null);
  const [fw, setFw] = useState<FwStatus>('unknown');
  const [fwError, setFwError] = useState<string>('');
  const [httpProbe, setHttpProbe] = useState<'idle' | 'probing' | 'ok' | 'fail'>('idle');
  const [httpError, setHttpError] = useState<string>('');
  const [wsAttempts, setWsAttempts] = useState<WsAttempt[]>([]);

  // Poll the server's record of recent WS attempts every 2 s. If the
  // phone is "Reconnecting" but no attempts show up here, the network
  // between phone and desktop is dropping packets — not a server bug.
  useEffect(() => {
    let alive = true;
    async function poll() {
      const list = await invokeTauri<WsAttempt[]>('get_ws_attempts');
      if (alive && list) setWsAttempts(list);
    }
    poll();
    const h = window.setInterval(poll, 2000);
    return () => { alive = false; window.clearInterval(h); };
  }, []);

  async function refresh() {
    const p = await invokeTauri<PairingPayload>('get_pairing_payload');
    if (p) {
      setPayload(p);
      const svg = await QRCode.toString(p.qr_payload, {
        type: 'svg',
        margin: 1,
        color: { dark: '#7c3aed', light: '#0f1014' },
        width: 240,
      });
      setQrSvg(svg);
    }
    const ep = await invokeTauri<LocalEndpoint>('get_local_endpoint');
    if (ep) setEndpoint(ep);
  }

  async function checkFw() {
    setFw('checking');
    try {
      const ok = await invokeTauri<boolean>('check_firewall_rule');
      setFw(ok ? 'ok' : 'missing');
    } catch (e: any) {
      setFw('missing');
      setFwError(String(e?.message ?? e));
    }
  }

  async function addFw() {
    if (!endpoint) return;
    setFw('adding');
    setFwError('');
    try {
      await invokeTauri('add_firewall_rule', { port: endpoint.port });
      // Re-check after the elevated PowerShell finishes (UAC may have been clicked).
      setTimeout(checkFw, 500);
    } catch (e: any) {
      setFwError(String(e?.message ?? e));
      setFw('missing');
    }
  }

  /** Probe our own server through a Tauri command — Rust opens a TCP
   *  connection to both 127.0.0.1:PORT (proves the server task is alive)
   *  and <lan-ip>:PORT (proves it's reachable from off-process). Doing
   *  this from Rust avoids Tauri's CSP, which would reject a webview
   *  `fetch()` to a raw http://... URL and falsely report "Failed". */
  async function probeHttp() {
    if (!endpoint) return;
    setHttpProbe('probing');
    setHttpError('');
    try {
      const ok = await invokeTauri<boolean>('probe_local_server');
      if (ok) {
        setHttpProbe('ok');
      } else {
        setHttpProbe('fail');
        setHttpError('Loopback or LAN connect failed');
      }
    } catch (e: any) {
      setHttpProbe('fail');
      setHttpError(String(e?.message ?? e));
    }
  }

  useEffect(() => { refresh(); checkFw(); }, []);

  useEffect(() => {
    if (endpoint) probeHttp();
  }, [endpoint?.port]);

  useEffect(() => {
    if (!payload) return;
    const t = setInterval(() => {
      const remaining = Math.max(0, payload.expires_at - Math.floor(Date.now() / 1000));
      setCountdown(remaining);
      if (remaining === 0) {
        refresh();
      }
    }, 1000);
    return () => clearInterval(t);
  }, [payload]);

  if (!payload) {
    return (
      <div style={{ padding: 30, textAlign: 'center', color: 'var(--muted)' }}>
        Generating pairing code…
      </div>
    );
  }

  return (
    <div>
      <div className="card" style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 12 }}>
          On your phone, scan this with your camera app:
        </div>
        <div
          style={{
            display: 'inline-block',
            padding: 14,
            background: 'var(--bg)',
            borderRadius: 12,
            border: '1px solid var(--border)',
          }}
          dangerouslySetInnerHTML={{ __html: qrSvg }}
        />

        <div style={{
          fontSize: 28, fontWeight: 700, letterSpacing: '0.08em',
          marginTop: 16, fontFamily: "'JetBrains Mono', monospace",
          color: 'var(--accent-2)',
        }}>
          {payload.code}
        </div>
        <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>
          Expires in {Math.floor(countdown / 60)}:{String(countdown % 60).padStart(2, '0')}
        </div>

        <div style={{
          marginTop: 16,
          padding: '10px 12px',
          background: 'var(--surface-2)',
          borderRadius: 8,
          fontSize: 11,
          color: 'var(--muted)',
          lineHeight: 1.5,
        }}>
          📶 Phone must be on the same WiFi network.<br/>
          🔒 Code is one-time, valid for 5 minutes.<br/>
          🔐 After pairing, everything is end-to-end encrypted.
        </div>
      </div>

      {/* ── Network diagnostics ─────────────────────────────────────
        * The single biggest source of "phone won't pair" reports is
        * Windows Firewall silently blocking inbound TCP on our port.
        * Surfacing reachability here removes 90% of the guesswork. */}
      <div className="card" style={{ marginTop: 14 }}>
        <div style={{
          fontSize: 12, fontWeight: 700, color: 'var(--muted)',
          textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 12,
        }}>
          Network status
        </div>

        {endpoint && (
          <DiagRow
            label="Server"
            value={`${endpoint.ip}:${endpoint.port}`}
            status="ok"
            hint="Random fallback if 47521 was busy"
          />
        )}

        <DiagRow
          label="HTTP reachable"
          value={
            httpProbe === 'probing' ? 'Testing…' :
            httpProbe === 'ok' ? 'Yes' :
            httpProbe === 'fail' ? `No — ${httpError || 'no response'}` :
            'Not tested'
          }
          status={
            httpProbe === 'ok' ? 'ok' :
            httpProbe === 'fail' ? 'bad' :
            'unknown'
          }
          hint={
            httpProbe === 'fail'
              ? 'Server might not be running, or Firewall is blocking this port. Add the rule below.'
              : undefined
          }
          action={
            httpProbe === 'fail' || httpProbe === 'idle'
              ? <button className="btn" style={{ fontSize: 11, padding: '4px 8px' }} onClick={probeHttp}>Retest</button>
              : null
          }
        />

        <DiagRow
          label="Firewall rule"
          value={
            fw === 'checking' ? 'Checking…' :
            fw === 'adding' ? 'Waiting for UAC consent…' :
            fw === 'ok' ? 'Allowed' :
            fw === 'missing' ? 'Missing — phone cannot connect' :
            'Unknown'
          }
          status={fw === 'ok' ? 'ok' : fw === 'missing' ? 'bad' : 'unknown'}
          hint={fw === 'missing'
            ? 'Windows is blocking inbound traffic to ClipFlow. Click Add rule — you\'ll see a UAC prompt; click Yes.'
            : fw === 'ok' ? 'Inbound TCP on this port is allowed.'
            : undefined}
          action={
            fw === 'missing' ? (
              <button className="btn btn-primary" style={{ fontSize: 11, padding: '4px 10px' }} onClick={addFw}>
                Add rule
              </button>
            ) : fw === 'ok' ? (
              <button className="btn" style={{ fontSize: 11, padding: '4px 8px' }} onClick={checkFw}>Recheck</button>
            ) : null
          }
        />

        {fwError && (
          <div style={{
            fontSize: 11, color: 'var(--danger)',
            marginTop: 8, padding: '6px 10px',
            background: 'rgba(251,113,133,0.08)', borderRadius: 6,
          }}>
            ⚠ {fwError}
          </div>
        )}

        {/* Recent WS attempts — the smoking gun for "phone says
            Reconnecting but nothing happens": if this stays empty
            while the phone is trying, the phone never reached the
            server (router AP-isolation, wrong port, …) and no amount
            of server-side fixing will help. */}
        <details style={{ marginTop: 12 }} open={wsAttempts.length === 0}>
          <summary style={{ fontSize: 11, color: 'var(--muted)', cursor: 'pointer' }}>
            Recent connection attempts ({wsAttempts.length})
          </summary>
          <div style={{
            marginTop: 8,
            maxHeight: 200,
            overflowY: 'auto',
            fontSize: 10,
            fontFamily: "'JetBrains Mono', monospace",
            color: 'var(--muted)',
          }}>
            {wsAttempts.length === 0 ? (
              <div style={{ padding: 12, textAlign: 'center', opacity: 0.6 }}>
                No connection attempts seen yet. If the phone says<br/>
                "Reconnecting…" but this list stays empty, the network<br/>
                between you is blocking the connection (router isolation,<br/>
                guest WiFi, VPN, etc).
              </div>
            ) : (
              wsAttempts.slice().reverse().map((a, i) => {
                const color = a.stage.startsWith('rejected') ? 'var(--danger)' :
                              a.stage === 'welcomed' ? 'var(--success)' :
                              'var(--muted)';
                return (
                  <div key={`${a.at}-${i}`} style={{ padding: '3px 0', borderBottom: '1px solid var(--border)' }}>
                    <span style={{ color }}>{a.stage}</span>
                    {' · '}
                    <span style={{ opacity: 0.7 }}>{a.remote}</span>
                    {' · '}
                    <span style={{ opacity: 0.5 }}>
                      {new Date(a.at * 1000).toLocaleTimeString()}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </details>

        {endpoint && (
          <details style={{ marginTop: 12 }}>
            <summary style={{ fontSize: 11, color: 'var(--muted)', cursor: 'pointer' }}>
              Test from phone manually
            </summary>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8, lineHeight: 1.6 }}>
              Open <code style={{ background: 'var(--surface-2)', padding: '2px 6px', borderRadius: 4 }}>
                http://{endpoint.ip}:{endpoint.port}/health
              </code> in your phone's browser. You should see
              {' '}<code style={{ background: 'var(--surface-2)', padding: '2px 6px', borderRadius: 4 }}>
                {'{"ok":true,"service":"clipflow"}'}
              </code>.
              <br/><br/>
              If the phone can't load it but this desktop can, the phone is on a different WiFi
              network OR the router has client-isolation enabled (common on guest WiFi).
            </div>
            <button
              className="btn"
              style={{ marginTop: 8, fontSize: 11 }}
              onClick={() => navigator.clipboard.writeText(`http://${endpoint.ip}:${endpoint.port}/health`)}
            >
              📋 Copy URL
            </button>
          </details>
        )}
      </div>

      <details style={{ marginTop: 14 }}>
        <summary style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>
          Manual entry (camera not working)
        </summary>
        <div className="card" style={{ marginTop: 8 }}>
          <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
            On your phone, open this URL in any browser:
          </div>
          <code style={{
            display: 'block',
            padding: '8px 10px',
            background: 'var(--surface-2)',
            borderRadius: 6,
            fontSize: 12,
            wordBreak: 'break-all',
            fontFamily: "'JetBrains Mono', monospace",
          }}>
            {payload.url}/#/pair?code={payload.code}&pub={payload.server_pub.slice(0, 24)}…
          </code>
          <button
            className="btn"
            style={{ marginTop: 8, width: '100%' }}
            onClick={() => navigator.clipboard.writeText(payload.qr_payload)}
          >
            📋 Copy URL
          </button>
        </div>
      </details>

      <button className="btn" style={{ width: '100%', marginTop: 14 }} onClick={refresh}>
        ↻ Generate new code
      </button>
    </div>
  );
}

function DiagRow({
  label, value, status, hint, action,
}: {
  label: string;
  value: string;
  status: 'ok' | 'bad' | 'unknown';
  hint?: string;
  action?: React.ReactNode;
}) {
  const dot =
    status === 'ok' ? 'var(--success)' :
    status === 'bad' ? 'var(--danger)' :
    'var(--muted)';
  return (
    <div style={{
      display: 'flex',
      alignItems: 'center',
      gap: 10,
      padding: '8px 0',
      borderBottom: '1px solid var(--border)',
    }}>
      <span style={{
        width: 8, height: 8, borderRadius: '50%',
        background: dot, flexShrink: 0,
      }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, color: 'var(--muted)' }}>{label}</div>
        <div style={{
          fontSize: 13, fontFamily: "'JetBrains Mono', monospace",
          color: status === 'bad' ? 'var(--danger)' : 'var(--fg)',
          overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          {value}
        </div>
        {hint && (
          <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 4, lineHeight: 1.4 }}>
            {hint}
          </div>
        )}
      </div>
      {action}
    </div>
  );
}
