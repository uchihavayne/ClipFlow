// Minimal i18n — flat string table per language, plus a tiny `t(key)`
// helper. Stays in this one file (no react-i18next) because ClipFlow is
// small enough that a dictionary lookup + a `useTranslation` hook are
// all we need. Language is persisted in localStorage so changing it from
// the Settings UI survives reloads.
//
// Missing keys fall back to English; missing-in-English keys fall back
// to the key itself so nothing ever renders as `undefined`.

import { useSyncExternalStore } from 'react';

export type Lang =
  | 'auto'
  | 'en'
  | 'tr'
  | 'es'
  | 'de'
  | 'fr'
  | 'it'
  | 'pt'
  | 'ja';

const STORAGE_KEY = 'clipflow.lang';

const SUPPORTED: Exclude<Lang, 'auto'>[] = ['en', 'tr', 'es', 'de', 'fr', 'it', 'pt', 'ja'];

function detectAuto(): Exclude<Lang, 'auto'> {
  const nav = (navigator.language || 'en').toLowerCase();
  for (const code of SUPPORTED) {
    if (nav.startsWith(code)) return code;
  }
  return 'en';
}

export function getLangPref(): Lang {
  const v = localStorage.getItem(STORAGE_KEY);
  if (v === 'auto' || (v && SUPPORTED.includes(v as any))) return v as Lang;
  return 'auto';
}

export function resolvedLang(): Exclude<Lang, 'auto'> {
  const pref = getLangPref();
  return pref === 'auto' ? detectAuto() : (pref as Exclude<Lang, 'auto'>);
}

// ── Subscribers — UI components re-render when language changes. ───
const listeners = new Set<() => void>();
function emit() { for (const l of listeners) l(); }
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
function snapshot(): Lang { return getLangPref(); }

/** React hook — returns `t` bound to the current language and re-renders
 *  the calling component whenever the user changes the preference. */
export function useT() {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  const lang = resolvedLang();
  return (key: string, fallback?: string) => translate(lang, key, fallback);
}

export function setLangPref(lang: Lang) {
  localStorage.setItem(STORAGE_KEY, lang);
  document.documentElement.setAttribute('lang', resolvedLang());
  emit();
}

export function applyInitialLang() {
  document.documentElement.setAttribute('lang', resolvedLang());
}

// ── Dictionaries ───────────────────────────────────────────────────
// Keep keys grouped by feature for easy scanning. Untranslated keys for
// a given language fall through to English.

type Dict = Record<string, string>;

const EN: Dict = {
  'app.name': 'ClipFlow',
  'app.tagline': 'Peer-to-peer · No cloud · Encrypted',

  'tab.history': 'History',
  'tab.devices': 'Devices',
  'tab.pair': 'Pair',
  'tab.settings': 'Settings',

  'history.search': 'Search history…',
  'history.empty': 'Copy something — it shows up here.',
  'history.no_matches': 'No matches.',
  'history.from_device': 'from device',
  'history.from_local': 'local',
  'history.clear_confirm': 'Clear all unpinned history?',
  'history.click_to_copy': 'Click to copy',
  'history.image_click_hint': 'Click to copy image to clipboard',
  'history.image_open': 'Open in viewer',
  'history.image_save': 'Save as…',

  'settings.section.sync': 'Sync behavior',
  'settings.section.history': 'History',
  'settings.section.app': 'App',
  'settings.section.about': 'About',
  'settings.auto_paste': 'Auto-paste from peers',
  'settings.auto_paste.hint': 'When a peer sends a clip, write it to OS clipboard immediately',
  'settings.require_approval': 'Require approval',
  'settings.require_approval.hint': 'Ask before pasting peer clips into your clipboard (privacy-first)',
  'settings.notify_on_sync': 'Notification on sync',
  'settings.notify_on_sync.hint': 'Tray notification when a clip arrives from a peer',
  'settings.history_limit': 'Keep last N items',
  'settings.history_days': 'Keep for (days)',
  'settings.history_hint': '0 = unlimited. Pinned items always kept.',
  'settings.auto_start': 'Start with system',
  'settings.auto_start.hint': 'Launch ClipFlow when your PC boots',
  'settings.minimize_to_tray': 'Minimize to tray',
  'settings.minimize_to_tray.hint': 'Close button hides to tray instead of quitting',
  'settings.theme': 'Theme',
  'settings.theme.auto': 'Auto (system)',
  'settings.theme.dark': 'Dark',
  'settings.theme.light': 'Light',
  'settings.language': 'Language',
  'settings.language.auto': 'Auto-detect',
  'settings.about.body':
    'Peer-to-peer cross-device clipboard. No cloud. No accounts. No telemetry. End-to-end encrypted with X25519 ECDH + AES-256-GCM. Open source · MIT.',
};

