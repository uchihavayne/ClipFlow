// Browser-side crypto — X25519 ECDH + AES-256-GCM.
// Wire-compatible with the Rust side in `src-tauri/src/crypto.rs`.
//
// We try Web Crypto API first (Chrome/Edge 133+, Safari 17.4+, Firefox 134+
// on HTTPS or localhost) and fall back to `@noble/curves` (pure-JS) when:
//   - The origin is non-secure context (e.g. `http://192.168.x.x:port`),
//     which is exactly what the phone hits when scanning a desktop's QR
//   - The browser is too old for native X25519
//
// All encoded values use base64-url-nopad to match the Rust side.

import { x25519 } from '@noble/curves/ed25519.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomBytes } from '@noble/hashes/utils.js';

const SUBTLE: SubtleCrypto | undefined = globalThis.crypto?.subtle;

/** Detect whether Web Crypto API actually supports X25519 (it's relatively
 *  new). We probe by calling generateKey — if it throws, we use noble. */
let webCryptoX25519Supported: boolean | null = null;
async function detectWebCryptoX25519(): Promise<boolean> {
  if (webCryptoX25519Supported != null) return webCryptoX25519Supported;
  if (!SUBTLE) { webCryptoX25519Supported = false; return false; }
  try {
    await SUBTLE.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    webCryptoX25519Supported = true;
  } catch {
    webCryptoX25519Supported = false;
  }
  if (!webCryptoX25519Supported) {
    console.info('[ClipFlow] Web Crypto X25519 unavailable; using @noble/curves fallback');
  }
  return webCryptoX25519Supported;
}

// ─── Base64-nopad helpers (URL-safe) ────────────────────────────────
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToB64NoPad(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const t = (a << 16) | (b << 8) | c;
    s += B64_ALPHABET[(t >> 18) & 63];
    s += B64_ALPHABET[(t >> 12) & 63];
    if (i + 1 < bytes.length) s += B64_ALPHABET[(t >> 6) & 63];
    if (i + 2 < bytes.length) s += B64_ALPHABET[t & 63];
  }
  return s;
}

/** Generate a v4 UUID, falling back to manual bytes when `crypto.randomUUID`
 *  is unavailable. iOS Safari only exposes `randomUUID` on secure contexts
 *  (HTTPS / localhost), so on `http://192.168.x.x:port` it's `undefined` —
 *  using it directly would crash our send path. */
export function safeRandomUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through
    }
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function b64NoPadToBytes(s: string): Uint8Array {
  // Normalize URL-safe chars back to standard if needed.
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (s.length % 4)) % 4;
  s += '='.repeat(pad);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ─── Identity keypair (persisted in IndexedDB) ──────────────────────
const KEY_STORAGE = 'clipflow.identity.v1';

/** A keypair holds raw private bytes (used by noble) or a CryptoKey
 *  (used by Web Crypto). Public key is always raw bytes. */
export interface IdentityKeypair {
  publicKey: Uint8Array;
  privateKey: CryptoKey | Uint8Array;
}

/** Symmetric session key — either a Web Crypto CryptoKey or raw bytes. */
export type SessionKey = CryptoKey | Uint8Array;

interface StoredKeypair {
  publicKey: Uint8Array;
  /** Web Crypto exported JWK (when SubtleCrypto supports X25519). */
  privateKeyJwk?: JsonWebKey;
  /** Raw 32-byte private key (noble fallback). */
  privateKeyRaw?: Uint8Array;
}

/** Singleton — kicked off at module load (well before React mounts) so
 *  by the time the PWA hits its first useEffect the identity is almost
 *  certainly already in memory. Saves ~200–800 ms of perceived latency
 *  on iOS Safari where the noble fallback is hot during page paint.
 *  Lazy initialized on first access to avoid running this in unit tests
 *  / SSR contexts. */
let _identityWarmup: Promise<IdentityKeypair> | null = null;
export function warmupIdentity(): Promise<IdentityKeypair> {
  if (!_identityWarmup) _identityWarmup = loadOrCreateIdentity();
  return _identityWarmup;
}

