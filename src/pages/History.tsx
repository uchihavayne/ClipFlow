import React, { useEffect, useMemo, useRef, useState } from 'react';
import { invokeTauri } from '../lib/env';
import { useT } from '../lib/i18n';

interface HistoryItem {
  id: string;
  content_type: string;
  preview: string;
  bytes_b64: string | null;
  source_peer: string | null;
  created_at: number;
  pinned: boolean;
  /** Set for generic files saved to disk (PDF, video, ZIP). */
  file_path: string | null;
  /** Original filename from the sender. */
  filename: string | null;
  /** Raw byte count of the payload. */
  size: number | null;
}

interface Stats {
  total: number;
  today: number;
  from_peers_today: number;
  total_bytes_today: number;
  paired_peers: number;
  online_peers: number;
}

export function History() {
  const t = useT();
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [filter, setFilter] = useState('');
  const [previewItem, setPreviewItem] = useState<HistoryItem | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);

  async function load() {
    const list = await invokeTauri<HistoryItem[]>('list_history', { limit: 200 });
    if (list) setItems(list);
    const st = await invokeTauri<Stats>('get_stats');
    if (st) setStats(st);
  }

  useEffect(() => {
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, []);

  async function pin(id: string, pinned: boolean) {
    await invokeTauri('pin_history_item', { id, pinned: !pinned });
    load();
  }

  /** Universal copy — text *or* image. Goes through the Rust side so
   *  arboard can write image data the OS recognizes (a Web-API
   *  `navigator.clipboard.write(Blob)` would only succeed for PNG on
   *  Chromium and even then is awkward inside Tauri's webview). */
  async function copyItem(item: HistoryItem) {
    if (!item.bytes_b64) return;
    try {
      await invokeTauri('copy_to_clipboard', {
        contentType: item.content_type,
        bytesB64: item.bytes_b64,
      });
    } catch (e) {
      console.warn('[ClipFlow] copy_to_clipboard failed, falling back to webcopy', e);
      if (item.content_type.startsWith('text/')) {
        navigator.clipboard.writeText(b64ToText(item.bytes_b64)).catch(() => {});
      }
    }
  }

  async function onItemClick(item: HistoryItem) {
    try {
      if (item.content_type.startsWith('text/')) {
        await copyItem(item);
        return;
      }
      if (item.content_type.startsWith('image/') && item.bytes_b64) {
        // Inline image — open the lightbox.
        setPreviewItem(item);
        return;
      }
      if (item.file_path) {
        // Generic file on disk — open with the OS default app. Wrap
        // the invoke in try/catch so a `opener` failure (file moved,
        // no handler installed, antivirus block) surfaces to the user
        // instead of silently doing nothing.
        await invokeTauri('open_path', { path: item.file_path });
        return;
      }
      if (item.bytes_b64) {
        // Disk save failed but we still have the bytes — force-save now.
        await saveAsItem(item);
        return;
      }
      alert(
        `No payload for this item.\n\n` +
        `content_type: ${item.content_type}\n` +
        `filename: ${item.filename ?? '(none)'}\n` +
        `file_path: ${item.file_path ?? '(none)'}\n` +
        `bytes_b64: (none)\n\n` +
        `This item was probably saved by an older build before the file ` +
        `pipeline existed. Clear history with 🗑 and try sending again.`
      );
    } catch (e: any) {
      // Bring the failure into the user's face so we can actually see it.
      alert(
        `Failed to open item.\n\n` +
        `Error: ${e?.message ?? e}\n\n` +
        `Item:\n` +
        `  content_type: ${item.content_type}\n` +
        `  filename: ${item.filename ?? '(none)'}\n` +
        `  file_path: ${item.file_path ?? '(none)'}\n` +
        `  has_bytes: ${!!item.bytes_b64}`
      );
    }
  }

  async function revealItem(item: HistoryItem) {
    if (!item.file_path) {
      alert('This item has no file on disk yet — try Save first.');
      return;
    }
    try {
      await invokeTauri('reveal_path', { path: item.file_path });
    } catch (e: any) {
      alert(`Could not reveal in folder.\nPath: ${item.file_path}\nError: ${e?.message ?? e}`);
    }
  }

  /** "Save as…" — opens the OS save dialog so the user picks where the
   *  file should go (no more silent dumping into Downloads).
   *  - For staged files we `copy_file` from the inbox to the chosen path.
   *  - For inline payloads (text body, small image) we `write_b64_to_path`. */
  async function saveAsItem(item: HistoryItem) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');

      // Build sensible defaults so the OS dialog opens in a useful place
      // with a useful filename pre-filled.
      const defaultName = item.filename
        || `clipflow-${item.id.slice(0, 8)}.${guessExt(item.content_type)}`;
      const extName = item.content_type.split('/')[1] || 'bin';

      const dst = await save({
        defaultPath: defaultName,
        filters: [
          { name: item.content_type, extensions: [extName] },
          { name: 'All files', extensions: ['*'] },
        ],
      });
      if (!dst) return; // user clicked Cancel

      if (item.file_path) {
        await invokeTauri('copy_file', { src: item.file_path, dst });
      } else if (item.bytes_b64) {
        await invokeTauri('write_b64_to_path', { bytesB64: item.bytes_b64, dst });
      } else {
        alert('No payload available for this item.');
        return;
      }
      // Reveal the result so the user can confirm + double-click to open.
      try { await invokeTauri('reveal_path', { path: dst }); } catch {}
    } catch (e: any) {
      alert(`Save failed: ${e?.message ?? e}`);
    }
  }

  async function clear() {
    if (!confirm(t('history.clear_confirm'))) return;
    await invokeTauri('clear_history', { keepPinned: true });
    load();
  }

  const shown = items.filter((i) =>
    !filter ? true : i.preview.toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <div>
      {stats && (stats.today > 0 || stats.paired_peers > 0) && (
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4, 1fr)',
          gap: 6, marginBottom: 12,
        }}>
          <StatCell label="Today" value={String(stats.today)} hint={`${stats.from_peers_today} from peers`} />
          <StatCell label="Total" value={String(stats.total)} hint="all-time" />
          <StatCell
            label="Sent today"
            value={humanSize(stats.total_bytes_today)}
            hint="bytes"
          />
          <StatCell
            label="Devices"
            value={`${stats.online_peers}/${stats.paired_peers}`}
            hint="online/paired"
          />
        </div>
      )}
      <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
        <input
          className="field"
          placeholder={t('history.search')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button className="btn btn-danger" onClick={clear}>🗑</button>
      </div>

      {shown.length === 0 && (
        <div style={{ padding: 30, textAlign: 'center', color: 'var(--muted)', fontSize: 13 }}>
          {items.length === 0 ? t('history.empty') : t('history.no_matches')}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {shown.map((item) => (
          <HistoryRow
            key={item.id}
            item={item}
            onClick={() => onItemClick(item)}
            onPin={(e) => { e.stopPropagation(); pin(item.id, item.pinned); }}
            onReveal={(e) => { e.stopPropagation(); revealItem(item); }}
            onSaveAs={(e) => { e.stopPropagation(); saveAsItem(item); }}
          />
        ))}
      </div>

      {previewItem && (
        <ImagePreview
          item={previewItem}
          onClose={() => setPreviewItem(null)}
          onCopy={async () => { await copyItem(previewItem); setPreviewItem(null); }}
        />
      )}
    </div>
  );
}

/** One row in the history list. Three layouts:
 *   - text → preview line, click to copy
 *   - inline image → 56px thumbnail, click to open lightbox
 *   - file on disk → icon + name + size + reveal / save-as actions
 */
function HistoryRow({
  item, onClick, onPin, onReveal, onSaveAs,
}: {
  item: HistoryItem;
  onClick: () => void;
  onPin: (e: React.MouseEvent) => void;
  onReveal: (e: React.MouseEvent) => void;
  onSaveAs: (e: React.MouseEvent) => void;
}) {
  const t = useT();
  const isImage = item.content_type.startsWith('image/');
  const isText = item.content_type.startsWith('text/');
  // Treat anything that has either a saved file on disk OR a filename
  // (i.e. the sender labeled it as a file) as a "file row" — even if
  // the disk save failed, the bytes are still inline and the UI must
  // offer a way to recover them.
  const hasFile = !!item.file_path;
  const isFile = hasFile || (!!item.filename && !isText);

  const thumbUrl = useImageObjectUrl(isImage ? item.bytes_b64 : null, item.content_type);

  const icon = fileIcon(item.content_type, item.filename);
  const sizeLabel = item.size != null ? humanSize(item.size) : null;

  return (
    <div
      className={`history-item ${item.pinned ? 'pinned' : ''}`}
      onClick={onClick}
      title={isImage ? t('history.image_click_hint') : isFile ? 'Open file' : t('history.click_to_copy')}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        {isImage && thumbUrl ? (
          <img
            src={thumbUrl}
            alt={item.preview}
            style={{
              width: 56, height: 56, objectFit: 'cover',
              borderRadius: 6, background: 'var(--surface-2)', flexShrink: 0,
            }}
          />
        ) : (
          <div style={{
            width: 56, height: 56, borderRadius: 6,
            background: 'var(--surface-2)', flexShrink: 0,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            fontSize: 22,
          }}>
            {icon}
          </div>
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{
            fontSize: 13, fontWeight: isFile ? 600 : 400,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical' as const,
          }}>
            {item.filename || item.preview}
          </div>
          <div style={{ fontSize: 10, color: 'var(--muted)', marginTop: 4, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <span>{item.source_peer ? `📱 ${t('history.from_device')}` : `💻 ${t('history.from_local')}`}</span>
            <span>·</span>
            <span>{new Date(item.created_at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            {sizeLabel && <><span>·</span><span>{sizeLabel}</span></>}
            {isFile && <><span>·</span><span style={{ opacity: 0.7 }}>{item.content_type}</span></>}
          </div>
          {/* Show the actual on-disk path for files so the user can confirm
            * the file was written, and even open the folder manually if
            * the Open button fails. Truncated to keep the row compact. */}
          {item.file_path && (
            <div style={{
              fontSize: 9, color: 'var(--muted)', marginTop: 3, opacity: 0.55,
              fontFamily: "'JetBrains Mono', monospace",
              overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            }}>
              📂 {item.file_path}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {/* "Show in folder" only makes sense if the file is on disk. */}
          {hasFile && (
            <button
              className="btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={onReveal}
              title="Show in folder"
            >📁</button>
          )}
          {/* Save-as works for any payload we can hand the user: a file
             *  on disk OR inline bytes_b64. Always show it for files. */}
          {(isFile || isImage) && (item.bytes_b64 || hasFile) && (
            <button
              className="btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={onSaveAs}
              title={hasFile ? 'Open save folder' : 'Save as / download'}
            >💾</button>
          )}
          {/* Always-on debug button — dumps the entire DB row so we can
            * see exactly what the Rust side sent (file_path null vs Some,
            * bytes_b64 null vs Some, etc). Saves a thousand questions. */}
          <button
            className="btn"
            style={{ padding: '4px 8px', fontSize: 11 }}
            onClick={(e) => {
              e.stopPropagation();
              const dump = {
                id: item.id,
                content_type: item.content_type,
                filename: item.filename,
                file_path: item.file_path,
                size: item.size,
                has_bytes_b64: !!item.bytes_b64,
                bytes_b64_len: item.bytes_b64?.length ?? 0,
                source_peer: item.source_peer,
                preview: item.preview.slice(0, 100),
              };
              alert(JSON.stringify(dump, null, 2));
            }}
            title="Show raw row (debug)"
          >🔍</button>
          <button
            className="btn"
            style={{ padding: '4px 8px', fontSize: 11 }}
            onClick={onPin}
            title={item.pinned ? 'Unpin' : 'Pin'}
          >
            {item.pinned ? '📌' : '📍'}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Pick an emoji for a file based on its MIME type or extension. */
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
  // Fallback by extension if MIME is generic.
  const ext = filename?.toLowerCase().split('.').pop();
  if (ext === 'apk' || ext === 'exe' || ext === 'dmg' || ext === 'app') return '📦';
  return '📎';
}

/** Quick mime→extension lookup for save-dialog defaults. */
function guessExt(contentType: string): string {
  const m: Record<string, string> = {
    'text/plain': 'txt',
    'text/html': 'html',
    'text/markdown': 'md',
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
    'application/zip': 'zip',
    'application/json': 'json',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
  };
  return m[contentType] ?? contentType.split('/')[1] ?? 'bin';
}

function StatCell({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div style={{
      background: 'var(--surface)',
      border: '1px solid var(--border)',
      borderRadius: 8,
      padding: '8px 10px',
      minWidth: 0,
    }}>
      <div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</div>
      <div style={{
        fontWeight: 700, fontSize: 16, marginTop: 2,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{value}</div>
      {hint && <div style={{ fontSize: 9, color: 'var(--muted)', marginTop: 2, opacity: 0.7 }}>{hint}</div>}
    </div>
  );
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Lightbox showing the full-size image with copy + save-as actions. */
function ImagePreview({
  item, onClose, onCopy,
}: {
  item: HistoryItem;
  onClose: () => void;
  onCopy: () => void;
}) {
  const t = useT();
  const url = useImageObjectUrl(item.bytes_b64, item.content_type);

  // Esc closes the lightbox — natural for a modal.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function saveAs() {
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    const ext = item.content_type.split('/')[1] || 'png';
    a.download = `clipflow-${item.id.slice(0, 8)}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.78)',
        zIndex: 100, display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: 24, backdropFilter: 'blur(6px)',
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{
        background: 'var(--surface)', borderRadius: 12, padding: 16,
        maxWidth: '90vw', maxHeight: '90vh', display: 'flex', flexDirection: 'column', gap: 12,
      }}>
        {url && (
          <img
            src={url}
            alt={item.preview}
            style={{ maxWidth: '100%', maxHeight: '70vh', objectFit: 'contain', borderRadius: 6 }}
          />
        )}
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button className="btn" onClick={saveAs}>💾 {t('history.image_save')}</button>
          <button className="btn btn-primary" onClick={onCopy}>📋 Copy</button>
          <button className="btn" onClick={onClose}>✕</button>
        </div>
      </div>
    </div>
  );
}

/** Decode base64 → Blob → object URL. Returns null while the Blob is
 *  unavailable. The URL is revoked on unmount so we don't leak memory
 *  even on a long-running history page. */
function useImageObjectUrl(b64: string | null, contentType: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const lastB64 = useRef<string | null>(null);
  useEffect(() => {
    if (!b64) { setUrl(null); return; }
    if (lastB64.current === b64) return;
    lastB64.current = b64;
    try {
      const bytes = b64NoPadToBytes(b64);
      // `as BlobPart` shuts up TS5+'s Uint8Array<ArrayBufferLike> vs
      // ArrayBufferView<ArrayBuffer> nominal mismatch — runtime behaviour
      // is identical, both are valid Blob inputs.
      const blob = new Blob([bytes as BlobPart], { type: contentType });
      const u = URL.createObjectURL(blob);
      setUrl(u);
      return () => URL.revokeObjectURL(u);
    } catch (e) {
      console.warn('[ClipFlow] image decode failed', e);
      setUrl(null);
    }
  }, [b64, contentType]);
  return url;
}

function b64ToText(b64: string): string {
  return new TextDecoder().decode(b64NoPadToBytes(b64));
}

function b64NoPadToBytes(b64: string): Uint8Array {
  b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
  const pad = (4 - (b64.length % 4)) % 4;
  b64 += '='.repeat(pad);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}