const TR: Dict = {
  'app.tagline': 'Eşler arası · Bulutsuz · Şifreli',
  'tab.history': 'Geçmiş',
  'tab.devices': 'Cihazlar',
  'tab.pair': 'Eşle',
  'tab.settings': 'Ayarlar',
  'history.search': 'Geçmişte ara…',
  'history.empty': 'Bir şey kopyala — burada görünecek.',
  'history.no_matches': 'Eşleşme yok.',
  'history.from_device': 'cihazdan',
  'history.from_local': 'yerel',
  'history.clear_confirm': 'Sabitlenmemiş tüm geçmişi temizle?',
  'history.click_to_copy': 'Kopyalamak için tıkla',
  'history.image_click_hint': 'Resmi panoya kopyalamak için tıkla',
  'history.image_open': 'Görüntüleyicide aç',
  'history.image_save': 'Farklı kaydet…',
  'settings.section.sync': 'Senkronizasyon',
  'settings.section.history': 'Geçmiş',
  'settings.section.app': 'Uygulama',
  'settings.section.about': 'Hakkında',
  'settings.auto_paste': 'Cihazlardan otomatik yapıştır',
  'settings.auto_paste.hint': 'Bir cihazdan içerik gelirse panoya hemen yazılır',
  'settings.require_approval': 'Onay iste',
  'settings.require_approval.hint': 'Cihazlardan gelen içeriği panoya yazmadan önce sor',
  'settings.notify_on_sync': 'Senkron bildirimi',
  'settings.notify_on_sync.hint': 'Cihazdan içerik geldiğinde sistem tepsisi bildirimi göster',
  'settings.history_limit': 'Son N öğeyi tut',
  'settings.history_days': 'Kaç gün sakla',
  'settings.history_hint': '0 = sınırsız. Sabitlenenler her zaman saklanır.',
  'settings.auto_start': 'Sistemle başlat',
  'settings.auto_start.hint': 'Bilgisayar açılınca ClipFlow da açılsın',
  'settings.minimize_to_tray': 'Tepsiye küçült',
  'settings.minimize_to_tray.hint': 'Kapat düğmesi uygulamayı tepsiye gizler',
  'settings.theme': 'Tema',
  'settings.theme.auto': 'Otomatik (sistem)',
  'settings.theme.dark': 'Koyu',
  'settings.theme.light': 'Açık',
  'settings.language': 'Dil',
  'settings.language.auto': 'Otomatik algıla',
  'settings.about.body':
    'Eşler arası cihazlar arası pano. Bulut yok. Hesap yok. Telemetri yok. X25519 ECDH + AES-256-GCM ile uçtan uca şifreli. Açık kaynak · MIT.',
};

