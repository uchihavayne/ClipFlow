// Shared WebSocket transport — used by both the PWA (mobile) and the Tauri
// webview (desktop, optional second-window pairing). Wire-compatible with
// Rust's `server.rs`.
//
// On the desktop the Tauri commands are the primary way React talks to Rust
// — this transport is only used by the PWA mobile client. On the desktop
// webview, this same module is shipped but only used in the rare flow where
// the user pairs a desktop with another desktop on the same LAN (we don't
// ship that UI yet — phones are the headline case).

import {
  bytesToB64NoPad,
  b64NoPadToBytes,
  decryptFrame,
  deriveOrLoadSessionKey,
  encryptFrame,
  IdentityKeypair,
  lastSessionKeySource,
  safeRandomUUID,
  SessionKey,
} from './crypto';

export interface PeerInfo {
  id: string;
  nickname: string;
  kind: 'desktop' | 'phone' | 'tablet';
  publicKey: string;
}

export interface ClipPayload {
  id: string;
  content_type: string;
  bytes_b64: string;
  preview?: string;
  /** Original filename when this clip was a file upload (image, PDF,
   *  video, etc). Lets the receiver render a meaningful row and save
   *  with the original name. Absent for text/text-from-clipboard. */
  filename?: string;
  /** Raw byte length — handy when bytes_b64 hasn't been decoded yet
   *  (e.g. rendering a "23 MB video" row before opening the file). */
  size?: number;
}

export interface TransportConfig {
  wsUrl: string;          // ws://desktop-ip:port/ws
  identity: IdentityKeypair;
  me: PeerInfo;
  serverPub: string;      // base64 X25519 pubkey from the QR
  pairingCode?: string;   // first-time pairing only
  onClip?: (clip: ClipPayload) => void;
  onStatus?: (
    s:
      | 'connecting'
      | 'ws-opened'
      | 'hello-sent'
      | 'key-derived'
      | 'welcomed'
      | 'open'
      | 'closed'
      | 'pairing-failed',
    extra?: string,
  ) => void;
}

export class Transport {
  private ws: WebSocket | null = null;
  private sessionKey: SessionKey | null = null;
  private reconnectTimer: number | null = null;
  private explicitlyClosed = false;
  private retryDelay = 250;
  private cfg: TransportConfig;
  /** Wall-clock ms of the last `new WebSocket(...)` so visibility resume
   *  can decide whether a still-CONNECTING socket is fresh or stale. */
  private lastConnectAt = 0;
  /** Pending ACK promises keyed by clip id. Resolved when the server
   *  echoes back a `clip_ack` for that id. `sendClip` doesn't resolve
   *  its caller's promise until the corresponding entry here fires —
   *  so the "Sent ✓" toast is only ever shown once the desktop has
   *  actually received, decrypted, and stored the payload. */
  private pendingAcks = new Map<string, {
    resolve: (info: { bytes_received: number; stored: boolean }) => void;
    reject: (err: Error) => void;
    timer: number;
  }>();

  /** Application-level ping/pong state.
   *
   *  Why we need this instead of relying on the browser's WebSocket:
   *  iOS Safari (and to a lesser extent Chromium on backgrounded tabs)
   *  routinely suspends WebSockets while the app is in the background.
   *  When the user comes back, the socket is *physically* dead but
   *  `readyState` still reads `OPEN` — the OS just hasn't delivered
   *  the close event yet. The only reliable test is to actually try
   *  to round-trip a tiny message and see whether it comes back.
   *
   *  Strategy: every PING_INTERVAL ms send an encrypted Ping with a
   *  monotonic nonce. The server echoes it back as Pong. If no Pong
   *  has arrived within DEAD_THRESHOLD ms of the most recent Ping,
   *  the socket is dead — we force-close and let the auto-reconnect
   *  bring it back up. */
  private pingTimer: number | null = null;
  private deadCheckTimer: number | null = null;
  private lastPongAt = 0;
  private pingNonce = 0;
  private static readonly PING_INTERVAL_MS = 5000;
  private static readonly DEAD_THRESHOLD_MS = 12000;

