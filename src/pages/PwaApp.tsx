// Mobile PWA UI — what a phone sees after scanning the desktop's QR code.
// The QR contains a URL like:  http://<desktop-ip>:<port>/#/pair?code=NNNNNN&pub=<x25519>
// The desktop serves THIS very HTML to the phone, so the phone runs the same
// React bundle. On first load we read the hash for pairing params, connect
// the WebSocket, and present a tiny "send clipboard" UI.

import React, { useEffect, useRef, useState } from 'react';
import { warmupIdentity, bytesToB64NoPad, safeRandomUUID } from '../lib/crypto';
import { ClipPayload, Transport, textToB64, b64ToText } from '../lib/transport';

/** Read a Blob as a raw byte array (Uint8Array). */
async function blobToBytes(blob: Blob): Promise<Uint8Array> {
  const buf = await blob.arrayBuffer();
  return new Uint8Array(buf);
}

/** Format byte counts for human eyes. */
function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Best-effort MIME from a filename extension. Used when the browser
 *  hands us a Blob without a `.type` (common with drag-drop). */
function guessMime(filename: string): string | null {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    heic: 'image/heic', heif: 'image/heif', svg: 'image/svg+xml',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
    pdf: 'application/pdf', zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed',
    tar: 'application/x-tar', gz: 'application/gzip',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json',
    js: 'application/javascript', ts: 'application/typescript', html: 'text/html', css: 'text/css',
    doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return map[ext] ?? null;
}

/** Re-encode any image blob (HEIC, JPEG, PNG, GIF…) to PNG bytes.
 *
 *  Why: iPhones store photos as HEIC by default, and even when the user's
 *  share-sheet hands us a file with a `.jpeg` extension Safari may still
 *  hand us a HEIC payload. Rust's `image` crate doesn't support HEIC, so
 *  the desktop side fails to decode and silently drops the clipboard
 *  write. By running it through a `<canvas>` here, Safari's native HEIC
 *  decoder converts the bitmap, and we emit a vanilla PNG every desktop
 *  in the world can handle.
 *
 *  Also resizes the long edge down to 4096px to keep payloads under the
 *  server's 8 MB cap — a 12 MP iPhone photo at full res is ~10 MB.
 */