const ES: Dict = {
  'app.tagline': 'Punto a punto · Sin nube · Cifrado',
  'tab.history': 'Historial',
  'tab.devices': 'Dispositivos',
  'tab.pair': 'Vincular',
  'tab.settings': 'Ajustes',
  'history.search': 'Buscar en el historial…',
  'history.empty': 'Copia algo — aparecerá aquí.',
  'history.no_matches': 'Sin coincidencias.',
  'history.from_device': 'desde dispositivo',
  'history.from_local': 'local',
  'history.clear_confirm': '¿Borrar todo el historial no fijado?',
  'history.click_to_copy': 'Haz clic para copiar',
  'history.image_click_hint': 'Haz clic para copiar la imagen al portapapeles',
  'history.image_open': 'Abrir en visor',
  'history.image_save': 'Guardar como…',
  'settings.section.sync': 'Sincronización',
  'settings.section.history': 'Historial',
  'settings.section.app': 'Aplicación',
  'settings.section.about': 'Acerca de',
  'settings.auto_paste': 'Pegar automáticamente desde dispositivos',
  'settings.auto_paste.hint': 'Cuando un dispositivo envía contenido, se escribe en el portapapeles inmediatamente',
  'settings.require_approval': 'Pedir aprobación',
  'settings.require_approval.hint': 'Pregunta antes de pegar el contenido recibido',
  'settings.notify_on_sync': 'Notificación al sincronizar',
  'settings.notify_on_sync.hint': 'Notificación de bandeja cuando llega un contenido',
  'settings.history_limit': 'Mantener los últimos N elementos',
  'settings.history_days': 'Mantener (días)',
  'settings.history_hint': '0 = ilimitado. Los fijados siempre se conservan.',
  'settings.auto_start': 'Iniciar con el sistema',
  'settings.auto_start.hint': 'Abrir ClipFlow al arrancar el PC',
  'settings.minimize_to_tray': 'Minimizar a la bandeja',
  'settings.minimize_to_tray.hint': 'El botón cerrar oculta a la bandeja en lugar de cerrar',
  'settings.theme': 'Tema',
  'settings.theme.auto': 'Auto (sistema)',
  'settings.theme.dark': 'Oscuro',
  'settings.theme.light': 'Claro',
  'settings.language': 'Idioma',
  'settings.language.auto': 'Detectar automáticamente',
  'settings.about.body':
    'Portapapeles entre dispositivos punto a punto. Sin nube. Sin cuentas. Sin telemetría. Cifrado de extremo a extremo con X25519 ECDH + AES-256-GCM. Código abierto · MIT.',
};

const DE: Dict = {
  'app.tagline': 'Peer-to-Peer · Ohne Cloud · Verschlüsselt',
  'tab.history': 'Verlauf',
  'tab.devices': 'Geräte',
  'tab.pair': 'Koppeln',
  'tab.settings': 'Einstellungen',
  'history.search': 'Verlauf durchsuchen…',
  'history.empty': 'Kopiere etwas — es erscheint hier.',
  'history.no_matches': 'Keine Treffer.',
  'history.from_device': 'vom Gerät',
  'history.from_local': 'lokal',
  'history.clear_confirm': 'Allen nicht-angehefteten Verlauf löschen?',
  'history.click_to_copy': 'Zum Kopieren klicken',
  'history.image_click_hint': 'Klicken, um das Bild in die Zwischenablage zu kopieren',
  'history.image_open': 'In Viewer öffnen',
  'history.image_save': 'Speichern unter…',
  'settings.section.sync': 'Synchronisation',
  'settings.section.history': 'Verlauf',
  'settings.section.app': 'App',
  'settings.section.about': 'Über',
  'settings.auto_paste': 'Automatisch von Geräten einfügen',
  'settings.auto_paste.hint': 'Wenn ein Gerät etwas sendet, wird es sofort in die Zwischenablage geschrieben',
  'settings.require_approval': 'Bestätigung verlangen',
  'settings.require_approval.hint': 'Vor dem Einfügen aus anderen Geräten fragen',
  'settings.notify_on_sync': 'Benachrichtigung bei Sync',
  'settings.notify_on_sync.hint': 'Tray-Benachrichtigung, wenn ein Inhalt eintrifft',
  'settings.history_limit': 'Letzte N Einträge behalten',
  'settings.history_days': 'Wie viele Tage aufbewahren',
  'settings.history_hint': '0 = unbegrenzt. Angeheftete Einträge bleiben immer.',
  'settings.auto_start': 'Beim Systemstart starten',
  'settings.auto_start.hint': 'ClipFlow starten, wenn der PC hochfährt',
  'settings.minimize_to_tray': 'In die Taskleiste minimieren',
  'settings.minimize_to_tray.hint': 'Der Schließen-Button minimiert in die Taskleiste statt zu beenden',
  'settings.theme': 'Design',
  'settings.theme.auto': 'Auto (System)',
  'settings.theme.dark': 'Dunkel',
  'settings.theme.light': 'Hell',
  'settings.language': 'Sprache',
  'settings.language.auto': 'Automatisch erkennen',
  'settings.about.body':
    'Geräteübergreifende Zwischenablage Peer-to-Peer. Keine Cloud. Keine Konten. Keine Telemetrie. Ende-zu-Ende verschlüsselt mit X25519 ECDH + AES-256-GCM. Open Source · MIT.',
};