  constructor(cfg: TransportConfig) {
    this.cfg = cfg;
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.lastPongAt = Date.now();
    this.pingTimer = window.setInterval(() => this.sendPing(), Transport.PING_INTERVAL_MS);
    this.deadCheckTimer = window.setInterval(() => {
      if (Date.now() - this.lastPongAt > Transport.DEAD_THRESHOLD_MS) {
        console.warn('[ClipFlow transport] no pong in', Transport.DEAD_THRESHOLD_MS, 'ms — declaring socket dead');
        this.cfg.onStatus?.('closed', 'no pong (socket suspended?)');
        try { this.ws?.close(); } catch {}
        // The onclose handler will trigger the reconnect path.
      }
    }, 2000);
  }

  private stopHeartbeat() {
    if (this.pingTimer != null) { window.clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.deadCheckTimer != null) { window.clearInterval(this.deadCheckTimer); this.deadCheckTimer = null; }
  }

  private async sendPing() {
    if (!this.sessionKey || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.pingNonce++;
    try {
      const payload = { type: 'ping', nonce: this.pingNonce };
      const plaintext = new TextEncoder().encode(JSON.stringify(payload));
      const frame = await encryptFrame(this.sessionKey, plaintext);
      this.ws.send(JSON.stringify({ type: 'encrypted', frame }));
    } catch (e) {
      // If encryption itself fails, the session key is hosed; force
      // a reconnect via the dead-check (it'll fire on the next tick).
      console.warn('[ClipFlow transport] ping send failed', e);
    }
  }

  async connect() {
    this.explicitlyClosed = false;
    this.cfg.onStatus?.('connecting');
    this.lastConnectAt = Date.now();
    this.ws = new WebSocket(this.cfg.wsUrl);

    // Safari (iOS) sometimes leaves a `new WebSocket()` in CONNECTING
    // for 5–10 s without firing onopen if the tab wasn't fully active
    // when the request was issued. We kill any handshake that hasn't
    // opened in 2.5 s — the LAN handshake is normally <50 ms, anything
    // slower is genuinely stuck and faster to retry than to wait on.
    const myWs = this.ws;
    const openTimeout = window.setTimeout(() => {
      if (myWs.readyState !== WebSocket.OPEN) {
        console.warn('[ClipFlow transport] open timeout — force-closing & retrying');
        try { myWs.close(); } catch {}
        this.cfg.onStatus?.('closed', 'open timeout (2.5s)');
      }
    }, 2500);
    const clearTimer = () => window.clearTimeout(openTimeout);

    this.ws.onopen = async () => {
      clearTimer();
      this.cfg.onStatus?.('ws-opened');
      // Send Hello immediately
      const hello = {
        type: 'hello',
        peer_id: this.cfg.me.id,
        public_key: bytesToB64NoPad(this.cfg.identity.publicKey),
        nickname: this.cfg.me.nickname,
        kind: this.cfg.me.kind,
        pairing_code: this.cfg.pairingCode,
      };
      try {
        this.ws!.send(JSON.stringify(hello));
        this.cfg.onStatus?.('hello-sent');
      } catch (e) {
        console.error('[ClipFlow transport] hello send failed', e);
        this.cfg.onStatus?.('pairing-failed', `hello send: ${String(e)}`);
        return;
      }

      // Derive session key — cached in IndexedDB after the first time,
      // so reconnects are effectively instant.
      try {
        this.sessionKey = await deriveOrLoadSessionKey(
          this.cfg.identity.privateKey,
          this.cfg.serverPub,
        );
        // Surface whether we hit the cache or paid the full ECDH cost.
        // `lastSessionKeySource` is a module-level flag set inside
        // deriveOrLoadSessionKey — racy in theory but each Transport
        // only does one derivation at a time, so safe in practice.
        this.cfg.onStatus?.('key-derived', lastSessionKeySource);
        // Note: 'open' will be emitted once the server's 'welcome' message
        // arrives, confirming pairing was accepted server-side.
        this.retryDelay = 250;
      } catch (e) {
        console.error('[ClipFlow transport] key derivation failed', e);
        this.cfg.onStatus?.('pairing-failed', `key derive: ${String(e)}`);
      }
    };

    this.ws.onmessage = async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'welcome') {
          // Server confirmed pairing — only NOW are we fully open for traffic.
          this.cfg.onStatus?.('welcomed');
          this.cfg.onStatus?.('open');
          // Start application-level liveness pings. Pure browser
          // WebSockets don't expose ping frames, so a suspended socket
          // (Safari backgrounded) shows up as OPEN+silent forever.
          this.startHeartbeat();
        } else if (msg.type === 'pairing_failed') {
          this.cfg.onStatus?.('pairing-failed', msg.reason);
        } else if (msg.type === 'encrypted' && this.sessionKey) {
          const plaintext = await decryptFrame(this.sessionKey, msg.frame);
          const inner = JSON.parse(new TextDecoder().decode(plaintext));
          if (inner.type === 'clip') {
            this.cfg.onClip?.(inner);
          } else if (inner.type === 'pong') {
            // Refresh the liveness timestamp. Any inbound encrypted
            // traffic could in theory serve the same purpose, but
            // pong is the cheapest dedicated heartbeat and the only
            // one we can trust during long idle periods.
            this.lastPongAt = Date.now();
            // BUG-FIX (audit #11): reset the nonce counter when it
            // gets large. We only need the nonce to be unique within
            // the current ping/pong inflight window — a fresh ack
            // means everything before is acknowledged and we can
            // safely roll back. Prevents the 2^53 overflow scenario.
            if (this.pingNonce > 1_000_000) this.pingNonce = 0;
          } else if (inner.type === 'clip_ack') {
            // Server confirmed receipt + storage of one of our sends.
            // Resolve the matching `sendClip` promise so the caller's
            // toast turns green at the right moment.
            const pending = this.pendingAcks.get(inner.id);
            if (pending) {
              window.clearTimeout(pending.timer);
              this.pendingAcks.delete(inner.id);
              pending.resolve({
                bytes_received: inner.bytes_received ?? 0,
                stored: !!inner.stored,
              });
            }
          }
        }
      } catch (e) {
        console.warn('[ClipFlow transport] bad message', e);
      }
    };

    this.ws.onclose = (ev) => {
      clearTimer();
      this.stopHeartbeat();
      this.sessionKey = null;
      // Bust any in-flight ack promises so callers see a real failure
      // instead of a 30 s wait. Without this, "send during disconnect"
      // would surface as a misleading timeout.
      for (const [id, p] of this.pendingAcks) {
        window.clearTimeout(p.timer);
        p.reject(new Error(`connection closed (code=${ev.code}) before ack for clip ${id}`));
      }
      this.pendingAcks.clear();
      const extra = `code=${ev.code} reason=${ev.reason || '∅'} clean=${ev.wasClean}`;
      this.cfg.onStatus?.('closed', extra);
      if (!this.explicitlyClosed) {
        // Aggressive flat retry. The previous 1.5× backoff capped at
        // 15 s used to leave the user staring at "Reconnecting…" for
        // up to half a minute after Safari woke up. A 300 ms flat
        // retry hammers the server until it opens — on a LAN this is
        // a non-issue (no quota, no rate limiter) and the win in
        // user-perceived smoothness is huge.
        this.reconnectTimer = window.setTimeout(() => this.connect(), 300);
      }
    };

    this.ws.onerror = (e) => {
      // WebSocket `error` events carry no useful detail by spec (browsers
      // hide it to prevent cross-origin probing). They also fire for
      // benign things — TCP RST during reconnect, network blip, etc.
      // The authoritative signal is `onclose`; we react there. Log only.
      console.warn('[ClipFlow transport] ws error (will react on close)', e);
    };
  }

  /** Send a clip and wait for the server's ACK before resolving.
   *  This is what makes the PWA's "Sent ✓" toast actually mean "the
   *  desktop received it and wrote it to history" — without the ACK
   *  the toast was just confirming we'd handed the bytes to the
   *  WebSocket buffer, which could (and did) silently fail. */
  async sendClip(
    content_type: string,
    bytes_b64: string,
    preview = '',
    filename?: string,
  ): Promise<{ bytes_received: number; stored: boolean }> {
    if (!this.sessionKey || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('not connected');
    }
    const sizeApprox = Math.floor((bytes_b64.length * 3) / 4);
    const id = safeRandomUUID();
    const payload: Record<string, unknown> = {
      type: 'clip',
      id,
      content_type,
      bytes_b64,
      preview,
      size: sizeApprox,
    };
    if (filename) payload.filename = filename;
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const frame = await encryptFrame(this.sessionKey, plaintext);

    // Wire up the ACK promise BEFORE the actual send so a fast desktop
    // can't reply before we're listening. 30 s timeout covers large
    // image / video uploads on slow WiFi without ever hanging the UI
    // forever.
    const ackPromise = new Promise<{ bytes_received: number; stored: boolean }>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingAcks.delete(id);
        reject(new Error(`no ACK from desktop after 30s (was ${sizeApprox} bytes lost on the wire?)`));
      }, 30000);
      this.pendingAcks.set(id, { resolve, reject, timer });
    });

    this.ws.send(JSON.stringify({ type: 'encrypted', frame }));
    return ackPromise;
  }

  close() {
    this.explicitlyClosed = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.sessionKey = null;
  }

  /** Active liveness probe — sends one Ping and waits up to `timeoutMs`
   *  for the corresponding Pong. Resolves to true if we got a pong,
   *  false otherwise. Used by the PwaApp's visibility-change handler:
   *  when Safari brings us back, we don't trust the socket state at
   *  all — we ping and force-reconnect if no pong in 2s.
   *
   *  This is the single biggest contributor to the "feels smooth"
   *  bug class: without it, Safari-suspended sockets can hold the
   *  UI in Reconnecting… for tens of seconds after the user comes
   *  back to the app. */
  async probeLiveness(timeoutMs = 2000): Promise<boolean> {
    if (!this.sessionKey || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    const startedAt = Date.now();
    await this.sendPing();
    return new Promise((resolve) => {
      const deadline = startedAt + timeoutMs;
      const tick = window.setInterval(() => {
        if (this.lastPongAt >= startedAt) {
          window.clearInterval(tick);
          resolve(true);
        } else if (Date.now() > deadline) {
          window.clearInterval(tick);
          resolve(false);
        }
      }, 100);
    });
  }

  /** Force a reconnect if the WebSocket isn't open right now. Safe to call
   *  redundantly — bails out instantly if we're already OPEN.
   *
   *  Why this exists: iOS Safari suspends backgrounded WebSockets without
   *  firing `onclose` reliably. When the user brings the PWA back into
   *  the foreground, `ws.readyState` is often still CONNECTING or even
   *  OPEN-but-actually-dead. We tear it down and start fresh; the next
   *  `connect()` will redo the handshake within the time the user spent
   *  switching back into the app, so they don't see a stuck "Pairing…". */
  reconnectIfStale(reason: string) {
    const ws = this.ws;
    // Already healthy → no-op (don't churn unnecessarily; ECDH cost ~2s
    // over noble fallback on phones).
    if (ws && ws.readyState === WebSocket.OPEN && this.sessionKey) return;
    // Brand-new connection grace window. The handshake sequence is:
    //   onopen → hello-sent → (await ECDH 100–2000ms) → key-derived →
    //   server Welcome arrives → 'open' fired.
    // During the await window the socket is OPEN but `sessionKey` is
    // still null — the previous check would falsely tag it as stale,
    // tear it down, and start over, creating an infinite flicker. The
    // 5-second grace window is generous enough for even iOS Safari's
    // noble fallback to finish ECDH on a cold load.
    if (ws && Date.now() - this.lastConnectAt < 5000) return;
    // Already trying — let the existing attempt finish if it just started.
    if (ws && ws.readyState === WebSocket.CONNECTING) {
      // Safari can leave a socket CONNECTING for tens of seconds after a
      // resume. Tear down anything older than 5s — past the grace window
      // above, anything still CONNECTING is genuinely stuck.
      const age = Date.now() - this.lastConnectAt;
      if (age < 5000) return;
    }
    console.info(`[ClipFlow transport] reconnecting (reason=${reason})`);
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try { ws?.close(); } catch {}
    this.ws = null;
    this.sessionKey = null;
    this.retryDelay = 250;
    // Don't await — let the caller's event handler return.
    this.connect().catch((e) =>
      console.warn('[ClipFlow transport] forced reconnect failed', e),
    );
  }
}

/** Text helpers — most common case. */
export function textToB64(text: string): string {
  return bytesToB64NoPad(new TextEncoder().encode(text));
}
export function b64ToText(b64: string): string {
  return new TextDecoder().decode(b64NoPadToBytes(b64));
}
