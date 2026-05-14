import React, { useEffect, useRef, useState } from 'react';
import { invokeTauri } from '../lib/env';

interface Peer {
  id: string;
  nickname: string;
  public_key: string;
  kind: string;
  paired_at: number;
  last_seen: number | null;
  allow_receive: boolean;
  allow_send: boolean;
}

export function Devices() {
  const [peers, setPeers] = useState<Peer[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');

  async function load() {
    const list = await invokeTauri<Peer[]>('list_peers');
    if (list) setPeers(list);
  }

  useEffect(() => {
    load();
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, []);

  async function rename(id: string) {
    if (draft.trim()) {
      await invokeTauri('rename_peer', { peerId: id, nickname: draft.trim() });
      load();
    }
    setRenaming(null);
    setDraft('');
  }

  async function remove(id: string) {
    if (!confirm('Unpair this device? It will need to re-scan the QR to reconnect.')) return;
    await invokeTauri('remove_peer', { peerId: id });
    load();
  }

  // ── "Send to phone" panel state ─────────────────────────────────
  // The phone-to-desktop direction has always worked because the PWA
  // exposes Send buttons. The reverse — desktop pushing arbitrary text
  // or a chosen file to every connected phone without first putting it
  // on the OS clipboard — needed UI. This panel publishes a
  // BusEvent::LocalClip via `push_*_to_peers` Tauri commands, and the
  // existing peer WebSocket sender tasks broadcast it.
  const [sendDraft, setSendDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendStatus, setSendStatus] = useState<string>('');
  const [dragOver, setDragOver] = useState(false);
  const filePickerRef = useRef<HTMLInputElement | null>(null);
  const imagePickerRef = useRef<HTMLInputElement | null>(null);

  async function sendText() {
    const text = sendDraft.trim();
    if (!text) return;
    setSending(true);
    setSendStatus('Sending text…');
    try {
      // Encode text → base64 (standard, no padding — matches Rust side).
      const bytes = new TextEncoder().encode(text);
      const b64 = bytesToB64NoPad(bytes);
      const size = await invokeTauri<number>('push_b64_to_peers', {
        contentType: 'text/plain',
        bytesB64: b64,
      });
      setSendStatus(`✓ Sent ${text.length} chars to ${peers.length} device(s)`);
      setSendDraft('');
      void size; // logged on the Rust side
    } catch (e: any) {
      setSendStatus(`✗ Send failed: ${e?.message ?? e}`);
    } finally {
      setSending(false);
      setTimeout(() => setSendStatus(''), 4000);
    }
  }

  async function sendFile(file: File) {
    // For files chosen via <input type="file"> we don't have a path on
    // disk Tauri can read — read the bytes through the browser and use
    // push_b64_to_peers. Larger files (PDF, video) work the same way;
    // there's no streaming yet so memory peaks at ~2× the file size.
    setSending(true);
    setSendStatus(`Reading ${file.name} (${humanSize(file.size)})…`);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const b64 = bytesToB64NoPad(buf);
      const contentType = file.type || 'application/octet-stream';
      setSendStatus(`Sending ${file.name}…`);
      await invokeTauri('push_b64_to_peers', { contentType, bytesB64: b64 });
      setSendStatus(`✓ Sent ${file.name} (${humanSize(file.size)})`);
    } catch (e: any) {
      setSendStatus(`✗ Send failed: ${e?.message ?? e}`);
    } finally {
      setSending(false);
      setTimeout(() => setSendStatus(''), 5000);
    }
  }

  async function onPickFile(ev: React.ChangeEvent<HTMLInputElement>) {
    const f = ev.target.files?.[0];
    ev.target.value = ''; // allow re-picking the same file
    if (f) await sendFile(f);
  }

  async function onPasteImage(ev: React.ClipboardEvent<HTMLTextAreaElement>) {
    const items = ev.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          ev.preventDefault();
          await sendFile(new File([blob], `pasted-${Date.now()}.png`, { type: blob.type }));
          return;
        }
      }
    }
  }

  if (peers.length === 0) {
    return (
      <div style={{ padding: 24, textAlign: 'center' }}>
        <div style={{ fontSize: 32, marginBottom: 10 }}>📱</div>
        <div style={{ fontWeight: 600, marginBottom: 4 }}>No paired devices yet</div>
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 14 }}>
          Open the <strong>Pair</strong> tab to scan a phone.
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>

      {/* ── Send to phone(s) panel ─────────────────────────────────
        * Was previously implicit — anything you copied to the system
        * clipboard got broadcast to every paired phone. That covers
        * text + screenshot pastes but nothing else; users needed an
        * explicit "send this PDF / this image / this draft text"
        * action. The panel below publishes through the same bus
        * machinery without requiring a clipboard round-trip. */}
      <div
        className="card"
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={async (e) => {
          e.preventDefault();
          setDragOver(false);
          const files = Array.from(e.dataTransfer.files);
          // Send each file sequentially so we don't crush memory on big
          // batches and the toast log stays readable.
          for (const f of files) {
            await sendFile(f);
          }
        }}
        style={{
          outline: dragOver ? '2px dashed var(--accent)' : '2px dashed transparent',
          outlineOffset: -4,
          transition: 'outline-color 120ms',
        }}
      >
        <div style={{
          fontSize: 11, color: 'var(--muted)', fontWeight: 700,
          textTransform: 'uppercase', letterSpacing: '0.08em', marginBottom: 10,
        }}>
          Send to phone(s) {dragOver && <span style={{ color: 'var(--accent)' }}>· drop to send</span>}
        </div>
        <textarea
          className="field"
          placeholder="Type or paste here to send to all paired devices…"
          value={sendDraft}
          onChange={(e) => setSendDraft(e.target.value)}
          onPaste={onPasteImage}
          rows={3}
          style={{ resize: 'vertical', fontSize: 13 }}
        />
        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          <button
            className="btn btn-primary"
            style={{ flex: 1 }}
            onClick={sendText}
            disabled={sending || !sendDraft.trim()}
          >
            📤 Send text
          </button>
          <button
            className="btn"
            style={{ width: 44 }}
            onClick={() => imagePickerRef.current?.click()}
            disabled={sending}
            title="Send an image"
          >
            🖼️
          </button>
          <button
            className="btn"
            style={{ width: 44 }}
            onClick={() => filePickerRef.current?.click()}
            disabled={sending}
            title="Send any file"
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
        {sendStatus && (
          <div style={{
            fontSize: 11, marginTop: 8, padding: '6px 10px',
            background: sendStatus.startsWith('✗')
              ? 'rgba(251,113,133,0.08)'
              : 'rgba(52,211,153,0.08)',
            color: sendStatus.startsWith('✗') ? 'var(--danger)' : 'var(--success)',
            borderRadius: 6,
          }}>
            {sendStatus}
          </div>
        )}
        <div style={{ fontSize: 10, color: 'var(--muted)', opacity: 0.6, marginTop: 8 }}>
          Tip: drop a file (or several) anywhere on this card to send. Pasting
          an image into the text box also works.
        </div>
      </div>

      {peers.map((p) => {
        const isOnline = p.last_seen && Date.now() / 1000 - p.last_seen < 60;
        return (
          <div key={p.id} className="peer-row">
            <span className={`peer-dot ${isOnline ? 'online' : ''}`} />
            <div style={{ fontSize: 20 }}>{kindIcon(p.kind)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              {renaming === p.id ? (
                <input
                  className="field"
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onBlur={() => rename(p.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter') rename(p.id); }}
                />
              ) : (
                <>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{p.nickname}</div>
                  <div style={{ fontSize: 10, color: 'var(--muted)' }}>
                    {p.kind} · paired {new Date(p.paired_at * 1000).toLocaleDateString()}
                    {isOnline ? ' · 🟢 online' : ''}
                  </div>
                </>
              )}
            </div>
            <button
              className="btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => { setRenaming(p.id); setDraft(p.nickname); }}
              title="Rename"
            >
              ✏
            </button>
            <button
              className="btn btn-danger"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => remove(p.id)}
              title="Unpair"
            >
              🗑
            </button>
          </div>
        );
      })}
    </div>
  );
}

function kindIcon(kind: string): string {
  if (kind === 'phone') return '📱';
  if (kind === 'tablet') return '📲';
  return '💻';
}

/** Encode bytes as base64 standard-no-pad, the format the Rust side
 *  expects on the wire. Inline implementation (no @noble dep) since
 *  this file ships in the desktop bundle where size matters less. */
function bytesToB64NoPad(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/=+$/, '');
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