const FR: Dict = {
  'app.tagline': 'Pair-à-pair · Sans cloud · Chiffré',
  'tab.history': 'Historique',
  'tab.devices': 'Appareils',
  'tab.pair': 'Appairer',
  'tab.settings': 'Réglages',
  'history.search': "Rechercher dans l'historique…",
  'history.empty': 'Copiez quelque chose — il apparaîtra ici.',
  'history.no_matches': 'Aucun résultat.',
  'history.from_device': "depuis l'appareil",
  'history.from_local': 'local',
  'history.clear_confirm': "Effacer tout l'historique non épinglé ?",
  'history.click_to_copy': 'Cliquer pour copier',
  'history.image_click_hint': 'Cliquer pour copier l\'image dans le presse-papiers',
  'history.image_open': 'Ouvrir dans la visionneuse',
  'history.image_save': 'Enregistrer sous…',
  'settings.section.sync': 'Synchronisation',
  'settings.section.history': 'Historique',
  'settings.section.app': 'Application',
  'settings.section.about': 'À propos',
  'settings.auto_paste': 'Coller automatiquement depuis les appareils',
  'settings.auto_paste.hint': 'Quand un appareil envoie du contenu, il est écrit immédiatement dans le presse-papiers',
  'settings.require_approval': 'Demander confirmation',
  'settings.require_approval.hint': 'Demander avant de coller le contenu reçu',
  'settings.notify_on_sync': 'Notification à la synchronisation',
  'settings.notify_on_sync.hint': 'Notification de la barre quand du contenu arrive',
  'settings.history_limit': 'Garder les N derniers éléments',
  'settings.history_days': 'Garder pendant (jours)',
  'settings.history_hint': '0 = illimité. Les éléments épinglés sont toujours conservés.',
  'settings.auto_start': 'Démarrer avec le système',
  'settings.auto_start.hint': 'Ouvrir ClipFlow au démarrage du PC',
  'settings.minimize_to_tray': 'Réduire dans la barre',
  'settings.minimize_to_tray.hint': 'Le bouton fermer cache dans la barre au lieu de quitter',
  'settings.theme': 'Thème',
  'settings.theme.auto': 'Auto (système)',
  'settings.theme.dark': 'Sombre',
  'settings.theme.light': 'Clair',
  'settings.language': 'Langue',
  'settings.language.auto': 'Détection automatique',
  'settings.about.body':
    'Presse-papiers multi-appareils pair-à-pair. Pas de cloud. Pas de comptes. Pas de télémétrie. Chiffrement de bout en bout avec X25519 ECDH + AES-256-GCM. Open source · MIT.',
};