async function reencodeAsPng(blob: Blob): Promise<{ bytes: Uint8Array; width: number; height: number; mime: string }> {
  const bitmap = await createImageBitmap(blob);
  let { width, height } = bitmap;
  // Aggressive downscale — a 12 MP iPhone photo re-encoded as
  // lossless PNG can easily hit 30–50 MB, which (a) chokes the
  // base64 transport, (b) overflows the server's inline-size budget
  // (anything over 4 MB used to go straight to disk, which made the
  // image disappear from the history thumbnail). 2048px long-edge is
  // plenty for desktop clipboard pasting + on-screen preview.
  const MAX = 2048;
  if (width > MAX || height > MAX) {
    const scale = MAX / Math.max(width, height);
    width = Math.round(width * scale);
    height = Math.round(height * scale);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d unavailable');
  // imageSmoothingQuality=high gives noticeably sharper downscales on
  // iOS Safari than the default.
  ctx.imageSmoothingEnabled = true;
  (ctx as any).imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  // Try JPEG first when the source clearly wasn't transparent — much
  // smaller payload (5–10× over lossless PNG) with no visible quality
  // loss at 0.92. Fall back to PNG if toBlob returns null (some Safari
  // versions are picky with JPEG quality params).
  const wantJpeg = !(blob.type === 'image/png' || blob.type === 'image/webp');
  const tryEncode = (type: string, quality?: number): Promise<Blob | null> =>
    new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
  let out: Blob | null = null;
  if (wantJpeg) {
    out = await tryEncode('image/jpeg', 0.92);
  }
  if (!out) {
    out = await tryEncode('image/png');
  }
  if (!out) throw new Error('canvas.toBlob returned null');
  return { bytes: await blobToBytes(out), width, height, mime: out.type || 'image/png' };
}

interface PairingArgs {
  code: string;
  pub: string;
}

function readPairingFromHash(): PairingArgs | null {
  const h = window.location.hash;
  if (!h.startsWith('#/pair')) return null;
  const q = new URLSearchParams(h.split('?')[1] ?? '');
  const code = q.get('code');
  const pub = q.get('pub');
  if (code && pub) return { code, pub };
  return null;
}

const PEER_ID_KEY = 'clipflow.peer.id';
const PEER_NAME_KEY = 'clipflow.peer.name';
const SERVER_PUB_KEY = 'clipflow.server.pub';
/** One-shot stash for the pairing code parsed from the QR's URL hash.
 *  We move it out of the URL fragment immediately so Safari doesn't keep
 *  re-feeding the same (eventually expired) code on every reload. Once
 *  the server says 'welcome', we delete it — the pub key alone is enough
 *  for subsequent reconnects. */
const PENDING_CODE_KEY = 'clipflow.pending.code';
/** Set the first time the server says 'welcome'. Tells us this peer
 *  has been registered, so subsequent reconnects don't need a fresh
 *  pairing code (the server will accept us by peer_id alone). */
const PAIRED_OK_KEY = 'clipflow.paired.ok';

export function PwaApp() {
  const [status, setStatus] = useState<'init' | 'pairing' | 'connected' | 'failed' | 'disconnected'>('init');
  const [statusMsg, setStatusMsg] = useState<string>('');
  const [history, setHistory] = useState<ClipPayload[]>([]);
  const [draft, setDraft] = useState('');
  /** Has the user picked a nickname for this phone? Seeded synchronously
   *  from localStorage so the first render already knows which screen to
   *  show — no flash of pairing UI before the name prompt. Bumped after
   *  saveName() so the init effect re-runs without a full page reload. */
  const [nameVersion, setNameVersion] = useState(0);
  const hasName = !!(typeof localStorage !== 'undefined' && localStorage.getItem(PEER_NAME_KEY));
  const [needName, setNeedName] = useState(!hasName);
  const [nameDraft, setNameDraft] = useState('My Phone');

  /** Manual pairing flow — for users who can't scan the QR (camera
   *  permission denied, phone-on-PC-on-same-screen, etc). The phone
   *  opens `http://<desktop-ip>:<port>` directly, no URL hash, then
   *  types the 6-digit code shown on the desktop's Pair tab. */
  const [needCode, setNeedCode] = useState(false);
  const [codeDraft, setCodeDraft] = useState('');
  const [serverPubFromHttp, setServerPubFromHttp] = useState<string | null>(null);
  const [pairProbeError, setPairProbeError] = useState<string>('');
  // Visible step breadcrumb — surfaces in UI so we can tell where the
  // async setup halted when "Loading…" persists.
  const [step, setStep] = useState<string>('boot');
  const transportRef = useRef<Transport | null>(null);

  /** Timing helper — every step gets two numbers next to it:
   *    `+Nms`  : time since the previous step (where the wait happened)
   *    `Tms`   : total elapsed since boot
   *  When pairing feels "slow", these tell us *which* step is slow, not
   *  the whole pipeline. Makes the breadcrumb a profiler.
   */
  const stepClock = useRef<{ start: number; last: number }>({ start: 0, last: 0 });
  /** Persistent log of every status event the transport fires. Surfaced
   *  at the bottom of the screen — when pairing flickers ("pairing
   *  failed" appearing for a fraction of a second), the log freezes
   *  the trail so the user can read what actually happened. */
  const [eventLog, setEventLog] = useState<string[]>([]);
  function stepTimed(label: string) {
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    if (!stepClock.current.start) stepClock.current.start = now;
    const sincePrev = Math.round(now - stepClock.current.last);
    const sinceStart = Math.round(now - stepClock.current.start);
    stepClock.current.last = now;
    const line = `${label} +${sincePrev}ms /${sinceStart}ms`;
    setStep(line);
    setEventLog((prev) => [...prev.slice(-19), line]);
  }

  /** PWA build identifier — bump on every JS deploy so it's obvious when
   *  the phone has the latest bundle vs a stale service-worker cache. */
  const BUILD_TAG = '1.0.0-b25';

  /** Transient toast (auto-clears after 2.5s). Used to confirm "Sent ✓"
   *  on the phone — important because the user has no other signal that
   *  the encrypted frame actually left the device. */
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; msg: string } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  function showToast(kind: 'ok' | 'err', msg: string) {
    setToast({ kind, msg });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2500);
  }

  /** Separate refs so the 🖼️ button gets a photo-only picker (iOS
   *  shows the photo library directly) and the 📎 button gets a
   *  generic file picker that can browse iCloud Drive / Files. */
  const imagePickerRef = useRef<HTMLInputElement | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const [sentCount, setSentCount] = useState(0);

  /** Timer handle for the "delay showing Reconnecting…" grace window.
   *  Short network blips (Safari resume, ws:open timeout retry, etc)
   *  routinely resolve in well under a second — surfacing them as
   *  status flicker makes the UI feel broken even when everything is
   *  fine. We defer the UI change for 1.5 s; if a fresh 'open' lands
   *  inside that window we cancel and the user sees an unbroken
   *  "Connected" the whole time. */
  const disconnectGraceRef = useRef<number | null>(null);

  useEffect(() => {
    // ── Self-update probe ─────────────────────────────────────────
    // First thing on every boot: ask the desktop what build it's on
    // and compare to ours. If they disagree, the user installed a new
    // MSI but Safari served us a stale bundle from cache — we reload
    // and the new cache headers (no-cache on index.html) ensure the
    // next page load fetches fresh. This is what makes the "install
    // new MSI, phone auto-updates" promise actually true.
    //
    // We only force one reload per session per mismatch so we can't
    // get stuck in a reload loop if something's genuinely wrong.
    (async () => {
      try {
        const res = await fetch(`http://${window.location.host}/version`, {
          cache: 'no-store',
        });
        if (!res.ok) return;
        const info = await res.json();
        if (info?.server_build && info.server_build !== BUILD_TAG) {
          const flagKey = 'clipflow.last-reload-build';
          const lastReload = sessionStorage.getItem(flagKey);
          if (lastReload !== info.server_build) {
            sessionStorage.setItem(flagKey, info.server_build);
            console.warn(
              `[ClipFlow] bundle mismatch (us=${BUILD_TAG} server=${info.server_build}) — reloading`,
            );
            // Append a cache-buster so even an aggressive intermediary
            // proxy is forced to refetch index.html.
            const url = new URL(window.location.href);
            url.searchParams.set('_v', info.server_build);
            window.location.replace(url.toString());
            return;
          }
        }
      } catch {/* offline or pre-server probe; let normal pairing flow surface the error */}
    })();

    if (needName) return;

    (async () => {
      // 1. Resolve identity. `warmupIdentity()` was already kicked off at
      //    module load (see main.tsx), so on the second+ render this
      //    awaits a settled Promise and returns instantly.
      stepClock.current = { start: 0, last: 0 }; // reset clock for this run
      stepTimed('crypto:probe');
      const cryptoInfo = {
        secureContext: typeof isSecureContext !== 'undefined' ? isSecureContext : 'unknown',
        hasSubtle: !!globalThis.crypto?.subtle,
        randomValues: typeof globalThis.crypto?.getRandomValues === 'function',
      };
      console.log('[ClipFlow PWA] crypto env:', cryptoInfo);

      let identity;
      try {
        stepTimed('crypto:identity');
        identity = await warmupIdentity();
        stepTimed('crypto:identity-ok');
      } catch (e: any) {
        setStatus('failed');
        setStatusMsg(`Crypto failed: ${e?.message ?? e} | env=${JSON.stringify(cryptoInfo)}. Tip: clear PWA cache then reload.`);
        return;
      }

      // 2. Peer name (we know it exists — `needName` short-circuit above).
      const nickname = localStorage.getItem(PEER_NAME_KEY) || 'My Phone';

      // 3. Resolve peer ID (stable across reconnections)
      stepTimed('peer:id');
      let peerId = localStorage.getItem(PEER_ID_KEY);
      if (!peerId) {
        peerId = safeRandomUUID();
        localStorage.setItem(PEER_ID_KEY, peerId);
      }

      // 4. Resolve server pub + pairing code.
      //
      //    Three paths feed into the pairing UI now:
      //      (a) QR scanned → URL hash carries `code` + `pub`
      //      (b) Reconnect → localStorage has both from last time
      //      (c) Manual → user typed the URL into Safari, no hash,
      //          no localStorage. We hit /pair-info to fetch the
      //          server's pub, then prompt the user for the code.
      //
      //    Critically we always fetch /pair-info too — it doubles as
      //    the "is the server even reachable" check. If this call
      //    fails the WS attempt will definitely fail, and the user
      //    sees "no /pair-info" rather than a vague "Reconnecting…".
      stepTimed('pairing:read-hash');
      const pairing = readPairingFromHash();
      if (pairing) {
        // Move the QR data OUT of the URL fragment so Safari doesn't
        // re-feed the same (eventually expired) code on every reload.
        localStorage.setItem(SERVER_PUB_KEY, pairing.pub);
        localStorage.setItem(PENDING_CODE_KEY, pairing.code);
        try {
          window.history.replaceState(null, '', window.location.pathname);
        } catch {}
      }

      // Trust localStorage for already-paired peers (the hot path —
       // every reconnect after the first). Only hit /pair-info when we
       // don't have a pub yet or the user is mid-manual-pair.
      let serverPub = localStorage.getItem(SERVER_PUB_KEY);
      const alreadyPaired = !!localStorage.getItem(PAIRED_OK_KEY);
      if (!serverPub || !alreadyPaired) {
        stepTimed('pairing:fetch-pair-info');
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 2000);
          const res = await fetch(`http://${window.location.host}/pair-info`, {
            signal: ctrl.signal, cache: 'no-store',
          });
          clearTimeout(t);
          if (res.ok) {
            const info = await res.json();
            if (info?.server_pub) {
              serverPub = info.server_pub;
              localStorage.setItem(SERVER_PUB_KEY, info.server_pub);
              setServerPubFromHttp(info.server_pub);
            }
            stepTimed(`pairing:pair-info-ok`);
          } else {
            stepTimed(`pairing:pair-info-bad status=${res.status}`);
          }
        } catch (e: any) {
          stepTimed(`pairing:pair-info-fail ${e?.message ?? e}`);
          setPairProbeError(String(e?.message ?? e));
        }
      } else {
        stepTimed('pairing:reuse-cached-pub');
      }

      const pendingCode = localStorage.getItem(PENDING_CODE_KEY) ?? undefined;

      if (!serverPub) {
        setStatus('failed');
        setStatusMsg('No pairing info. Open the desktop\'s Pair tab and check that your phone is on the same WiFi.');
        return;
      }

      // No code on file AND no record of a prior successful pair?
      // → manual entry. The user typed the URL by hand; show the
      // 6-digit code input.
      const hasPriorPairing = !!localStorage.getItem(PAIRED_OK_KEY);
      if (!pendingCode && !hasPriorPairing) {
        setNeedCode(true);
        stepTimed('pairing:need-code');
        return;
      }

      // 5. HTTP health probe before WS. The PWA bundle itself loaded
      //    over HTTP so we *know* HTTP works at page-load time, but the
      //    network can change underneath us (phone switched WiFi, mDNS
      //    failed and we re-derived a stale IP, etc). Running a small
      //    GET /health here labels each attempt either "http-ok" or
      //    "http-fail" in the log — when HTTP itself fails, no point
      //    even trying the WebSocket. This is what tells the user
      //    "firewall blocked you" vs "server side bug".
      stepTimed('http:probe');
      const probeUrl = `http://${window.location.host}/health`;
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        const res = await fetch(probeUrl, { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(t);
        if (res.ok) {
          stepTimed('http:probe-ok');
        } else {
          stepTimed(`http:probe-bad status=${res.status}`);
        }
      } catch (e: any) {
        stepTimed(`http:probe-fail ${e?.message ?? e}`);
        // We continue to the WS attempt anyway — onclose with code 1006
        // and timeout has already been our trusted signal for this case.
        // But surfacing the http failure in the log first makes the
        // diagnosis obvious: "you can't even GET, no chance for WS".
      }

      // 6. Connect
      const wsUrl = `ws://${window.location.host}/ws`;
      stepTimed(`ws:connect ${wsUrl}`);
      setStatus('pairing');
      const transport = new Transport({
        wsUrl,
        identity,
        me: {
          id: peerId,
          nickname,
          kind: detectKind(),
          publicKey: bytesToB64NoPad(identity.publicKey),
        },
        serverPub,
        pairingCode: pendingCode,
        onClip: (clip) => {
          setHistory((prev) => [clip, ...prev].slice(0, 50));
          if (clip.content_type.startsWith('text/') && clip.bytes_b64) {
            // Try to write to phone clipboard (iOS will only allow on user gesture, so show a toast).
            try {
              navigator.clipboard.writeText(b64ToText(clip.bytes_b64));
            } catch {}
          }
        },
        onStatus: (s, extra) => {
          stepTimed(`ws:${s}${extra ? ' ' + extra : ''}`);
          if (s === 'open') {
            // Cancel any pending "show Reconnecting after 1.5 s" timer.
            // A short blip that resolves before the grace window expires
            // never reaches the UI — the user sees a constant "Connected".
            if (disconnectGraceRef.current != null) {
              window.clearTimeout(disconnectGraceRef.current);
              disconnectGraceRef.current = null;
            }
            setStatus('connected');
            setStatusMsg('');
            localStorage.removeItem(PENDING_CODE_KEY);
            localStorage.setItem(PAIRED_OK_KEY, '1');
            if (window.location.hash.includes('pair')) {
              window.history.replaceState(null, '', window.location.pathname);
            }
          } else if (s === 'pairing-failed') {
            // STICKY failure — don't let a later 'connecting' overwrite
            // the actual reason (invalid code? expired?).
            setStatus('failed');
            setStatusMsg(extra ?? 'pairing failed');
          } else if (s === 'closed') {
            // Don't immediately flip to "Reconnecting…" — most network
            // blips resolve in well under a second. Wait 3 s; if a
            // fresh 'open' arrives first we cancel and the user sees
            // an unbroken "Connected" the whole time. Polish > truth.
            if (disconnectGraceRef.current == null) {
              disconnectGraceRef.current = window.setTimeout(() => {
                disconnectGraceRef.current = null;
                setStatus((cur) => (cur === 'failed' ? cur : 'disconnected'));
                if (extra) setStatusMsg((cur) => cur || extra);
              }, 3000);
            }
          }
        },
      });
      transportRef.current = transport;
      try {
        await transport.connect();
      } catch (e: any) {
        setStatus('failed');
        setStatusMsg(`Connect failed: ${e?.message ?? e}`);
      }
    })();

    // iOS Safari is aggressive: when the tab is backgrounded (phone locked,
    // user switches apps, address bar covers the page) the WebSocket gets
    // suspended. When the user comes back, the socket is often half-dead —
    // onclose fires only when we actually try to send, so the UI sits at
    // "Pairing…" indefinitely. Whenever the page becomes visible again,
    // force the transport to reconnect if it isn't open.
    async function onVisibility() {
      if (document.visibilityState !== 'visible') return;
      const t = transportRef.current;
      if (!t) return;
      // Two-tier check on resume:
      //   1. If the WS isn't even OPEN, kick off a reconnect right away.
      //   2. If it claims to be OPEN, send a ping with a 1.5 s deadline.
      //      Safari very often hands us a zombie socket here; only the
      //      ping round-trip can tell us whether it's actually alive.
      t.reconnectIfStale('visibility');
      try {
        const alive = await t.probeLiveness(1500);
        if (!alive) {
          stepTimed('visibility:probe-failed → forcing reconnect');
          t.reconnectIfStale('visibility-ping-timeout');
        } else {
          stepTimed('visibility:probe-ok');
        }
      } catch (e: any) {
        // BUG-FIX (audit #6): the previous version swallowed this
        // exception silently. If `probeLiveness` threw — e.g. session
        // key was nuked by a parallel reconnect — the UI would happily
        // keep showing "Connected" while the transport was actually
        // dead. Force a reconnect on any throw.
        stepTimed(`visibility:probe-threw ${e?.message ?? e}`);
        t.reconnectIfStale('visibility-probe-threw');
      }
    }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onVisibility);
    window.addEventListener('focus', onVisibility);
    window.addEventListener('online', onVisibility);

    // Background heartbeat — every 1 s ask the transport whether it's
    // genuinely healthy. Combined with the 2.5 s "stale CONNECTING"
    // threshold, the worst case is ~3.5 s between a Safari hang and a
    // forced reconnect. With the session-key cache the reconnect itself
    // is sub-second, so the user perceives "smooth" rather than "stuck".
    const healthInterval = window.setInterval(() => {
      transportRef.current?.reconnectIfStale('heartbeat');
    }, 1000);

    return () => {
      transportRef.current?.close();
      transportRef.current = null;
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onVisibility);
      window.removeEventListener('focus', onVisibility);
      window.removeEventListener('online', onVisibility);
      window.clearInterval(healthInterval);
      if (disconnectGraceRef.current != null) {
        window.clearTimeout(disconnectGraceRef.current);
        disconnectGraceRef.current = null;
      }
    };
    // Re-runs whenever the user finishes the name prompt (saveName bumps
    // nameVersion). No full page reload needed — far snappier than the
    // previous location.reload() approach which restarted everything,
    // including the noble warmup we just paid for.
  }, [needName, nameVersion, needCode]);

  /** Called when the user types the 6-digit code from the desktop's Pair
   *  tab and presses Connect. Stash the code in localStorage so the init
   *  effect (which already knows how to send a code in Hello) picks it up
   *  on the next run. */
  function submitCode() {
    const code = codeDraft.replace(/\s+/g, '').trim();
    if (!/^\d{4,8}$/.test(code)) {
      showToast('err', 'Enter the digit code shown on the desktop');
      return;
    }
    localStorage.setItem(PENDING_CODE_KEY, code);
    setCodeDraft('');
    setNeedCode(false);
    setStatus('init');
    setStatusMsg('');
  }

  function saveName() {
    if (!nameDraft.trim()) return;
    localStorage.setItem(PEER_NAME_KEY, nameDraft.trim());
    setNeedName(false);
    setNameVersion((v) => v + 1);
  }

  async function sendText() {
    if (!draft.trim() || !transportRef.current) return;
    try {
      await transportRef.current.sendClip('text/plain', textToB64(draft), draft.slice(0, 200));
      setSentCount((n) => n + 1);
      showToast('ok', 'Sent to desktop ✓');
      setDraft('');
    } catch (e: any) {
      // Most common cause: WebSocket closed mid-send (phone screen locked,
      // network blip). Show the cause so the user knows what to retry.
      showToast('err', `Send failed: ${e?.message ?? e}`);
    }
  }

  async function sendCurrentClipboard() {
    try {
      // iOS Safari blocks readText outside a direct user gesture, but this
      // function is always called from a button onClick so the gesture is
      // intact. Permission prompt may still appear on first call.
      const text = await navigator.clipboard.readText();
      if (!text) {
        showToast('err', 'Clipboard is empty');
        return;
      }
      if (transportRef.current) {
        await transportRef.current.sendClip('text/plain', textToB64(text), text.slice(0, 200));
        setSentCount((n) => n + 1);
        showToast('ok', `Sent ${text.length} chars ✓`);
      }
    } catch (e: any) {
      showToast('err', `Clipboard blocked: ${e?.message ?? e}. Paste into the box instead.`);
    }
  }

  /** Send any Blob — image, video, PDF, ZIP, audio, anything. Images
   *  go through canvas re-encoding so iPhone HEIC photos land as PNG
   *  the Rust side can decode for the OS clipboard. Everything else is
   *  shipped as-is and saved by the desktop to Downloads/ClipFlow/.
   *
   *  No client-side size cap. The wire format (base64-over-WebSocket)
   *  handles arbitrary sizes; the only constraint is whatever the
   *  desktop sets as its hard ceiling (currently 200 MB to keep memory
   *  reasonable for the in-memory decrypt path). */
  async function sendBlob(blob: Blob, filename: string) {
    if (!transportRef.current) {
      showToast('err', 'Not connected');
      return;
    }

    const isImage = blob.type.startsWith('image/');
    const sizeStr = humanSize(blob.size);

    try {
      // 1. Heavy upload UX: show progress toast immediately.
      showToast('ok', `Preparing ${filename} (${sizeStr})…`);

      // 2. Image branch — re-encode to PNG so Rust's `image` crate (no
      //    HEIC support) can decode it for arboard. Anything else
      //    travels as raw bytes.
      let bytes: Uint8Array;
      let contentType: string;
      let preview: string;
      if (isImage) {
        const out = await reencodeAsPng(blob);
        bytes = out.bytes;
        contentType = out.mime; // image/jpeg most of the time, image/png if transparent source
        preview = `${filename} · ${out.width}×${out.height} · ${humanSize(bytes.length)}`;
      } else {
        bytes = await blobToBytes(blob);
        contentType = blob.type || guessMime(filename) || 'application/octet-stream';
        preview = `${filename} · ${sizeStr}`;
      }

      showToast('ok', `Encrypting & sending (${humanSize(bytes.length)})…`);

      const b64 = bytesToB64NoPad(bytes);
      // sendClip now waits for the desktop's ACK before resolving, so
      // this `await` doesn't return until the server has actually
      // received + stored the bytes. A 30 s timeout inside transport
      // will throw if the desktop never acknowledges — much better
      // than the previous "Sent ✓" that lied about delivery.
      const ack = await transportRef.current.sendClip(contentType, b64, preview, filename);
      setSentCount((n) => n + 1);
      showToast('ok', `Sent ${filename} ✓ (${humanSize(ack.bytes_received)} received)`);
    } catch (e: any) {
      showToast('err', `Send failed: ${e?.message ?? e}`);
    }
  }

  /** Hidden <input type=file> handler. Accepts ANY file type. */
  async function onPickFile(ev: React.ChangeEvent<HTMLInputElement>) {
    const f = ev.target.files?.[0];
    ev.target.value = ''; // allow re-picking the same file
    if (!f) return;
    await sendBlob(f, f.name || 'file');
  }

  /** Allow pasting an image directly into the textarea. iOS Safari supports
   *  this via the share-sheet "Copy" then long-press paste in the field. */
  async function onTextareaPaste(ev: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          ev.preventDefault();
          await sendBlob(blob, `pasted-${Date.now()}.png`);
          return;
        }
      }
    }
    // Otherwise let the textarea handle the paste normally.
  }

  if (needName) {
    return (
      <div style={{ padding: 24, maxWidth: 420, margin: '0 auto' }}>
        <h2>📋 ClipFlow</h2>
        <p style={{ color: 'var(--muted)', fontSize: 14, marginBottom: 18 }}>
          What should this phone be called on your desktop?
        </p>
        <input
          className="field"
          style={{ fontSize: 16, padding: '12px 14px' }}
          value={nameDraft}
          onChange={(e) => setNameDraft(e.target.value)}
          placeholder="e.g. My iPhone"
          autoFocus
        />
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 14, height: 48 }} onClick={saveName}>
          Continue
        </button>
      </div>
    );
  }

  if (needCode) {
    return (
      <div style={{ padding: 24, maxWidth: 420, margin: '0 auto' }}>
        <h2 style={{ marginTop: 0 }}>📋 Pair with desktop</h2>
        <p style={{ color: 'var(--muted)', fontSize: 14, marginBottom: 18, lineHeight: 1.5 }}>
          On your desktop, open the <strong>+ Pair</strong> tab. A 6-digit code is
          shown under the QR — type it here.
        </p>
        {serverPubFromHttp ? (
          <div style={{
            fontSize: 11, color: 'var(--success)', marginBottom: 14,
            padding: '8px 12px', background: 'rgba(52,211,153,0.08)', borderRadius: 8,
          }}>
            ✓ Desktop reachable at <code>{window.location.host}</code>
          </div>
        ) : (
          <div style={{
            fontSize: 11, color: 'var(--danger)', marginBottom: 14,
            padding: '8px 12px', background: 'rgba(251,113,133,0.08)', borderRadius: 8,
          }}>
            ⚠ Could not reach desktop at <code>{window.location.host}</code>
            {pairProbeError && <div style={{ marginTop: 4, fontSize: 10, opacity: 0.7 }}>
              {pairProbeError}
            </div>}
            <div style={{ marginTop: 6, opacity: 0.8 }}>
              Make sure the phone is on the same WiFi as the desktop, and the desktop
              shows a green "Firewall: Allowed" line in its Pair tab.
            </div>
          </div>
        )}
        <input
          className="field"
          style={{ fontSize: 24, padding: '14px 16px', textAlign: 'center',
                   letterSpacing: '0.3em', fontFamily: "'JetBrains Mono', monospace" }}
          value={codeDraft}
          onChange={(e) => setCodeDraft(e.target.value.replace(/[^0-9]/g, '').slice(0, 8))}
          placeholder="000000"
          inputMode="numeric"
          pattern="[0-9]*"
          autoFocus
          onKeyDown={(e) => { if (e.key === 'Enter') submitCode(); }}
        />
        <button
          className="btn btn-primary"
          style={{ width: '100%', marginTop: 14, height: 48 }}
          onClick={submitCode}
          disabled={!serverPubFromHttp || codeDraft.length < 4}
        >
          Connect
        </button>
        <details style={{ marginTop: 24 }}>
          <summary style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>
            Connection log ({eventLog.length})
          </summary>
          <div style={{
            marginTop: 8, fontFamily: "'JetBrains Mono', monospace",
            fontSize: 10, color: 'var(--muted)',
            maxHeight: 200, overflowY: 'auto',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {eventLog.map((l, i) => <div key={i}>{i + 1}. {l}</div>)}
          </div>
        </details>
        <div style={{ fontSize: 9, color: 'var(--muted)', opacity: 0.5, marginTop: 18, textAlign: 'center', fontFamily: "'JetBrains Mono', monospace" }}>
          build {BUILD_TAG}
        </div>
      </div>
    );
  }

  return (
    <div style={{
      padding: 'env(safe-area-inset-top) 16px env(safe-area-inset-bottom)',
      maxWidth: 480, margin: '0 auto',
    }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '14px 0' }}>
        <div style={{
          width: 36, height: 36, borderRadius: 9,
          background: 'linear-gradient(135deg, #7c3aed, #a78bfa)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 18,
        }}>📋</div>
        <div style={{ flex: 1 }}>
          <div style={{ fontWeight: 700 }}>ClipFlow</div>
          <div style={{ fontSize: 11, color: 'var(--muted)' }}>
            <StatusDot status={status} /> {statusLabel(status, statusMsg)}
          </div>
          {/* Debug breadcrumb — only shown when something actually
              needs debugging. In the happy path the user never sees
              "step: ws:connected +Xms" telemetry. */}
          {(status === 'failed' || status === 'disconnected' ||
            window.location.search.includes('debug')) && (
            <div style={{ fontSize: 9, color: 'var(--muted)', opacity: 0.55, fontFamily: "'JetBrains Mono', monospace", marginTop: 2 }}>
              {step} · build {BUILD_TAG}
            </div>
          )}
        </div>
      </header>

      {status === 'failed' && (
        <div className="card" style={{ borderColor: 'var(--danger)', marginBottom: 14 }}>
          <strong style={{ color: 'var(--danger)' }}>Pairing failed</strong>
          <div style={{ fontSize: 13, marginTop: 6 }}>{statusMsg}</div>
          <button
            className="btn"
            style={{ marginTop: 10 }}
            onClick={() => {
              // Re-run the init effect without a full page reload.
              setStatus('init');
              setStatusMsg('');
              setNameVersion((v) => v + 1);
            }}
          >
            Try again
          </button>
        </div>
      )}

      <div className="card" style={{ marginBottom: 14 }}>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8, display: 'flex', justifyContent: 'space-between' }}>
          <span>Send clipboard to desktop</span>
          {sentCount > 0 && <span style={{ opacity: 0.7 }}>{sentCount} sent</span>}
        </div>
        <textarea
          className="field"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={onTextareaPaste}
          placeholder="Type or paste here…"
          rows={3}
          style={{ resize: 'vertical', fontSize: 14 }}
        />
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button
            className="btn btn-primary"
            style={{ flex: 1, height: 44 }}
            onClick={sendText}
            disabled={!draft.trim() || status !== 'connected'}
          >
            📤 Send to desktop
          </button>
          <button
            className="btn"
            style={{ height: 44, width: 44 }}
            onClick={sendCurrentClipboard}
            disabled={status !== 'connected'}
            title="Send current clipboard"
          >
            📋
          </button>
          <button
            className="btn"
            style={{ height: 44, width: 44 }}
            onClick={() => imagePickerRef.current?.click()}
            disabled={status !== 'connected'}
            title="Send a photo / image"
          >
            🖼️
          </button>
          <button
            className="btn"
            style={{ height: 44, width: 44 }}
            onClick={() => filePickerRef.current?.click()}
            disabled={status !== 'connected'}
            title="Send any file (PDF, video, ZIP, …)"
          >
            📎
          </button>
          <input
            ref={imagePickerRef}
            type="file"
            accept="image/*"
            onChange={onPickFile}
            style={{ display: 'none' }}
          />
          <input
            ref={filePickerRef}
            type="file"
            accept="*/*"
            onChange={onPickFile}
            style={{ display: 'none' }}
          />
        </div>
        <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 8, opacity: 0.6 }}>
          Tip: long-press the box above to paste an image directly. Any file type works.
        </div>
      </div>

      {toast && (
        <div
          key={toast.msg}
          style={{
            position: 'fixed',
            left: '50%',
            bottom: 'calc(env(safe-area-inset-bottom, 0) + 24px)',
            background: toast.kind === 'ok' ? 'var(--success, #16a34a)' : 'var(--danger, #dc2626)',
            color: 'white',
            padding: '12px 20px',
            borderRadius: 24,
            fontSize: 13,
            fontWeight: 600,
            maxWidth: '88%',
            textAlign: 'center',
            boxShadow: '0 8px 28px rgba(0,0,0,0.22), 0 2px 6px rgba(0,0,0,0.1)',
            zIndex: 50,
            // Inline animation via the CSS keyframes added in styles.css.
            // Re-keying on `toast.msg` causes React to remount and the
            // animation to re-run for each new toast.
            animation: 'toastSlideIn 220ms cubic-bezier(0.16, 1, 0.3, 1) both',
            // Hint the browser this element is going to move so the
            // first frame doesn't repaint mid-transition.
            willChange: 'transform, opacity',
          }}
        >
          {toast.msg}
        </div>
      )}

      {/* Connection log — only renders when something interesting has
        * gone wrong, or when the user explicitly asks via ?debug.
        * Diamond UX: a working app should not advertise its plumbing. */}
      {eventLog.length > 0 && (status === 'failed' || status === 'disconnected' ||
        window.location.search.includes('debug')) && (
        <details className="card" style={{ marginBottom: 14, fontSize: 11 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
            Connection log ({eventLog.length})
          </summary>
          <div style={{
            marginTop: 8,
            fontFamily: "'JetBrains Mono', monospace",
            fontSize: 10, color: 'var(--muted)',
            maxHeight: 180, overflowY: 'auto',
            whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          }}>
            {eventLog.map((l, i) => <div key={i}>{i + 1}. {l}</div>)}
          </div>
          <button
            className="btn"
            style={{ marginTop: 6, padding: '4px 8px', fontSize: 10 }}
            onClick={() => setEventLog([])}
          >Clear log</button>
        </details>
      )}

      <div className="card">
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 10 }}>From desktop ({history.length})</div>
        {history.length === 0 ? (
          <div style={{ fontSize: 13, color: 'var(--muted)', textAlign: 'center', padding: 16 }}>
            Copy something on your desktop — it appears here.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {history.map((c) => (
              <HistoryRow key={c.id} clip={c} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function detectKind(): 'phone' | 'tablet' | 'desktop' {
  const w = window.innerWidth;
  if (w < 600) return 'phone';
  if (w < 1100) return 'tablet';
  return 'desktop';
}

function statusLabel(s: string, msg: string): string {
  // Minimal, brand-quiet language. The dot colour does most of the
  // talking — text is for the rare cases the user actually needs to
  // act on it.
  if (s === 'init') return 'Connecting';
  if (s === 'pairing') return 'Connecting';
  if (s === 'connected') return 'Connected';
  if (s === 'disconnected') return 'Reconnecting';
  if (s === 'failed') return msg || 'Failed';
  return s;
}

function StatusDot({ status }: { status: string }) {
  const color =
    status === 'connected' ? 'var(--success)' :
    status === 'failed' ? 'var(--danger)' :
    status === 'disconnected' ? '#f59e0b' :   // warning amber, not red — disconnect is recoverable
    'var(--muted)';
  // Animate while we're working on it; settle to a steady dot when
  // we know the answer either way (Connected or Failed).
  const animate = status === 'init' || status === 'pairing' || status === 'disconnected';
  return (
    <span
      className={`status-dot${animate ? ' pulse' : ''}`}
      style={{
        display: 'inline-block', width: 8, height: 8, borderRadius: '50%',
        background: color, marginRight: 6, verticalAlign: 'middle',
        boxShadow: status === 'connected' ? '0 0 6px rgba(52, 211, 153, 0.5)' : 'none',
      }}
    />
  );
}

async function copyClip(c: ClipPayload) {
  if (c.content_type.startsWith('text/') && c.bytes_b64) {
    try {
      await navigator.clipboard.writeText(b64ToText(c.bytes_b64));
    } catch {}
  }
  // Images: phone clipboard image-write is not supported across iOS / Android
  // browsers, so the user has to long-press the <img> and use "Save Image" or
  // "Share". HistoryRow renders the image directly to make that affordance
  // obvious.
}

/** One row in the "From desktop" list. Three modes:
 *   - text: preview line, tap to copy to phone clipboard
 *   - image: inline preview, long-press to save
 *   - file (PDF/video/ZIP/...): icon + name + size + Download button
 *     that triggers a normal browser download to the phone's Downloads.
 */
function HistoryRow({ clip }: { clip: ClipPayload }) {
  const isImage = clip.content_type.startsWith('image/');
  const isText = clip.content_type.startsWith('text/');
  const isVideo = clip.content_type.startsWith('video/');
  const isAudio = clip.content_type.startsWith('audio/');

  // Build an object-URL once per render — we keep it short-lived because
  // the list is capped at 50 items so the memory churn is bounded.
  const [objUrl, setObjUrl] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!clip.bytes_b64) return;
    try {
      const bin = atob(clip.bytes_b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (clip.bytes_b64.length % 4)) % 4));
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      const blob = new Blob([arr as BlobPart], { type: clip.content_type });
      const url = URL.createObjectURL(blob);
      setObjUrl(url);
      return () => URL.revokeObjectURL(url);
    } catch {
      setObjUrl(null);
    }
  }, [clip.id, clip.bytes_b64, clip.content_type]);

  function download() {
    if (!objUrl) return;
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = clip.filename || `clipflow-${clip.id.slice(0, 8)}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  if (isText) {
    return (
      <div className="history-item" onClick={() => copyClip(clip)}>
        <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {clip.preview ?? (clip.bytes_b64 ? b64ToText(clip.bytes_b64) : '(text)')}
        </div>
        <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 4 }}>tap to copy</div>
      </div>
    );
  }

  if (isImage && objUrl) {
    return (
      <div className="history-item">
        <img
          src={objUrl}
          alt={clip.preview ?? 'image'}
          style={{
            width: '100%',
            maxHeight: 280,
            objectFit: 'contain',
            borderRadius: 6,
            background: 'rgba(0,0,0,0.04)',
          }}
        />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
          <div style={{ fontSize: 10, color: 'var(--muted)' }}>
            {clip.preview ?? 'image'} · long-press to save
          </div>
          <button className="btn" style={{ padding: '4px 10px', fontSize: 11 }} onClick={download}>
            ⬇ Save
          </button>
        </div>
      </div>
    );
  }

  if (isVideo && objUrl) {
    return (
      <div className="history-item">
        <video src={objUrl} controls style={{ width: '100%', borderRadius: 6, background: '#000' }} />
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
          <div style={{ fontSize: 10, color: 'var(--muted)' }}>{clip.filename ?? clip.preview}</div>
          <button className="btn" style={{ padding: '4px 10px', fontSize: 11 }} onClick={download}>
            ⬇ Save
          </button>
        </div>
      </div>
    );
  }

  if (isAudio && objUrl) {
    return (
      <div className="history-item">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ fontSize: 28 }}>🎵</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {clip.filename ?? clip.preview ?? 'audio'}
            </div>
            <audio src={objUrl} controls style={{ width: '100%', marginTop: 4 }} />
          </div>
        </div>
        <button className="btn" style={{ padding: '4px 10px', fontSize: 11, marginTop: 8 }} onClick={download}>
          ⬇ Save
        </button>
      </div>
    );
  }

  // Generic file (PDF, ZIP, doc, ...)
  const sizeStr = clip.size != null ? humanSize(clip.size) : '';
  return (
    <div className="history-item">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span style={{ fontSize: 32 }}>{fileIcon(clip.content_type, clip.filename ?? null)}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {clip.filename ?? clip.preview ?? '(file)'}
          </div>
          <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 2 }}>
            {clip.content_type}{sizeStr ? ` · ${sizeStr}` : ''}
          </div>
        </div>
        <button
          className="btn btn-primary"
          style={{ padding: '6px 12px', fontSize: 12 }}
          onClick={download}
          disabled={!objUrl}
        >
          ⬇
        </button>
      </div>
    </div>
  );
}

/** Mirror of the desktop's fileIcon — same emoji choices so a file
 *  shows the same icon on both ends. */
function fileIcon(contentType: string, filename: string | null): string {
  if (contentType.startsWith('text/')) return '📄';
  if (contentType.startsWith('image/')) return '🖼';
  if (contentType.startsWith('video/')) return '🎬';
  if (contentType.startsWith('audio/')) return '🎵';
  if (contentType === 'application/pdf') return '📕';
  if (contentType === 'application/zip' || contentType.includes('compressed') || contentType.includes('rar') || contentType.includes('7z')) return '🗜';
  if (contentType.includes('word') || contentType.includes('document')) return '📝';
  if (contentType.includes('sheet') || contentType.includes('excel')) return '📊';
  if (contentType.includes('presentation') || contentType.includes('powerpoint')) return '📈';
  if (contentType.includes('json') || contentType.includes('javascript') || contentType.includes('typescript')) return '💻';
  const ext = filename?.toLowerCase().split('.').pop();
  if (ext === 'apk' || ext === 'exe' || ext === 'dmg' || ext === 'app') return '📦';
  return '📎';
}