export async function loadOrCreateIdentity(): Promise<IdentityKeypair> {
  const useWebCrypto = await detectWebCryptoX25519();
  const stored = await idbGet<StoredKeypair>(KEY_STORAGE);
  if (stored?.publicKey) {
    // Restore depending on which kind we saved (and which is currently usable).
    if (useWebCrypto && stored.privateKeyJwk) {
      try {
        const privateKey = await SUBTLE!.importKey(
          'jwk', stored.privateKeyJwk, { name: 'X25519' }, true, ['deriveBits'],
        );
        return { publicKey: stored.publicKey, privateKey };
      } catch (e) {
        console.warn('[ClipFlow] re-import via WebCrypto failed; regenerating', e);
      }
    }
    if (!useWebCrypto && stored.privateKeyRaw) {
      return { publicKey: stored.publicKey, privateKey: new Uint8Array(stored.privateKeyRaw) };
    }
  }

  // Generate new keypair
  if (useWebCrypto) {
    const kp = (await SUBTLE!.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
    const rawPub = new Uint8Array(await SUBTLE!.exportKey('raw', kp.publicKey));
    const jwk = await SUBTLE!.exportKey('jwk', kp.privateKey);
    await idbSet(KEY_STORAGE, { publicKey: rawPub, privateKeyJwk: jwk });
    return { publicKey: rawPub, privateKey: kp.privateKey };
  } else {
    const priv = randomBytes(32);
    const pub = x25519.getPublicKey(priv);
    await idbSet(KEY_STORAGE, { publicKey: pub, privateKeyRaw: priv });
    return { publicKey: pub, privateKey: priv };
  }
}

// ─── Session key cache ─────────────────────────────────────────────
// The ECDH+HKDF derivation is deterministic: same identity + same
// peer-pub → same session key, forever. On iOS Safari the noble-curves
// fallback takes 1–3 seconds of main-thread CPU, which is the single
// biggest contributor to "Pairing… stuck" perception. Cache the derived
// 32 bytes in IndexedDB so subsequent reconnects skip ECDH entirely.
//
// Security: the session key is no more sensitive than the identity
// private key (which we already persist in IndexedDB). Anyone who can
// read this storage can already decrypt anyway. Risk delta = 0.

const SESSION_KEY_STORE_PREFIX = 'clipflow.sessionkey.v1.';

/** Tracks whether the most recent call hit the cache or had to derive.
 *  Inspected by the PWA UI for the timing breadcrumb. */
export let lastSessionKeySource: 'cache' | 'derived' | 'unknown' = 'unknown';

export async function deriveOrLoadSessionKey(
  myPrivate: CryptoKey | Uint8Array,
  peerPublicB64: string,
): Promise<SessionKey> {
  const cacheKey = SESSION_KEY_STORE_PREFIX + peerPublicB64;

  // Fast path — already derived this pair before.
  try {
    const cached = await idbGet<Uint8Array>(cacheKey);
    if (cached && cached.length === 32) {
      const raw = new Uint8Array(cached);
      lastSessionKeySource = 'cache';
      if (SUBTLE) {
        try {
          return await SUBTLE.importKey(
            'raw', raw as BufferSource,
            { name: 'AES-GCM', length: 256 }, false,
            ['encrypt', 'decrypt'],
          );
        } catch {/* fall through to raw bytes */}
      }
      return raw;
    }
  } catch {/* cache miss — derive normally */}

  // Slow path — first time pairing this peer. Compute the raw HKDF
  // output ourselves (cheaper than going through `deriveSessionKey` and
  // re-exporting from Web Crypto) so we always have raw bytes to cache.
  lastSessionKeySource = 'derived';
  const raw = await deriveRawSessionBytes(myPrivate, peerPublicB64);
  try { await idbSet(cacheKey, raw); } catch {}

  // Hand back a usable SessionKey (CryptoKey on Web Crypto-capable
  // browsers for speed, raw bytes otherwise).
  if (SUBTLE) {
    try {
      return await SUBTLE.importKey(
        'raw', raw as BufferSource,
        { name: 'AES-GCM', length: 256 }, false,
        ['encrypt', 'decrypt'],
      );
    } catch {/* fall through */}
  }
  return raw;
}

/** Raw 32-byte HKDF-derived bytes — the actual AES-256-GCM key material.
 *  Split out so `deriveOrLoadSessionKey` can both cache it and import it
 *  into Web Crypto. Same algorithm as the Rust side. */
async function deriveRawSessionBytes(
  myPrivate: CryptoKey | Uint8Array,
  peerPublicB64: string,
): Promise<Uint8Array> {
  const peerPubRaw = b64NoPadToBytes(peerPublicB64);
  let shared: Uint8Array;
  if (myPrivate instanceof Uint8Array) {
    shared = x25519.getSharedSecret(myPrivate, peerPubRaw);
  } else {
    const peerPub = await SUBTLE!.importKey('raw', peerPubRaw as BufferSource,
      { name: 'X25519' }, false, []);
    shared = new Uint8Array(
      await SUBTLE!.deriveBits({ name: 'X25519', public: peerPub }, myPrivate, 256),
    );
  }
  return hkdf(sha256, shared,
    new TextEncoder().encode('clipflow-v1'),
    new TextEncoder().encode('session-key'), 32);
}

/** Invalidate cached session keys. Call when pairing changes (peer
 *  rotated keys, user re-paired with a different desktop). */
export async function invalidateSessionKeyCache(peerPublicB64?: string): Promise<void> {
  if (peerPublicB64) {
    try { await idbDelete(SESSION_KEY_STORE_PREFIX + peerPublicB64); } catch {}
  }
}

// ─── ECDH → HKDF → AES-256-GCM key ─────────────────────────────────
export async function deriveSessionKey(
  myPrivate: CryptoKey | Uint8Array,
  peerPublicB64: string,
): Promise<SessionKey> {
  const peerPubRaw = b64NoPadToBytes(peerPublicB64);

  // Shared secret via ECDH
  let shared: Uint8Array;
  if (myPrivate instanceof Uint8Array) {
    // noble fallback
    shared = x25519.getSharedSecret(myPrivate, peerPubRaw);
  } else {
    // Web Crypto path
    const peerPub = await SUBTLE!.importKey('raw', peerPubRaw as BufferSource,
      { name: 'X25519' }, false, []);
    shared = new Uint8Array(
      await SUBTLE!.deriveBits({ name: 'X25519', public: peerPub }, myPrivate, 256),
    );
  }

  // HKDF-SHA256 with the same domain-separation salt/info as the Rust side
  const okm = hkdf(sha256, shared, new TextEncoder().encode('clipflow-v1'),
    new TextEncoder().encode('session-key'), 32);

  // For AES-GCM we can either keep the raw key + use noble's gcm, or import
  // into Web Crypto for native speed. Prefer Web Crypto when available since
  // it's faster and avoids the noble payload at runtime on capable browsers.
  if (SUBTLE) {
    try {
      const sessionKey = await SUBTLE.importKey('raw', okm as BufferSource,
        { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      return sessionKey;
    } catch {/* fall through to raw bytes */}
  }
  return okm;
}

export interface EncryptedFrame {
  nonce: string;
  ciphertext: string;
}

export async function encryptFrame(key: SessionKey, plaintext: Uint8Array): Promise<EncryptedFrame> {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  let ct: Uint8Array;
  if (key instanceof Uint8Array) {
    ct = gcm(key, nonce).encrypt(plaintext);
  } else {
    ct = new Uint8Array(
      await SUBTLE!.encrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, plaintext as BufferSource),
    );
  }
  return { nonce: bytesToB64NoPad(nonce), ciphertext: bytesToB64NoPad(ct) };
}

export async function decryptFrame(key: SessionKey, frame: EncryptedFrame): Promise<Uint8Array> {
  const nonce = b64NoPadToBytes(frame.nonce);
  const ct = b64NoPadToBytes(frame.ciphertext);
  if (key instanceof Uint8Array) {
    return gcm(key, nonce).decrypt(ct);
  }
  return new Uint8Array(
    await SUBTLE!.decrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, ct as BufferSource),
  );
}

// ─── Tiny IndexedDB key-value helpers (no external dep) ─────────────
const DB_NAME = 'clipflow';
const STORE = 'kv';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

export async function idbSet<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