const IT: Dict = {
  'app.tagline': 'Peer-to-peer · Senza cloud · Crittografato',
  'tab.history': 'Cronologia',
  'tab.devices': 'Dispositivi',
  'tab.pair': 'Accoppia',
  'tab.settings': 'Impostazioni',
  'history.search': 'Cerca nella cronologia…',
  'history.empty': 'Copia qualcosa — apparirà qui.',
  'history.no_matches': 'Nessun risultato.',
  'history.from_device': 'dal dispositivo',
  'history.from_local': 'locale',
  'history.clear_confirm': 'Cancellare tutta la cronologia non appuntata?',
  'history.click_to_copy': 'Clicca per copiare',
  'history.image_click_hint': 'Clicca per copiare l\'immagine negli appunti',
  'history.image_open': 'Apri nel visualizzatore',
  'history.image_save': 'Salva con nome…',
  'settings.section.sync': 'Sincronizzazione',
  'settings.section.history': 'Cronologia',
  'settings.section.app': 'App',
  'settings.section.about': 'Informazioni',
  'settings.auto_paste': 'Incolla automaticamente dai dispositivi',
  'settings.auto_paste.hint': 'Quando un dispositivo invia un contenuto, viene scritto immediatamente negli appunti',
  'settings.require_approval': 'Richiedi approvazione',
  'settings.require_approval.hint': 'Chiedi prima di incollare contenuti ricevuti',
  'settings.notify_on_sync': 'Notifica alla sincronizzazione',
  'settings.notify_on_sync.hint': 'Notifica della barra quando arriva un contenuto',
  'settings.history_limit': 'Conserva gli ultimi N elementi',
  'settings.history_days': 'Conserva per (giorni)',
  'settings.history_hint': '0 = illimitato. Gli appuntati vengono sempre conservati.',
  'settings.auto_start': 'Avvia con il sistema',
  'settings.auto_start.hint': 'Avvia ClipFlow all\'accensione del PC',
  'settings.minimize_to_tray': 'Riduci a icona nella barra',
  'settings.minimize_to_tray.hint': 'Il pulsante chiudi nasconde nella barra invece di uscire',
  'settings.theme': 'Tema',
  'settings.theme.auto': 'Auto (sistema)',
  'settings.theme.dark': 'Scuro',
  'settings.theme.light': 'Chiaro',
  'settings.language': 'Lingua',
  'settings.language.auto': 'Rilevamento automatico',
  'settings.about.body':
    'Appunti multi-dispositivo peer-to-peer. Nessun cloud. Nessun account. Nessuna telemetria. Crittografia end-to-end con X25519 ECDH + AES-256-GCM. Open source · MIT.',
};

const PT: Dict = {
  'app.tagline': 'Ponto a ponto · Sem nuvem · Criptografado',
  'tab.history': 'Histórico',
  'tab.devices': 'Dispositivos',
  'tab.pair': 'Parear',
  'tab.settings': 'Configurações',
  'history.search': 'Buscar no histórico…',
  'history.empty': 'Copie algo — aparecerá aqui.',
  'history.no_matches': 'Sem resultados.',
  'history.from_device': 'do dispositivo',
  'history.from_local': 'local',
  'history.clear_confirm': 'Limpar todo o histórico não fixado?',
  'history.click_to_copy': 'Clique para copiar',
  'history.image_click_hint': 'Clique para copiar a imagem para a área de transferência',
  'history.image_open': 'Abrir no visualizador',
  'history.image_save': 'Salvar como…',
  'settings.section.sync': 'Sincronização',
  'settings.section.history': 'Histórico',
  'settings.section.app': 'Aplicativo',
  'settings.section.about': 'Sobre',
  'settings.auto_paste': 'Colar automaticamente dos dispositivos',
  'settings.auto_paste.hint': 'Quando um dispositivo envia conteúdo, é escrito imediatamente na área de transferência',
  'settings.require_approval': 'Exigir aprovação',
  'settings.require_approval.hint': 'Perguntar antes de colar conteúdo recebido',
  'settings.notify_on_sync': 'Notificação ao sincronizar',
  'settings.notify_on_sync.hint': 'Notificação da bandeja quando algo chega',
  'settings.history_limit': 'Manter últimos N itens',
  'settings.history_days': 'Manter por (dias)',
  'settings.history_hint': '0 = ilimitado. Itens fixados são sempre mantidos.',
  'settings.auto_start': 'Iniciar com o sistema',
  'settings.auto_start.hint': 'Abrir ClipFlow ao ligar o PC',
  'settings.minimize_to_tray': 'Minimizar para a bandeja',
  'settings.minimize_to_tray.hint': 'O botão fechar esconde na bandeja em vez de sair',
  'settings.theme': 'Tema',
  'settings.theme.auto': 'Auto (sistema)',
  'settings.theme.dark': 'Escuro',
  'settings.theme.light': 'Claro',
  'settings.language': 'Idioma',
  'settings.language.auto': 'Detectar automaticamente',
  'settings.about.body':
    'Área de transferência entre dispositivos ponto a ponto. Sem nuvem. Sem contas. Sem telemetria. Criptografado de ponta a ponta com X25519 ECDH + AES-256-GCM. Código aberto · MIT.',
};

const JA: Dict = {
  'app.tagline': 'P2P · クラウド不使用 · 暗号化',
  'tab.history': '履歴',
  'tab.devices': 'デバイス',
  'tab.pair': 'ペアリング',
  'tab.settings': '設定',
  'history.search': '履歴を検索…',
  'history.empty': '何かをコピーすると、ここに表示されます。',
  'history.no_matches': '該当なし。',
  'history.from_device': 'デバイスから',
  'history.from_local': 'ローカル',
  'history.clear_confirm': 'ピン留めされていない履歴をすべて削除しますか？',
  'history.click_to_copy': 'クリックでコピー',
  'history.image_click_hint': 'クリックで画像をクリップボードにコピー',
  'history.image_open': 'ビューワーで開く',
  'history.image_save': '名前を付けて保存…',
  'settings.section.sync': '同期動作',
  'settings.section.history': '履歴',
  'settings.section.app': 'アプリ',
  'settings.section.about': '情報',
  'settings.auto_paste': 'デバイスから自動貼り付け',
  'settings.auto_paste.hint': 'デバイスから内容が届くと、すぐにクリップボードに書き込みます',
  'settings.require_approval': '承認を求める',
  'settings.require_approval.hint': '受信した内容を貼り付ける前に確認',
  'settings.notify_on_sync': '同期通知',
  'settings.notify_on_sync.hint': '内容が届いたときにトレイ通知',
  'settings.history_limit': '最新 N 件を保持',
  'settings.history_days': '保存日数',
  'settings.history_hint': '0 = 無制限。ピン留めは常に保持されます。',
  'settings.auto_start': 'システム起動時に開始',
  'settings.auto_start.hint': 'PC 起動時に ClipFlow を起動',
  'settings.minimize_to_tray': 'トレイに最小化',
  'settings.minimize_to_tray.hint': '閉じるボタンで終了せずトレイに格納',
  'settings.theme': 'テーマ',
  'settings.theme.auto': '自動（システム）',
  'settings.theme.dark': 'ダーク',
  'settings.theme.light': 'ライト',
  'settings.language': '言語',
  'settings.language.auto': '自動検出',
  'settings.about.body':
    'P2P クロスデバイス・クリップボード。クラウドなし。アカウントなし。テレメトリなし。X25519 ECDH + AES-256-GCM によるエンドツーエンド暗号化。オープンソース · MIT。',
};

const DICTS: Record<Exclude<Lang, 'auto'>, Dict> = { en: EN, tr: TR, es: ES, de: DE, fr: FR, ja: JA, it: IT, pt: PT };

function translate(lang: Exclude<Lang, 'auto'>, key: string, fallback?: string): string {
  return DICTS[lang]?.[key] ?? EN[key] ?? fallback ?? key;
}
