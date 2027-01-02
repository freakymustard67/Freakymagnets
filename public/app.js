// Freakymagnets — Vanilla ES Module Frontend

import { createPlayer, canPlayHlsStreams } from './player.js?v=20270102j';
import {
  deriveCacheOffloadBadge,
  deriveJobOffloadView,
  describeGithubConfig,
  isOffloadBlocking,
  normalizeOffload,
  offloadProgressPercent,
} from './offload.js?v=20270102j';
import { createPoolController } from './pool.js?v=20270102j';

const GENRES = [
  'All',
  'Action',
  'Adventure',
  'Animation',
  'Comedy',
  'Crime',
  'Drama',
  'Fantasy',
  'Horror',
  'Mystery',
  'Romance',
  'Sci-Fi',
  'Thriller',
  'Documentary',
];

const STREAM_FILTERS = ['All', '4K', '1080p', '720p', 'HDR'];
const STREAM_PAGE_SIZE = 30;

const SIGN_OUT_ICON = `<svg class="signout-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
  <polyline points="16 17 21 12 16 7"></polyline>
  <line x1="21" y1="12" x2="9" y2="12"></line>
</svg>`;

const POSTER_FALLBACK =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450">
      <defs>
        <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#191d2b"/>
          <stop offset="100%" stop-color="#0e1018"/>
        </linearGradient>
      </defs>
      <rect width="300" height="450" fill="url(#bg)"/>
      <circle cx="150" cy="195" r="46" fill="none" stroke="#f59e0b" stroke-opacity="0.35" stroke-width="2.5"/>
      <path d="M132 175v24a18 18 0 0 0 36 0v-24h-9v24a9 9 0 0 1-18 0v-24z" fill="#f59e0b" fill-opacity="0.65"/>
      <rect x="132" y="167" width="9" height="6" rx="1.5" fill="#e5e7eb" fill-opacity="0.7"/>
      <rect x="159" y="167" width="9" height="6" rx="1.5" fill="#e5e7eb" fill-opacity="0.7"/>
      <text x="150" y="278" text-anchor="middle" fill="#6c738a" font-family="sans-serif" font-size="14" letter-spacing="1.8">NO POSTER</text>
    </svg>`
  );

const THUMB_FALLBACK =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
      <rect width="320" height="180" fill="#131622"/>
      <polygon points="146,70 186,90 146,110" fill="#f59e0b" fill-opacity="0.5"/>
    </svg>`
  );

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------

const state = {
  view: 'discover', // 'discover' | 'downloads'
  catalogType: 'movie', // 'movie' | 'series'
  genre: 'All',
  search: '',
  metas: [],
  hasMore: false,
  catalogLoading: false,
  catalogLoadingMore: false,
  catalogError: null,
  catalogRequestId: 0,

  jobs: [],
  cache: null,
  pool: null,
  jobFilter: 'all', // 'all' | 'active' | 'ready' | 'error'
  sseState: 'connecting', // 'connecting' | 'live' | 'polling' | 'unauthorized'

  // GitHub offload configuration (GET /api/github/status)
  github: {
    loaded: false,
    configured: false,
    repo: null,
    chunkBytes: 0,
    maxChunkBytes: 0,
    reason: null,
  },
  offloadAllBusy: false,

  // Session auth state (HttpOnly fm_session cookie; login lives at /login)
  authRequired: false,
  authenticated: false,
  authState: 'unknown', // 'unknown' | 'ok' | 'unauthorized'
  signingOut: false,
  redirectingToLogin: false,

  // Detail modal state
  detailOpen: false,
  detailLoading: false,
  detailError: null,
  detailRequestId: 0,
  activeMeta: null,
  activeSeason: null,
  activeEpisode: null,
  streams: [],
  streamsSource: null,
  streamsWarning: null,
  streamsLoading: false,
  streamsError: null,
  streamsRequestId: 0,
  streamFilter: 'All',
  streamSourceFilter: 'all', // 'all' | 'instant' | 'torrent' | 'provider:<id>'
  streamSort: 'best',
  streamLimit: STREAM_PAGE_SIZE,

  // Player modal
  playerJobId: null,
  playerHlsUrl: null,

  // Confirm modal resolver
  confirmResolver: null,
};

let searchTimer = null;
let sseController = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pollTimer = null;
const modalStack = [];

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------

const el = {
  brandBtn: document.getElementById('brandBtn'),
  searchInput: document.getElementById('searchInput'),
  searchClearBtn: document.getElementById('searchClearBtn'),
  signOutBtn: document.getElementById('signOutBtn'),
  pasteMagnetBtn: document.getElementById('pasteMagnetBtn'),
  downloadsPasteMagnetBtn: document.getElementById('downloadsPasteMagnetBtn'),
  cachePillBtn: document.getElementById('cachePillBtn'),
  cachePillFill: document.getElementById('cachePillFill'),
  cachePillText: document.getElementById('cachePillText'),
  navJobsBadge: document.getElementById('navJobsBadge'),
  mobileJobsBadge: document.getElementById('mobileJobsBadge'),

  discoverView: document.getElementById('discoverView'),
  downloadsView: document.getElementById('downloadsView'),
  poolView: document.getElementById('poolView'),
  openPoolViewBtn: document.getElementById('openPoolViewBtn'),
  openPoolBtnMeta: document.getElementById('openPoolBtnMeta'),
  poolBackBtn: document.getElementById('poolBackBtn'),
  catalogHeading: document.getElementById('catalogHeading'),
  catalogSubtitle: document.getElementById('catalogSubtitle'),
  catalogMeta: document.getElementById('catalogMeta'),
  genreChips: document.getElementById('genreChips'),
  catalogGrid: document.getElementById('catalogGrid'),
  catalogState: document.getElementById('catalogState'),
  loadMoreWrap: document.getElementById('loadMoreWrap'),
  loadMoreBtn: document.getElementById('loadMoreBtn'),

  liveIndicator: document.getElementById('liveIndicator'),
  refreshJobsBtn: document.getElementById('refreshJobsBtn'),
  purgeCacheBtn: document.getElementById('purgeCacheBtn'),
  offloadAllBtn: document.getElementById('offloadAllBtn'),
  offloadAllBtnLabel: document.getElementById('offloadAllBtnLabel'),
  offloadAllSpinner: document.getElementById('offloadAllSpinner'),
  githubOffloadNote: document.getElementById('githubOffloadNote'),
  cacheUsedLabel: document.getElementById('cacheUsedLabel'),
  cacheCapLabel: document.getElementById('cacheCapLabel'),
  cacheProgressTrack: document.getElementById('cacheProgressTrack'),
  cacheProgressFill: document.getElementById('cacheProgressFill'),
  cacheItemCount: document.getElementById('cacheItemCount'),
  cacheFreeDisk: document.getElementById('cacheFreeDisk'),
  cacheTotalDisk: document.getElementById('cacheTotalDisk'),
  cacheActiveCount: document.getElementById('cacheActiveCount'),
  cacheItemsDetails: document.getElementById('cacheItemsDetails'),
  cacheItemsSummaryCount: document.getElementById('cacheItemsSummaryCount'),
  cacheItemsList: document.getElementById('cacheItemsList'),
  jobFilterPills: document.getElementById('jobFilterPills'),
  jobsCountLabel: document.getElementById('jobsCountLabel'),
  jobsList: document.getElementById('jobsList'),
  jobsEmptyState: document.getElementById('jobsEmptyState'),

  miniBar: document.getElementById('miniBar'),
  miniBarTitle: document.getElementById('miniBarTitle'),
  miniBarMeta: document.getElementById('miniBarMeta'),
  miniBarFill: document.getElementById('miniBarFill'),
  miniBarJumpBtn: document.getElementById('miniBarJumpBtn'),

  detailModal: document.getElementById('detailModal'),
  detailModalBody: document.getElementById('detailModalBody'),

  magnetModal: document.getElementById('magnetModal'),
  magnetForm: document.getElementById('magnetForm'),
  magnetInput: document.getElementById('magnetInput'),
  magnetTitleInput: document.getElementById('magnetTitleInput'),
  magnetFileIdxInput: document.getElementById('magnetFileIdxInput'),
  magnetFormError: document.getElementById('magnetFormError'),
  magnetSubmitBtn: document.getElementById('magnetSubmitBtn'),

  stremioAddonBtn: document.getElementById('stremioAddonBtn'),
  stremioModal: document.getElementById('stremioModal'),
  stremioTokenInput: document.getElementById('stremioTokenInput'),
  stremioManifestUrl: document.getElementById('stremioManifestUrl'),
  stremioCopyManifestBtn: document.getElementById('stremioCopyManifestBtn'),

  playerModal: document.getElementById('playerModal'),
  playerModalTitle: document.getElementById('playerModalTitle'),
  playerModalFilename: document.getElementById('playerModalFilename'),
  playerStage: document.querySelector('#playerModal .player-stage'),
  playerVideo: document.getElementById('playerVideo'),
  playerError: document.getElementById('playerError'),
  playerErrorTitle: document.getElementById('playerErrorTitle'),
  playerErrorBody: document.getElementById('playerErrorBody'),
  playerHintText: document.getElementById('playerHintText'),
  playerCopyBtn: document.getElementById('playerCopyBtn'),
  playerDownloadBtn: document.getElementById('playerDownloadBtn'),
  playerErrorCopyBtn: document.getElementById('playerErrorCopyBtn'),
  playerErrorDownloadBtn: document.getElementById('playerErrorDownloadBtn'),

  confirmModal: document.getElementById('confirmModal'),
  confirmModalTitle: document.getElementById('confirmModalTitle'),
  confirmModalMessage: document.getElementById('confirmModalMessage'),
  confirmCancelBtn: document.getElementById('confirmCancelBtn'),
  confirmAcceptBtn: document.getElementById('confirmAcceptBtn'),

  toastStack: document.getElementById('toastStack'),
};

const player = createPlayer({
  video: el.playerVideo,
  stage: el.playerStage,
  errorEl: el.playerError,
  errorTitleEl: el.playerErrorTitle,
  errorBodyEl: el.playerErrorBody,
  hintEl: el.playerHintText,
});

// ---------------------------------------------------------------------------
// Security & Formatting Helpers
// ---------------------------------------------------------------------------

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function setText(node, value) {
  if (!node) return;
  const next = value == null ? '' : String(value);
  if (node.textContent !== next) node.textContent = next;
}

function setClass(node, className) {
  if (node && node.className !== className) node.className = className;
}

function setHidden(node, hidden) {
  if (!node) return;
  const next = Boolean(hidden);
  if (node.hidden !== next) node.hidden = next;
}

function setStyleWidth(node, width) {
  if (!node) return;
  if (node.dataset.width === width) return;
  node.dataset.width = width;
  node.style.width = width;
}

function setAttr(node, name, value) {
  if (!node) return;
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}

function safeUrl(raw, fallback = '') {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return trimmed;
  if (trimmed.startsWith('data:image/svg+xml')) return trimmed;
  try {
    const parsed = new URL(trimmed, window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // invalid URL
  }
  return fallback;
}

function absoluteUrl(raw) {
  if (!raw) return '';
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // ignore
  }
  return '';
}

function publicDlLink(rawUrl) {
  const href = absoluteUrl(rawUrl);
  if (!href) return '';
  try {
    const parsed = new URL(href, window.location.origin);
    if (parsed.pathname === '/dl' || parsed.pathname.startsWith('/dl/')) {
      parsed.searchParams.delete('token');
    }
    return parsed.href;
  } catch {
    return href;
  }
}

function jobDirectLink(job) {
  return job ? publicDlLink(job.directUrl) : '';
}

function jobDownloadLink(job) {
  if (!job) return '';
  const explicit = publicDlLink(job.downloadUrl);
  if (explicit) return explicit;
  const direct = publicDlLink(job.directUrl);
  if (!direct) return '';
  try {
    const parsed = new URL(direct, window.location.origin);
    parsed.searchParams.set('download', '1');
    return parsed.href;
  } catch {
    return `${direct}${direct.includes('?') ? '&' : '?'}download=1`;
  }
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const val = n / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[i]}`;
}

function formatGB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0';
  const gb = n / (1024 * 1024 * 1024);
  return gb >= 100 ? gb.toFixed(0) : gb >= 10 ? gb.toFixed(1) : gb.toFixed(2);
}

function formatSpeed(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n <= 0) return '0 KB/s';
  return `${formatBytes(n)}/s`;
}

function formatEta(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s < 0 || s > 60 * 60 * 24 * 30) return '—';
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  const remS = Math.floor(s % 60);
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

function formatEpCode(season, episode) {
  if (season == null || episode == null) return '';
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

function formatArrayOrString(val, maxItems = 6) {
  if (Array.isArray(val)) {
    return val.filter(Boolean).slice(0, maxItems).join(', ');
  }
  return typeof val === 'string' ? val.trim() : '';
}

function normHash(hash) {
  return String(hash ?? '').trim().toLowerCase();
}

function jobStreamKey(infoHash, fileIdx) {
  return `${normHash(infoHash)}::${fileIdx === null || fileIdx === undefined || fileIdx === '' ? '' : String(fileIdx)}`;
}

function findJobForStream(stream) {
  if ((stream.kind === 'hls' || stream.kind === 'direct') && stream.jobId) {
    return state.jobs.find((j) => j.id === stream.jobId) || null;
  }
  const key = jobStreamKey(stream.infoHash, stream.fileIdx);
  return state.jobs.find((j) => jobStreamKey(j.infoHash, j.fileIdx) === key) || null;
}

function normalizeResolution(stream) {
  const hay = `${stream.quality || ''} ${stream.name || ''} ${stream.title || ''} ${stream.rawName || ''} ${stream.rawTitle || ''} ${stream.filename || ''}`.toLowerCase();
  if (/\b(2160p|4k|uhd)\b/.test(hay)) return '4K';
  if (/\b1080p\b/.test(hay)) return '1080p';
  if (/\b720p\b/.test(hay)) return '720p';
  if (/\b480p\b/.test(hay)) return '480p';
  if (stream.quality) return String(stream.quality);
  return '';
}

function normalizeHdr(stream) {
  if (Array.isArray(stream.hdr)) return stream.hdr.filter(Boolean).join(' / ');
  if (typeof stream.hdr === 'string' && stream.hdr.trim()) return stream.hdr.trim();
  const hay = `${stream.name || ''} ${stream.title || ''} ${stream.rawName || ''} ${stream.rawTitle || ''} ${stream.filename || ''}`;
  const tags = [];
  if (/\b(dv|dovi|dolby[\s.]?vision)\b/i.test(hay)) tags.push('DV');
  if (/\bhdr10\+/i.test(hay)) tags.push('HDR10+');
  else if (/\bhdr10?\b/i.test(hay)) tags.push('HDR');
  return tags.join(' / ');
}

function streamHaystack(stream) {
  return `${stream.filename || ''} ${stream.title || ''} ${stream.name || ''} ${stream.rawTitle || ''} ${stream.rawName || ''}`;
}

// Mirror of server streamSourceTier(): CAM/telesync detected before WEB so
// fake "2160p WEB-DL CAM" releases are never ranked as proper releases.
function streamSourceTier(stream) {
  const known = String(stream?.sourceTier || '').toLowerCase();
  if (['remux', 'bluray', 'cam', 'web', 'hdtv', 'dvdrip'].includes(known)) return known;
  const t = streamHaystack(stream || {});
  if (/\bremux\b/i.test(t)) return 'remux';
  if (/\b(blu-?ray|bdrip|brrip|uhd-?bd)\b/i.test(t)) return 'bluray';
  if (/\b(camrip|hdcam|hdts|telesync|telecine|cam|ts)\b/i.test(t)) return 'cam';
  if (/\b(web-?dl|webrip|web)\b/i.test(t)) return 'web';
  if (/\bhdtv\b/i.test(t)) return 'hdtv';
  if (/\b(dvdrip|dvdscr|screener)\b/i.test(t)) return 'dvdrip';
  return 'unknown';
}

function streamCategory(stream) {
  if (!stream) return 'torrent';
  if (['hls', 'direct', 'torrent'].includes(stream.category)) return stream.category;
  const providerId = String(stream.providerId || '').toLowerCase();
  if (stream.kind === 'hls' || stream.isHls || stream.format === 'hls' || providerId === 'hdplay4u') return 'hls';
  if (stream.kind === 'direct') return 'direct';
  return 'torrent';
}

const STREAM_PROVIDER_LABELS = {
  torrentio: 'Torrentio',
  hdhub: 'HDHub',
  hdplay4u: 'HDPlay4u',
  desiflix: 'DesiFlix',
  comet: 'Comet',
};

function streamProviderId(stream) {
  const direct = String(stream?.providerId || '').toLowerCase().trim();
  if (direct) return direct;
  const hay = `${stream?.providerLabel || ''} ${stream?.provider || ''} ${stream?.name || ''}`.toLowerCase();
  if (hay.includes('hdplay')) return 'hdplay4u';
  if (hay.includes('hdhub') || hay.includes('hd hub')) return 'hdhub';
  if (hay.includes('desiflix') || hay.includes('desi flix')) return 'desiflix';
  if (hay.includes('comet')) return 'comet';
  if (hay.includes('torrentio')) return 'torrentio';
  return '';
}

// Category/provider chips for the current stream list: delivery category
// (Instant Play = HLS/direct, Torrents) plus one chip per provider present.
function getStreamSourceFilters() {
  const counts = new Map();
  let instant = 0;
  let torrents = 0;
  for (const stream of state.streams) {
    if (streamCategory(stream) === 'torrent') torrents += 1;
    else instant += 1;
    const pid = streamProviderId(stream);
    if (pid) counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  const filters = [{ value: 'all', label: 'All Sources' }];
  if (instant > 0) filters.push({ value: 'instant', label: `Instant Play (${instant})` });
  if (torrents > 0) filters.push({ value: 'torrent', label: `Torrents (${torrents})` });
  const knownOrder = ['torrentio', 'hdhub', 'hdplay4u', 'desiflix', 'comet'];
  const ids = [...counts.keys()].sort((a, b) => {
    const ai = knownOrder.indexOf(a);
    const bi = knownOrder.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return a.localeCompare(b);
  });
  for (const id of ids) {
    filters.push({ value: `provider:${id}`, label: `${STREAM_PROVIDER_LABELS[id] || id} (${counts.get(id)})` });
  }
  return filters;
}

// Mirror of server streamScore(): resolution + source tier (CAM heavily
// demoted) + HDR/codec/proper + instant-play bonus + language fit, with
// seeders/size as capped bonuses so high-seed CAMs rank last.
function streamScore(stream) {
  const resScores = { '4K': 600, '1440p': 500, '1080p': 350, '720p': 200, '480p': 100, SD: 40, unknown: 0 };
  const res = normalizeResolution(stream);
  let score = resScores[res] ?? resScores[String(stream.quality || '')] ?? 0;

  const tierScores = { remux: 120, bluray: 100, web: 80, hdtv: 10, dvdrip: -40, cam: -500, unknown: 0 };
  score += tierScores[streamSourceTier(stream)] || 0;

  const category = streamCategory(stream);
  if (category === 'hls') score += 50;
  else if (category === 'direct') score += 30;

  const hdr = normalizeHdr(stream);
  if (/\bDV\b/.test(hdr)) score += 45;
  else if (hdr.includes('HDR10+')) score += 35;
  else if (hdr) score += 25;

  const codec = String(stream.codec || '').toUpperCase();
  if (codec === 'AV1') score += 15;
  else if (codec === 'HEVC') score += 12;
  else if (codec === 'REMUX') score += 10;
  else if (codec === 'H.264' || codec === 'H264' || codec === 'AVC') score += 5;

  const hay = streamHaystack(stream);
  if (/\b(proper|repack|rerip)\b/i.test(hay)) score += 20;
  if (/\bimax\b/i.test(hay)) score += 10;

  const langs = Array.isArray(stream.languages)
    ? stream.languages.map((l) => String(l).toLowerCase())
    : String(stream.languages || '').toLowerCase().split(',').map((l) => l.trim()).filter(Boolean);
  if (langs.length > 0) {
    score += langs.some((l) => l.includes('english') || l.includes('multi') || l.includes('dual')) ? 15 : -15;
  }

  const seeds = Math.max(0, Number(stream.seeders) || 0);
  score += Math.min(140, Math.log10(seeds + 1) * 35);
  const sizeBytes = Math.max(0, Number(stream.sizeBytes) || 0);
  if (sizeBytes > 0) score += Math.min(25, Math.log10(sizeBytes / 1e9 + 1) * 12);
  return score;
}

function qualityScore(stream) {
  return streamScore(stream);
}

// ---------------------------------------------------------------------------
// API & Clipboard & Toasts
// ---------------------------------------------------------------------------

async function apiFetch(url, options = {}) {
  const { skipAuthHandling = false, ...rest } = options;
  const headers = { ...(rest.headers || {}) };
  let fetchOptions = { credentials: 'same-origin', ...rest, headers };
  if (rest.body && typeof rest.body === 'object' && !(rest.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    fetchOptions = { ...fetchOptions, body: JSON.stringify(rest.body) };
  }
  const res = await fetch(url, fetchOptions);
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();
  if (res.status === 401) {
    const message = (data && typeof data === 'object' && (data.error || data.message)) || 'Your session has expired. Please sign in again.';
    if (!skipAuthHandling) handleUnauthorized();
    const err = new Error(message);
    err.status = 401;
    err.unauthorized = true;
    throw err;
  }
  if (!res.ok) {
    const message = (data && typeof data === 'object' && (data.error || data.message)) || `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function copyText(text, successMsg = 'Copied to clipboard') {
  if (!text) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (!ok) throw new Error('Clipboard copy failed');
    }
    showToast(successMsg, 'success');
    return true;
  } catch {
    showToast('Could not copy automatically — select the link manually.', 'error');
    return false;
  }
}

function showToast(message, variant = 'info', options = {}) {
  const node = document.createElement('div');
  node.className = `toast is-${variant}`;
  node.innerHTML = `<span class="toast-dot" aria-hidden="true"></span><span class="toast-text">${esc(message)}</span>`;
  let timer = null;
  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 220);
  };
  if (options && options.actionLabel && typeof options.onAction === 'function') {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'toast-action';
    actionBtn.textContent = options.actionLabel;
    actionBtn.addEventListener('click', () => {
      dismiss();
      options.onAction();
    });
    node.appendChild(actionBtn);
  }
  const duration = Number(options?.durationMs) > 0
    ? Number(options.durationMs)
    : options?.actionLabel
      ? 6000
      : 3400;
  timer = setTimeout(dismiss, duration);
  el.toastStack.appendChild(node);
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'video[controls]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (node) => !node.hidden && !node.closest('[hidden]') && node.getClientRects().length > 0
  );
}

function topModal() {
  return modalStack.length > 0 ? modalStack[modalStack.length - 1].modal : null;
}

function syncModalEnvironment() {
  const top = topModal();
  for (const child of Array.from(document.body.children)) {
    if (child === el.toastStack) {
      if (child.inert) child.inert = false;
      continue;
    }
    const shouldInert = Boolean(top) && child !== top;
    if (child.inert !== shouldInert) child.inert = shouldInert;
  }
  document.body.classList.toggle('modal-open', Boolean(top));
}

function focusInitialInModal(modalEl, preferred = null) {
  let target = preferred;
  if (typeof target === 'string') target = modalEl.querySelector(target);
  if (!target) target = modalEl.querySelector('[data-modal-initial-focus]');
  if (!target) {
    const focusables = getFocusableElements(modalEl);
    target = focusables[0] || modalEl.querySelector('.modal-panel') || modalEl;
  }
  if (target === modalEl && !modalEl.hasAttribute('tabindex')) modalEl.setAttribute('tabindex', '-1');
  if (target && typeof target.focus === 'function') {
    try {
      target.focus({ preventScroll: false });
    } catch {
      target.focus();
    }
  }
}

function openModal(modalEl, options = {}) {
  const existing = modalStack.find((entry) => entry.modal === modalEl);
  if (existing) {
    if (options.dismissible !== undefined) existing.dismissible = options.dismissible !== false;
    modalEl.hidden = false;
    syncModalEnvironment();
    if (!modalEl.contains(document.activeElement)) focusInitialInModal(modalEl, options.focus || null);
    return;
  }
  const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modalStack.push({ modal: modalEl, opener, dismissible: options.dismissible !== false });
  modalEl.hidden = false;
  syncModalEnvironment();
  focusInitialInModal(modalEl, options.focus || null);
}

function closeModal(modalEl, { force = false } = {}) {
  const idx = modalStack.findIndex((entry) => entry.modal === modalEl);
  if (idx === -1) {
    modalEl.hidden = true;
    return;
  }
  const entry = modalStack[idx];
  if (entry.dismissible === false && !force) return;
  modalStack.splice(idx, 1);
  modalEl.hidden = true;
  if (modalEl === el.playerModal) {
    player.close();
    state.playerJobId = null;
    state.playerHlsUrl = null;
  }
  if (modalEl === el.detailModal) {
    state.detailOpen = false;
    state.detailLoading = false;
    state.streamsLoading = false;
    state.detailRequestId += 1;
    state.streamsRequestId += 1;
  }
  syncModalEnvironment();
  const opener = entry.opener;
  if (
    opener &&
    opener !== document.body &&
    opener !== document.documentElement &&
    opener.isConnected &&
    typeof opener.focus === 'function' &&
    !opener.closest('[inert]')
  ) {
    try {
      opener.focus();
    } catch {
      // ignore
    }
  } else {
    const top = topModal();
    if (top) focusInitialInModal(top, null);
  }
}

function handleModalTabKey(evt) {
  const top = topModal();
  if (!top) return;
  const focusables = getFocusableElements(top);
  if (focusables.length === 0) {
    evt.preventDefault();
    if (!top.hasAttribute('tabindex')) top.setAttribute('tabindex', '-1');
    top.focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!top.contains(active)) {
    evt.preventDefault();
    first.focus();
    return;
  }
  if (evt.shiftKey) {
    if (active === first || active === top) {
      evt.preventDefault();
      last.focus();
    }
  } else if (active === last) {
    evt.preventDefault();
    first.focus();
  }
}

function confirmDialog(title, message, acceptLabel = 'Confirm') {
  el.confirmModalTitle.textContent = title;
  el.confirmModalMessage.textContent = message;
  el.confirmAcceptBtn.textContent = acceptLabel;
  openModal(el.confirmModal, { focus: el.confirmCancelBtn });
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
  });
}

function resolveConfirm(result) {
  closeModal(el.confirmModal);
  if (state.confirmResolver) {
    const fn = state.confirmResolver;
    state.confirmResolver = null;
    fn(result);
  }
}

// ---------------------------------------------------------------------------
// Session Auth & Sign Out
// ---------------------------------------------------------------------------

function revealApp() {
  document.documentElement.classList.remove('auth-boot');
}

function loginRedirectUrl() {
  const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  return `/login?next=${encodeURIComponent(next)}`;
}

function redirectToLogin() {
  if (state.redirectingToLogin) return;
  state.redirectingToLogin = true;
  stopLiveUpdates();
  window.location.replace(loginRedirectUrl());
}

function renderAuthUi() {
  const showSignOut = Boolean(state.authRequired && state.authenticated);
  setHidden(el.signOutBtn, !showSignOut);
  if (showSignOut && !state.signingOut) {
    el.signOutBtn.title = 'Sign out';
    setAttr(el.signOutBtn, 'aria-label', 'Sign out');
  }
}

function setSignOutBusy(busy) {
  if (!el.signOutBtn) return;
  el.signOutBtn.disabled = busy;
  setAttr(el.signOutBtn, 'aria-busy', busy ? 'true' : 'false');
  if (busy) {
    setAttr(el.signOutBtn, 'aria-label', 'Signing out…');
    el.signOutBtn.title = 'Signing out…';
    el.signOutBtn.innerHTML = `<span class="spinner"></span><span class="hide-sm signout-label">Signing out…</span>`;
  } else {
    setAttr(el.signOutBtn, 'aria-label', 'Sign out');
    el.signOutBtn.title = 'Sign out';
    el.signOutBtn.innerHTML = `${SIGN_OUT_ICON}<span class="hide-sm signout-label">Sign out</span>`;
  }
}

async function handleSignOut() {
  if (state.signingOut) return;
  state.signingOut = true;
  setSignOutBusy(true);
  stopLiveUpdates();
  try {
    const res = await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok && res.status !== 401) throw new Error(`Server responded with ${res.status}.`);
    state.authenticated = false;
    state.authState = 'unauthorized';
    const next = encodeURIComponent(`${window.location.pathname}${window.location.search}${window.location.hash}`);
    window.location.replace(`/login?signedout=1&next=${next}`);
  } catch (err) {
    state.signingOut = false;
    setSignOutBusy(false);
    showToast(err?.message ? `Could not sign out: ${err.message}` : 'Could not sign out. Check your connection.', 'error');
    if (state.authState === 'ok') connectEvents();
  }
}

function handleUnauthorized() {
  if (state.authState === 'unauthorized') return;
  state.authState = 'unauthorized';
  state.authenticated = false;
  setSseIndicator('unauthorized');
  renderAuthUi();
  redirectToLogin();
}

// ---------------------------------------------------------------------------
// Navigation & View Switching
// ---------------------------------------------------------------------------

function switchNav(target) {
  if (target === 'downloads') {
    state.view = 'downloads';
  } else if (target === 'pool') {
    state.view = 'pool';
  } else {
    state.view = 'discover';
    if (state.catalogType !== target) {
      state.catalogType = target;
      state.genre = 'All';
      renderGenreChips();
      loadCatalog({ reset: true });
    }
  }

  el.discoverView.hidden = state.view !== 'discover';
  el.downloadsView.hidden = state.view !== 'downloads';
  if (el.poolView) el.poolView.hidden = state.view !== 'pool';

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    const navTarget = btn.dataset.nav;
    const isActive =
      ((state.view === 'downloads' || state.view === 'pool') && navTarget === 'downloads') ||
      (state.view === 'discover' && navTarget === state.catalogType);
    btn.classList.toggle('is-active', isActive);
  });

  if (state.view === 'downloads') {
    renderDownloads();
    renderCache();
  } else if (state.view === 'pool' && poolController) {
    poolController.load({ refresh: true });
  }
  renderMiniBar();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------------------------------------------------------------------------
// Discover / Catalog
// ---------------------------------------------------------------------------

function renderGenreChips() {
  el.genreChips.innerHTML = GENRES.map(
    (g) =>
      `<button type="button" role="tab" aria-selected="${state.genre === g}" class="chip${state.genre === g ? ' is-active' : ''}" data-genre="${esc(g)}">${esc(g)}</button>`
  ).join('');
}

function updateCatalogHeader() {
  const isSeries = state.catalogType === 'series';
  if (state.search) {
    el.catalogHeading.textContent = `Search: “${state.search}”`;
    el.catalogSubtitle.textContent = `Showing ${isSeries ? 'series' : 'movie'} matches from Cinemeta.`;
  } else if (state.genre !== 'All') {
    el.catalogHeading.textContent = `${state.genre} ${isSeries ? 'Series' : 'Movies'}`;
    el.catalogSubtitle.textContent = `Curated ${state.genre.toLowerCase()} titles ready to inspect & leech.`;
  } else {
    el.catalogHeading.textContent = isSeries ? 'Top Series' : 'Top Movies';
    el.catalogSubtitle.textContent = 'Trending & top-rated releases powered by Cinemeta & Torrentio.';
  }
  el.catalogMeta.textContent = state.metas.length > 0 ? `${state.metas.length} titles` : '';
}

function renderCatalogSkeletons(count = 14) {
  el.catalogGrid.innerHTML = Array.from({ length: count })
    .map(
      () => `
      <div class="skeleton-card" aria-hidden="true">
        <div class="poster-media skeleton-box"></div>
        <div class="skeleton-line skeleton-box"></div>
        <div class="skeleton-line short skeleton-box"></div>
      </div>`
    )
    .join('');
}

function renderPosterCard(meta) {
  const poster = safeUrl(meta.poster, POSTER_FALLBACK);
  const year = meta.releaseInfo || meta.year || '';
  const rating = meta.imdbRating && Number(meta.imdbRating) > 0 ? Number(meta.imdbRating).toFixed(1) : '';
  const genres = formatArrayOrString(meta.genres, 2);

  return `
    <button type="button" class="poster-card" data-meta-type="${esc(meta.type || state.catalogType)}" data-meta-id="${esc(meta.id)}">
      <div class="poster-media">
        <img class="poster-img" src="${esc(poster)}" alt="${esc(meta.name)}" loading="lazy" decoding="async" data-fallback="poster" />
        <div class="poster-scrim"></div>
        <div class="poster-badges">
          ${
            rating
              ? `<span class="badge-rating" title="IMDb rating"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" aria-hidden="true"><path d="M12 2l2.9 6.26L22 9.27l-5 4.87L18.18 22 12 18.56 5.82 22 7 14.14l-5-4.87 7.1-1.01z"/></svg>${esc(rating)}</span>`
              : ''
          }
          ${year ? `<span class="badge-year">${esc(String(year).slice(0, 9))}</span>` : ''}
        </div>
        <span class="poster-hover-cta">View Streams</span>
      </div>
      <div class="poster-info">
        <h3 class="poster-title">${esc(meta.name || 'Untitled')}</h3>
        ${genres ? `<p class="poster-genres">${esc(genres)}</p>` : ''}
      </div>
    </button>
  `;
}

async function loadCatalog({ reset = false } = {}) {
  const reqId = ++state.catalogRequestId;
  const skip = reset ? 0 : state.metas.length;

  if (reset) {
    state.catalogLoading = true;
    state.catalogError = null;
    state.metas = [];
    state.hasMore = false;
    el.catalogState.hidden = true;
    el.loadMoreWrap.hidden = true;
    renderCatalogSkeletons(14);
    updateCatalogHeader();
  } else {
    state.catalogLoadingMore = true;
    el.loadMoreBtn.disabled = true;
    el.loadMoreBtn.innerHTML = `<span class="spinner"></span><span>Loading…</span>`;
  }

  try {
    const params = new URLSearchParams();
    if (state.search) params.set('search', state.search);
    if (state.genre && state.genre !== 'All' && !state.search) params.set('genre', state.genre);
    if (skip > 0) params.set('skip', String(skip));

    const qs = params.toString();
    const url = `/api/catalog/${encodeURIComponent(state.catalogType)}/top${qs ? `?${qs}` : ''}`;
    const data = await apiFetch(url);
    if (reqId !== state.catalogRequestId) return;

    const incoming = Array.isArray(data.metas) ? data.metas : [];
    const seen = new Set(state.metas.map((m) => m.id));
    for (const item of incoming) {
      if (item && item.id && !seen.has(item.id)) {
        seen.add(item.id);
        state.metas.push(item);
      }
    }
    state.hasMore = Boolean(data.hasMore);
    renderCatalogResults();
  } catch (err) {
    if (reqId !== state.catalogRequestId) return;
    if (err?.unauthorized) {
      if (reset) {
        el.catalogGrid.innerHTML = '';
        el.catalogState.hidden = true;
      }
      return;
    }
    if (reset) {
      state.catalogError = err.message || 'Could not load catalog.';
      el.catalogGrid.innerHTML = '';
      el.catalogState.hidden = false;
      el.catalogState.className = 'state-box is-error';
      el.catalogState.innerHTML = `
        <div class="state-box-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        </div>
        <h3>Catalog unavailable</h3>
        <p>${esc(state.catalogError)}</p>
        <button type="button" class="btn btn-primary" id="retryCatalogBtn">Retry</button>
      `;
      document.getElementById('retryCatalogBtn')?.addEventListener('click', () => loadCatalog({ reset: true }));
    } else {
      showToast(`Failed to load more titles: ${err.message}`, 'error');
    }
  } finally {
    if (reqId === state.catalogRequestId) {
      state.catalogLoading = false;
      state.catalogLoadingMore = false;
      el.loadMoreBtn.disabled = false;
      el.loadMoreBtn.innerHTML = `<span>Load More</span>`;
    }
  }
}

function renderCatalogResults() {
  updateCatalogHeader();
  if (state.metas.length === 0) {
    el.catalogGrid.innerHTML = '';
    el.loadMoreWrap.hidden = true;
    el.catalogState.hidden = false;
    el.catalogState.className = 'state-box';
    el.catalogState.innerHTML = `
      <div class="state-box-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      </div>
      <h3>No titles found</h3>
      <p>${state.search ? `Nothing matched “${esc(state.search)}”. Try another keyword or switch Movies/Series.` : 'No entries were returned for this filter.'}</p>
      <button type="button" class="btn btn-secondary" id="resetCatalogBtn">${state.search ? 'Clear Search' : 'Show All'}</button>
    `;
    document.getElementById('resetCatalogBtn')?.addEventListener('click', () => {
      state.search = '';
      state.genre = 'All';
      el.searchInput.value = '';
      el.searchClearBtn.hidden = true;
      renderGenreChips();
      loadCatalog({ reset: true });
    });
    return;
  }

  el.catalogState.hidden = true;
  el.catalogGrid.innerHTML = state.metas.map(renderPosterCard).join('');
  el.loadMoreWrap.hidden = !state.hasMore;
}

// ---------------------------------------------------------------------------
// Title Detail Modal & Streams
// ---------------------------------------------------------------------------

async function openTitleDetail(type, id) {
  const reqId = ++state.detailRequestId;
  state.detailOpen = true;
  state.detailLoading = true;
  state.detailError = null;
  state.activeMeta = null;
  state.activeSeason = null;
  state.activeEpisode = null;
  state.streams = [];
  state.streamsSource = null;
  state.streamsWarning = null;
  state.streamsLoading = true;
  state.streamsError = null;
  state.streamFilter = 'All';
  state.streamSort = 'best';
  state.streamLimit = STREAM_PAGE_SIZE;

  el.detailModalBody.innerHTML = `
    <h2 class="sr-only" id="detailModalTitle">Title details</h2>
    <div class="inline-loading" style="min-height: 360px">
      <div class="spinner spinner-lg"></div>
      <span>Loading title details…</span>
    </div>
  `;
  openModal(el.detailModal);
  const detailPanel = el.detailModal.querySelector('.modal-detail');
  if (detailPanel) detailPanel.scrollTop = 0;

  try {
    const data = await apiFetch(`/api/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}`);
    if (reqId !== state.detailRequestId || !state.detailOpen) return;
    const meta = data.meta || data;
    state.activeMeta = meta;
    state.detailLoading = false;

    const videos = Array.isArray(meta.videos) ? meta.videos : [];
    if (meta.type === 'series' && videos.length > 0) {
      const grouped = groupEpisodesBySeason(videos);
      const seasons = Object.keys(grouped).map(Number).sort((a, b) => {
        if (a === 0) return 1;
        if (b === 0) return -1;
        return a - b;
      });
      state.activeSeason = seasons[0];
      state.activeEpisode = grouped[state.activeSeason][0];
      renderDetailModal();
      loadStreams('series', buildEpisodeStreamId(meta.id, state.activeEpisode));
    } else {
      renderDetailModal();
      loadStreams(meta.type || type, meta.id);
    }
  } catch (err) {
    if (reqId !== state.detailRequestId || !state.detailOpen) return;
    state.detailLoading = false;
    state.streamsLoading = false;
    state.detailError = err.message || 'Failed to load title details.';
    el.detailModalBody.innerHTML = `
      <h2 class="sr-only" id="detailModalTitle">Title details</h2>
      <div class="inline-loading" style="min-height: 320px">
        <p style="color:#fda4af;margin:0">${esc(state.detailError)}</p>
        <button type="button" class="btn btn-primary" id="retryMetaBtn">Retry</button>
      </div>
    `;
    document.getElementById('retryMetaBtn')?.addEventListener('click', () => openTitleDetail(type, id));
  }
}

function groupEpisodesBySeason(videos) {
  const map = {};
  for (const v of videos) {
    const s = Number.isFinite(Number(v.season)) ? Number(v.season) : 1;
    if (!map[s]) map[s] = [];
    map[s].push(v);
  }
  for (const s of Object.keys(map)) {
    map[s].sort((a, b) => (Number(a.episode) || 0) - (Number(b.episode) || 0));
  }
  return map;
}

function buildEpisodeStreamId(imdbId, ep) {
  if (!ep) return imdbId;
  if (typeof ep.id === 'string' && ep.id.includes(':')) return ep.id;
  return `${imdbId}:${ep.season ?? 1}:${ep.episode ?? 1}`;
}

function renderDetailModal() {
  const meta = state.activeMeta;
  if (!meta) return;

  const poster = safeUrl(meta.poster, POSTER_FALLBACK);
  const backdrop = safeUrl(meta.background || meta.poster, '');
  const year = meta.year || meta.releaseInfo || '';
  const rating = meta.imdbRating && Number(meta.imdbRating) > 0 ? Number(meta.imdbRating).toFixed(1) : '';
  const runtime = meta.runtime || '';
  const genres = Array.isArray(meta.genres) ? meta.genres : [];
  const director = formatArrayOrString(meta.director, 4);
  const cast = formatArrayOrString(meta.cast, 6);
  const videos = Array.isArray(meta.videos) ? meta.videos : [];
  const isSeries = meta.type === 'series' && videos.length > 0;

  let episodesHtml = '';
  if (isSeries) {
    const grouped = groupEpisodesBySeason(videos);
    const seasons = Object.keys(grouped).map(Number).sort((a, b) => {
      if (a === 0) return 1;
      if (b === 0) return -1;
      return a - b;
    });
    const seasonEps = grouped[state.activeSeason] || [];

    episodesHtml = `
      <section class="detail-episodes-section">
        <div class="section-heading-row">
          <h3 class="section-title">Episodes</h3>
          ${state.activeEpisode ? `<span class="job-ep-pill">${esc(formatEpCode(state.activeEpisode.season, state.activeEpisode.episode))} selected</span>` : ''}
        </div>
        <div class="season-tabs">
          ${seasons
            .map(
              (s) =>
                `<button type="button" class="chip${s === state.activeSeason ? ' is-active' : ''}" data-season="${s}">${s === 0 ? 'Specials' : `Season ${s}`}</button>`
            )
            .join('')}
        </div>
        <div class="episode-list" id="episodeList">
          ${seasonEps
            .map((ep) => {
              const selected =
                state.activeEpisode &&
                state.activeEpisode.season === ep.season &&
                state.activeEpisode.episode === ep.episode;
              const code = formatEpCode(ep.season, ep.episode);
              const thumb = safeUrl(ep.thumbnail || meta.background || meta.poster, THUMB_FALLBACK);
              return `
                <button type="button" class="episode-card${selected ? ' is-selected' : ''}" data-ep-season="${esc(ep.season)}" data-ep-num="${esc(ep.episode)}" data-ep-id="${esc(ep.id || '')}">
                  <div class="episode-thumb">
                    <img src="${esc(thumb)}" alt="${esc(ep.title || code)}" loading="lazy" data-fallback="thumb" />
                    <span class="episode-code-overlay">${esc(code)}</span>
                  </div>
                  <div class="episode-meta">
                    <p class="episode-title">${esc(ep.title || `Episode ${ep.episode}`)}</p>
                    ${ep.overview ? `<p class="episode-overview">${esc(ep.overview)}</p>` : ''}
                  </div>
                </button>
              `;
            })
            .join('')}
        </div>
      </section>
    `;
  }

  el.detailModalBody.innerHTML = `
    <div class="detail-hero">
      ${backdrop ? `<div class="detail-backdrop"></div>` : ''}
      <div class="detail-backdrop-scrim"></div>
      <div class="detail-hero-content">
        <div class="detail-poster">
          <img src="${esc(poster)}" alt="${esc(meta.name)}" data-fallback="poster" />
        </div>
        <div>
          <h2 class="detail-title" id="detailModalTitle">${esc(meta.name || 'Untitled')}</h2>
          <div class="detail-facts">
            ${rating ? `<span class="fact-pill rating">★ ${esc(rating)} IMDb</span>` : ''}
            ${year ? `<span class="fact-pill">${esc(year)}</span>` : ''}
            ${runtime ? `<span class="fact-pill">${esc(runtime)}</span>` : ''}
            <span class="fact-pill">${meta.type === 'series' ? 'Series' : 'Movie'}</span>
          </div>
          ${
            genres.length
              ? `<div class="detail-genres">${genres.map((g) => `<span class="genre-tag">${esc(g)}</span>`).join('')}</div>`
              : ''
          }
          ${meta.description ? `<p class="detail-overview">${esc(meta.description)}</p>` : ''}
          ${
            director || cast
              ? `<div class="detail-credits">
                  ${director ? `<div><strong>Director:</strong> ${esc(director)}</div>` : ''}
                  ${cast ? `<div><strong>Cast:</strong> ${esc(cast)}</div>` : ''}
                </div>`
              : ''
          }
        </div>
      </div>
    </div>

    <div class="detail-sections">
      ${episodesHtml}
      <section class="detail-streams-section" id="detailStreamsSection">
        ${renderStreamsSectionHtml()}
      </section>
    </div>
  `;

  if (backdrop) {
    const backdropEl = el.detailModalBody.querySelector('.detail-backdrop');
    if (backdropEl) {
      const safeBackdrop = backdrop.replace(/["\\\n\r]/g, (ch) => encodeURIComponent(ch));
      backdropEl.style.backgroundImage = `url("${safeBackdrop}")`;
    }
  }
  updateStreamsControlsState();
  renderStreamsListArea();
}

function getFilteredStreamEntries() {
  const entries = state.streams.map((stream, index) => ({ stream, index }));
  let list = entries;
  if (state.streamFilter !== 'All') {
    list = list.filter(({ stream }) => {
      if (state.streamFilter === 'HDR') return Boolean(normalizeHdr(stream));
      return normalizeResolution(stream) === state.streamFilter;
    });
  }
  if (state.streamSourceFilter && state.streamSourceFilter !== 'all') {
    list = list.filter(({ stream }) => {
      if (state.streamSourceFilter === 'instant') return streamCategory(stream) !== 'torrent';
      if (state.streamSourceFilter === 'torrent') return streamCategory(stream) === 'torrent';
      if (state.streamSourceFilter.startsWith('provider:')) {
        return streamProviderId(stream) === state.streamSourceFilter.slice('provider:'.length);
      }
      return true;
    });
  }
  switch (state.streamSort) {
    case 'seeds':
      list.sort((a, b) => (Number(b.stream.seeders) || 0) - (Number(a.stream.seeders) || 0));
      break;
    case 'largest':
      list.sort((a, b) => (Number(b.stream.sizeBytes) || 0) - (Number(a.stream.sizeBytes) || 0));
      break;
    case 'smallest':
      list.sort((a, b) => {
        const av = Number(a.stream.sizeBytes) || Number.MAX_SAFE_INTEGER;
        const bv = Number(b.stream.sizeBytes) || Number.MAX_SAFE_INTEGER;
        return av - bv;
      });
      break;
    case 'best':
    default:
      list.sort((a, b) => qualityScore(b.stream) - qualityScore(a.stream));
      break;
  }
  return list;
}

function streamsHeadingSuffix() {
  return state.activeMeta?.type === 'series' && state.activeEpisode
    ? ` — ${formatEpCode(state.activeEpisode.season, state.activeEpisode.episode)}`
    : '';
}

function renderStreamsSectionHtml() {
  const headingSuffix = streamsHeadingSuffix();
  const sourceLabel = (() => {
    switch (state.streamsSource) {
      case 'comet': return 'Comet Fallback';
      case 'hdplay4u': return 'HDPlay4u';
      case 'hdhub': return 'HDHub';
      case 'desiflix': return 'DesiFlix';
      case 'merged': return 'Merged Sources';
      case 'torrentio': return 'Torrentio';
      default: return state.streamsSource || '';
    }
  })();
  const sourceBadge = state.streamsSource
    ? `<span class="source-badge${state.streamsSource === 'comet' ? ' is-fallback' : ''}">${esc(sourceLabel)}</span>`
    : '';
  const warningHtml = state.streamsWarning
    ? `<div class="warning-banner">${esc(state.streamsWarning)}</div>`
    : '';

  if (state.streamsLoading) {
    return `
      <div class="section-heading-row">
        <h3 class="section-title">Streams${esc(headingSuffix)}</h3>
      </div>
      <div class="inline-loading">
        <div class="spinner spinner-lg"></div>
        <span>Fetching streams from Torrentio…</span>
      </div>
    `;
  }

  if (state.streamsError) {
    return `
      <div class="section-heading-row">
        <h3 class="section-title">Streams${esc(headingSuffix)}</h3>
      </div>
      <div class="state-box is-error" style="margin:12px auto">
        <h3>Couldn’t load streams</h3>
        <p>${esc(state.streamsError)}</p>
        <button type="button" class="btn btn-primary btn-sm" id="retryStreamsBtn">Retry</button>
      </div>
    `;
  }

  if (state.streams.length === 0) {
    return `
      <div class="section-heading-row">
        <h3 class="section-title">Streams${esc(headingSuffix)} ${sourceBadge}</h3>
      </div>
      ${warningHtml}
      <div class="state-box" style="margin:12px auto">
        <h3>No streams available</h3>
        <p>Torrentio returned no magnet streams for this title yet. You can also paste any magnet manually.</p>
      </div>
    `;
  }

  const controlsHtml = `
    <div class="streams-controls">
      <div>
        <div class="filter-pills">
          ${STREAM_FILTERS.map(
            (f) =>
              `<button type="button" class="chip${state.streamFilter === f ? ' is-active' : ''}" data-stream-filter="${esc(f)}" aria-pressed="${state.streamFilter === f}">${esc(f)}</button>`
          ).join('')}
        </div>
        <div class="filter-pills stream-source-pills" role="group" aria-label="Filter by source">
          ${getStreamSourceFilters()
            .map(
              (f) =>
                `<button type="button" class="chip${state.streamSourceFilter === f.value ? ' is-active' : ''}" data-stream-source-filter="${esc(f.value)}" aria-pressed="${state.streamSourceFilter === f.value}">${esc(f.label)}</button>`
            )
            .join('')}
        </div>
      </div>
      <select class="sort-select" id="streamSortSelect" aria-label="Sort streams">
        <option value="best"${state.streamSort === 'best' ? ' selected' : ''}>Best (Quality + Source + Seeds)</option>
        <option value="seeds"${state.streamSort === 'seeds' ? ' selected' : ''}>Most Seeders</option>
        <option value="largest"${state.streamSort === 'largest' ? ' selected' : ''}>Largest</option>
        <option value="smallest"${state.streamSort === 'smallest' ? ' selected' : ''}>Smallest</option>
      </select>
    </div>
  `;

  return `
    <div class="section-heading-row">
      <h3 class="section-title">Streams${esc(headingSuffix)} ${sourceBadge}</h3>
      <span class="jobs-count-label" id="streamsCountLabel"></span>
    </div>
    ${warningHtml}
    ${controlsHtml}
    <div id="streamsListArea"></div>
  `;
}

function renderStreamsMoreHtml(total) {
  if (total <= state.streamLimit) return '';
  const remaining = total - state.streamLimit;
  const nextCount = Math.min(STREAM_PAGE_SIZE, remaining);
  return `
    <div class="streams-more-wrap" id="streamsMoreWrap">
      <button type="button" class="btn btn-secondary" id="streamsMoreBtn">Show ${nextCount} more stream${nextCount === 1 ? '' : 's'}</button>
      <span class="jobs-count-label">Showing ${Math.min(state.streamLimit, total)} of ${total}</span>
    </div>
  `;
}

function renderStreamsListArea({ resetLimit = false } = {}) {
  const container = document.getElementById('detailStreamsSection');
  if (!container) return;
  const area = container.querySelector('#streamsListArea');
  if (!area) return;
  if (resetLimit) state.streamLimit = STREAM_PAGE_SIZE;
  const entries = getFilteredStreamEntries();
  const countLabel = container.querySelector('#streamsCountLabel');
  if (countLabel) setText(countLabel, `${entries.length} of ${state.streams.length}`);
  if (entries.length === 0) {
    area.innerHTML = `
      <div class="state-box" style="margin:12px auto">
        <h3>No streams match the current filters</h3>
        <p>Try switching the quality or source filter back to All.</p>
        <button type="button" class="btn btn-secondary btn-sm" data-stream-filter="All">Show All Streams</button>
      </div>
    `;
    return;
  }
  const visible = entries.slice(0, state.streamLimit);
  area.innerHTML = `<div class="streams-list" id="streamsList">${visible
    .map(({ stream, index }) => renderStreamCard(stream, index))
    .join('')}</div>${renderStreamsMoreHtml(entries.length)}`;
}

function updateStreamsControlsState() {
  const container = document.getElementById('detailStreamsSection');
  if (!container) return;
  container.querySelectorAll('.filter-pills [data-stream-filter]').forEach((btn) => {
    const active = btn.dataset.streamFilter === state.streamFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  container.querySelectorAll('[data-stream-source-filter]').forEach((btn) => {
    const active = btn.dataset.streamSourceFilter === state.streamSourceFilter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const select = container.querySelector('#streamSortSelect');
  if (select && select.value !== state.streamSort) select.value = state.streamSort;
}

function showMoreStreams() {
  const listEl = document.getElementById('streamsList');
  if (!listEl) return;
  const entries = getFilteredStreamEntries();
  const start = state.streamLimit;
  const next = entries.slice(start, start + STREAM_PAGE_SIZE);
  if (next.length === 0) return;
  listEl.insertAdjacentHTML(
    'beforeend',
    next.map(({ stream, index }) => renderStreamCard(stream, index)).join('')
  );
  state.streamLimit = start + next.length;
  const moreHtml = renderStreamsMoreHtml(entries.length);
  const moreWrap = document.getElementById('streamsMoreWrap');
  if (moreWrap) {
    if (moreHtml) moreWrap.outerHTML = moreHtml;
    else moreWrap.remove();
  } else if (moreHtml) {
    listEl.insertAdjacentHTML('afterend', moreHtml);
  }
}

function getStreamCardState(stream, origIdx) {
  const job = findJobForStream(stream);
  const cardStateClass = job ? (job.status === 'ready' ? 'is-ready' : job.status === 'error' ? '' : 'is-active') : '';
  let kind = 'idle';
  let statusText = '';
  let statusClass = '';
  let actionsHtml = '';
  let actionsSig = '';

  if (job && job.status === 'ready' && isOffloadBlocking(job.offload)) {
    const offload = normalizeOffload(job.offload);
    const pct = offload ? offloadProgressPercent(offload) : 0;
    const offloadStatusText = offload?.state === 'restoring'
      ? `● Restoring from GitHub... ${pct}%`
      : offload?.state === 'uploading'
        ? `● Moving to GitHub... ${pct}%`
        : '● GitHub transfer queued';
    const offloadActionsHtml = `<button type="button" class="btn btn-secondary btn-sm" data-jump-downloads="1">View Progress</button>`;
    const offloadActionsSig = `offload-${offload?.state || 'active'}|${job.id}|${pct}|${origIdx}`;
    return {
      cardStateClass: 'is-active',
      statusText: offloadStatusText,
      statusClass: 'is-active',
      actionsHtml: offloadActionsHtml,
      actionsSig: offloadActionsSig,
      sig: `offload|${offload?.state || ''}|${job.id}|${pct}|${offloadActionsSig}`,
    };
  }

  if (job && job.status === 'ready' && normalizeOffload(job.offload)?.state === 'offloaded') {
    return {
      cardStateClass: 'is-ready is-offloaded',
      statusText: '● On GitHub — streams directly',
      statusClass: 'is-ready',
      actionsHtml: `
        <button type="button" class="btn btn-ready btn-sm" data-stream-play="${esc(job.id)}">Play</button>
        <button type="button" class="btn btn-secondary btn-sm" data-stream-copy-link="${esc(job.id)}">Copy Link</button>
        <button type="button" class="btn btn-ghost btn-sm" data-stream-restore="${esc(job.id)}">Restore</button>
      `,
      actionsSig: `offloaded-ready|${job.id}|${origIdx}`,
      sig: `offloaded-ready|${job.id}|${origIdx}`,
    };
  }

  if (stream.kind === 'hls') {
    const canPlayHls = canPlayHlsStreams() && Boolean(stream.proxyUrl || stream.url);
    const playHlsBtnHtml = canPlayHls
      ? `<button type="button" class="btn btn-ghost btn-sm" data-stream-play-hls="${origIdx}">Play HLS</button>`
      : '';
    if (job && job.status === 'ready') {
      kind = 'ready';
      statusText = '● Ready in cache';
      statusClass = 'is-ready';
      actionsHtml = `
        <button type="button" class="btn btn-ready btn-sm" data-stream-play="${esc(job.id)}">Play</button>
        <button type="button" class="btn btn-secondary btn-sm" data-stream-copy-link="${esc(job.id)}">Copy Link</button>
        <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-hls="${origIdx}">HLS</button>
      `;
      actionsSig = `hls-ready|${job.id}|${origIdx}`;
    } else if (job && (job.status === 'downloading' || job.status === 'resolving')) {
      kind = 'active';
      const pct = Math.round((Number(job.progress) || 0) * 100);
      statusText = job.status === 'resolving' ? '● Preparing HLS download…' : `● Downloading ${pct}%`;
      statusClass = 'is-active';
      actionsHtml = `
        <button type="button" class="btn btn-secondary btn-sm" data-jump-downloads="1">View Progress</button>
        <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-hls="${origIdx}">Copy HLS</button>
      `;
      actionsSig = `hls-active|${job.id}|${origIdx}`;
    } else {
      if (job && job.status === 'error') {
        kind = 'error';
        statusText = '● Previous download failed';
        statusClass = 'is-error';
      } else {
        statusText = '● Instant HLS stream (or leech to box)';
        statusClass = 'is-ready';
      }
      actionsHtml = `
        <button type="button" class="btn btn-primary btn-sm" data-stream-leech="${origIdx}">Leech &amp; Get Link</button>
        ${playHlsBtnHtml}
        <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-hls="${origIdx}">Copy HLS</button>
      `;
      actionsSig = `hls-idle|${origIdx}|${canPlayHls ? 1 : 0}`;
    }
    return {
      cardStateClass: kind === 'ready' ? 'is-ready' : kind === 'active' ? 'is-active' : '',
      statusText,
      statusClass,
      actionsHtml,
      actionsSig,
      sig: `hls|${kind}|${job ? job.id : ''}|${statusText}|${actionsSig}`,
    };
  }

  if (job && job.status === 'ready') {
    kind = 'ready';
    statusText = '● Ready in cache';
    statusClass = 'is-ready';
    actionsHtml = `
      <button type="button" class="btn btn-ready btn-sm" data-stream-play="${esc(job.id)}">Play</button>
      <button type="button" class="btn btn-secondary btn-sm" data-stream-copy-link="${esc(job.id)}">Copy Link</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Magnet</button>
    `;
    actionsSig = `ready|${job.id}|${origIdx}`;
  } else if (job && (job.status === 'downloading' || job.status === 'resolving')) {
    kind = 'active';
    const pct = Math.round((Number(job.progress) || 0) * 100);
    statusText = job.status === 'resolving' ? '● Resolving metadata…' : `● Downloading ${pct}%`;
    statusClass = 'is-active';
    actionsHtml = `
      <button type="button" class="btn btn-secondary btn-sm" data-jump-downloads="1">View Progress</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Copy Magnet</button>
    `;
    actionsSig = `active|${job.id}|${origIdx}`;
  } else {
    if (job && job.status === 'error') {
      kind = 'error';
      statusText = '● Previous attempt failed';
      statusClass = 'is-error';
    }
    actionsHtml = `
      <button type="button" class="btn btn-primary btn-sm" data-stream-leech="${origIdx}">Leech &amp; Get Link</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Copy Magnet</button>
    `;
    actionsSig = `idle|${origIdx}`;
  }

  return {
    cardStateClass,
    statusText,
    statusClass,
    actionsHtml,
    actionsSig,
    sig: `${kind}|${job ? job.id : ''}|${statusText}|${actionsSig}`,
  };
}

function renderStreamCard(stream, origIdx) {
  const res = normalizeResolution(stream);
  const hdr = normalizeHdr(stream);
  const seeds = Number(stream.seeders);
  const hasSeeds = stream.kind !== 'hls' && stream.kind !== 'direct' && Number.isFinite(seeds);
  const size = stream.sizeLabel || (stream.sizeBytes ? formatBytes(stream.sizeBytes) : '');
  const languages = formatArrayOrString(stream.languages, 4);
  const provider = stream.provider || '';
  const codec = stream.codec || '';
  const category = streamCategory(stream);
  const tier = streamSourceTier(stream);
  const tierLabel = { remux: 'REMUX', bluray: 'BluRay', cam: 'CAM', web: 'WEB-DL', hdtv: 'HDTV', dvdrip: 'DVDRip' }[tier] || '';
  const sourceLabel = stream.providerLabel || STREAM_PROVIDER_LABELS[streamProviderId(stream)] || '';
  const kindLabel = category === 'hls' ? 'HLS Instant' : category === 'direct' ? 'Direct' : '';
  const subtitle = stream.kind === 'hls'
    ? (stream.title || stream.filename || '')
    : (stream.filename || stream.rawTitle || stream.title || stream.rawName || '');
  const resClass = res === '4K' ? 'spill-4k' : res === '1080p' ? 'spill-1080p' : res === '720p' ? 'spill-720p' : '';
  const seedClass = hasSeeds
    ? seeds >= 50
      ? 'spill-seeds-high'
      : seeds >= 10
        ? 'spill-seeds-mid'
        : 'spill-seeds-low'
    : '';
  const st = getStreamCardState(stream, origIdx);
  const streamKey = stream.kind === 'hls' || stream.kind === 'direct'
    ? String(stream.jobId || stream.url || origIdx)
    : jobStreamKey(stream.infoHash, stream.fileIdx);

  return `
    <div class="stream-card${st.cardStateClass ? ` ${st.cardStateClass}` : ''}" data-stream-key="${esc(streamKey)}" data-stream-index="${origIdx}" data-stream-sig="${esc(st.sig)}" data-stream-actions-sig="${esc(st.actionsSig)}">
      <div class="stream-info">
        <div class="stream-pills">
          ${res ? `<span class="spill ${resClass}">${esc(res)}</span>` : ''}
          ${tierLabel ? `<span class="spill ${tier === 'cam' ? 'spill-cam' : 'spill-tier'}">${esc(tierLabel)}</span>` : ''}
          ${hdr ? `<span class="spill spill-hdr">${esc(hdr)}</span>` : ''}
          ${codec ? `<span class="spill">${esc(codec)}</span>` : ''}
          ${size ? `<span class="spill">${esc(size)}</span>` : ''}
          ${hasSeeds ? `<span class="spill ${seedClass}">▲ ${seeds}</span>` : ''}
          ${kindLabel ? `<span class="spill spill-instant">${esc(kindLabel)}</span>` : ''}
          ${sourceLabel && sourceLabel !== provider ? `<span class="spill spill-source">${esc(sourceLabel)}</span>` : ''}
          ${provider ? `<span class="spill">${esc(provider)}</span>` : ''}
          ${languages ? `<span class="spill">${esc(languages)}</span>` : ''}
        </div>
        ${subtitle ? `<p class="stream-filename">${esc(subtitle)}</p>` : ''}
        <div class="stream-inline-status${st.statusText ? ` ${st.statusClass}` : ''}"${st.statusText ? '' : ' hidden'}>${esc(st.statusText)}</div>
      </div>
      <div class="stream-actions">${st.actionsHtml}</div>
    </div>
  `;
}

function patchStreamCard(card, stream, origIdx) {
  const st = getStreamCardState(stream, origIdx);
  if (card.dataset.streamSig === st.sig) return;
  const cardClass = `stream-card${st.cardStateClass ? ` ${st.cardStateClass}` : ''}`;
  if (card.className !== cardClass) card.className = cardClass;
  const statusEl = card.querySelector('.stream-inline-status');
  if (statusEl) {
    setText(statusEl, st.statusText);
    setClass(statusEl, `stream-inline-status${st.statusText ? ` ${st.statusClass}` : ''}`);
    setHidden(statusEl, !st.statusText);
  }
  if (card.dataset.streamActionsSig !== st.actionsSig) {
    const actionsEl = card.querySelector('.stream-actions');
    if (actionsEl) actionsEl.innerHTML = st.actionsHtml;
    card.dataset.streamActionsSig = st.actionsSig;
  }
  card.dataset.streamSig = st.sig;
}

function patchStreamsFromJobs() {
  if (!state.detailOpen || state.streamsLoading || state.streams.length === 0) return;
  const listEl = document.getElementById('streamsList');
  if (!listEl) return;
  for (const card of Array.from(listEl.children)) {
    if (!card.classList.contains('stream-card')) continue;
    const idx = Number(card.dataset.streamIndex);
    if (!Number.isInteger(idx)) continue;
    const stream = state.streams[idx];
    if (!stream) continue;
    patchStreamCard(card, stream, idx);
  }
}

function updateStreamsSectionDOM() {
  const container = document.getElementById('detailStreamsSection');
  if (!container) return;
  container.innerHTML = renderStreamsSectionHtml();
  updateStreamsControlsState();
  renderStreamsListArea();
}

async function loadStreams(type, id) {
  const reqId = ++state.streamsRequestId;
  state.streamsLoading = true;
  state.streamsError = null;
  state.streams = [];
  state.streamsSource = null;
  state.streamsWarning = null;
  state.streamSourceFilter = 'all';
  state.streamLimit = STREAM_PAGE_SIZE;
  updateStreamsSectionDOM();

  try {
    const data = await apiFetch(`/api/streams/${encodeURIComponent(type)}/${encodeURIComponent(id)}`);
    if (reqId !== state.streamsRequestId) return;
    state.streams = Array.isArray(data.streams) ? data.streams : [];
    state.streamsSource = data.source || 'torrentio';
    state.streamsWarning = data.warning || null;
  } catch (err) {
    if (reqId !== state.streamsRequestId) return;
    state.streamsError = err.unauthorized
      ? 'Your session has expired — sign in again to load streams.'
      : err.message || 'Could not fetch streams.';
  } finally {
    if (reqId === state.streamsRequestId) {
      state.streamsLoading = false;
      updateStreamsSectionDOM();
    }
  }
}

async function startLeechFromStream(index, btnEl) {
  const stream = state.streams[index];
  if (!stream) return;
  const meta = state.activeMeta;
  const ep = state.activeEpisode;

  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = `<span class="spinner"></span><span>Starting…</span>`;
  }

  try {
    const payload = stream.kind === 'hls'
      ? {
        kind: 'hls',
        url: stream.sourceUrl || stream.proxyUrl || stream.url,
        headers: stream.headers || undefined,
        title: meta?.name || stream.filename || stream.title || 'Untitled',
        filename: stream.filename || undefined,
        type: meta?.type || state.catalogType,
        imdbId: meta?.id || undefined,
        season: meta?.type === 'series' && ep ? ep.season : undefined,
        episode: meta?.type === 'series' && ep ? ep.episode : undefined,
        poster: meta?.poster || undefined,
      }
      : stream.kind === 'direct'
      ? {
        url: stream.url,
        title: meta?.name || stream.filename || stream.title || 'Untitled',
        filename: stream.filename || undefined,
        type: meta?.type || state.catalogType,
        imdbId: meta?.id || undefined,
        season: meta?.type === 'series' && ep ? ep.season : undefined,
        episode: meta?.type === 'series' && ep ? ep.episode : undefined,
        poster: meta?.poster || undefined,
      }
      : {
        magnet: stream.magnet || undefined,
        infoHash: stream.infoHash || undefined,
        fileIdx: stream.fileIdx !== undefined && stream.fileIdx !== null ? stream.fileIdx : undefined,
        title: meta?.name || stream.filename || stream.title || 'Untitled',
        filename: stream.filename || undefined,
        type: meta?.type || state.catalogType,
        imdbId: meta?.id || undefined,
        season: meta?.type === 'series' && ep ? ep.season : undefined,
        episode: meta?.type === 'series' && ep ? ep.episode : undefined,
        poster: meta?.poster || undefined,
      };
    const data = await apiFetch('/api/leech', { method: 'POST', body: payload });
    if (data.job) upsertJob(data.job);
    if (data.job && data.job.status === 'error') {
      showToast(`Could not start leech: ${data.job.error || 'torrent failed to start'}`, 'error');
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Leech & Get Link';
      }
    } else {
      showToast(`Started leeching “${payload.title}${ep ? ` ${formatEpCode(ep.season, ep.episode)}` : ''}”`, 'success');
    }
    patchStreamsFromJobs();
    renderBadges();
    renderMiniBar();
  } catch (err) {
    if (!err?.unauthorized) showToast(`Could not start leech: ${err.message}`, 'error');
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = 'Leech & Get Link';
    }
  }
}

// ---------------------------------------------------------------------------
// Downloads / Jobs & Cache Manager
// ---------------------------------------------------------------------------

function upsertJob(job) {
  if (!job || !job.id) return;
  const idx = state.jobs.findIndex((j) => j.id === job.id);
  if (idx >= 0) state.jobs[idx] = job;
  else state.jobs.unshift(job);
}

function getCacheItems(cache) {
  if (!cache || typeof cache !== 'object') return [];
  if (Array.isArray(cache.items)) return cache.items;
  if (Array.isArray(cache.entries)) return cache.entries;
  return [];
}

function applyCacheStats(incoming, { removedId = null } = {}) {
  if (!incoming || typeof incoming !== 'object') return;
  const prev = state.cache && typeof state.cache === 'object' ? state.cache : {};
  const prevItems = getCacheItems(prev);
  let items;
  if (Array.isArray(incoming.items)) items = incoming.items;
  else if (Array.isArray(incoming.entries)) items = incoming.entries;
  else if (removedId != null) {
    items = prevItems.filter((item) => String(item?.id || item?.key || '') !== String(removedId));
  } else {
    items = prevItems;
  }
  const next = { ...incoming, items };
  if (!Array.isArray(next.entries)) next.entries = items;
  state.cache = next;
}

function applyServerState(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (state.authState === 'unauthorized') return;
  if (Array.isArray(payload.jobs)) {
    state.jobs = payload.jobs;
  }
  if (payload.cache && typeof payload.cache === 'object') {
    applyCacheStats(payload.cache);
  }
  if (payload.pool && typeof payload.pool === 'object') {
    state.pool = payload.pool;
    if (poolController) poolController.setSummary(payload.pool);
  }
  renderBadges();
  renderCache();
  renderMiniBar();
  if (state.view === 'downloads') {
    renderDownloads();
  }
  if (state.detailOpen && !state.streamsLoading && state.streams.length > 0) {
    patchStreamsFromJobs();
  }
}

function getActiveJobs() {
  return state.jobs.filter((j) => j.status === 'resolving' || j.status === 'downloading');
}

function renderBadges() {
  const count = state.jobs.filter((j) => j.status !== 'error').length;
  const text = count > 99 ? '99+' : String(count);
  for (const badge of [el.navJobsBadge, el.mobileJobsBadge]) {
    setHidden(badge, count === 0);
    setText(badge, text);
  }
}

function cacheItemView(item) {
  const id = item?.id || item?.key || '';
  const name = item?.title || item?.filename || item?.name || id || 'Cached item';
  const size = item?.sizeBytes || item?.totalBytes || item?.bytes || 0;
  const when = item?.lastAccessedAt ? new Date(item.lastAccessedAt).toLocaleString() : '';
  const offload = normalizeOffload(item?.offload);
  const badge = deriveCacheOffloadBadge(item?.offload);
  const offloaded = offload?.state === 'offloaded';
  const sizeLabel = offloaded ? 'Stored on GitHub' : formatBytes(size);
  return {
    id: String(id),
    name: String(name),
    sub: `${sizeLabel}${when ? ` · Last used ${when}` : ''}`,
    badge,
  };
}

function renderCacheItemRow(item) {
  const view = cacheItemView(item);
  const badgeHtml = view.badge
    ? `<span class="offload-badge cache-item-badge ${esc(view.badge.variant)}" data-cache-offload-badge>${esc(view.badge.text)}</span>`
    : `<span class="offload-badge cache-item-badge" data-cache-offload-badge hidden></span>`;
  return `
    <div class="cache-item-row" data-cache-id="${esc(view.id)}">
      <div class="cache-item-info">
        <div class="cache-item-name-row">
          <span class="cache-item-name">${esc(view.name)}</span>
          ${badgeHtml}
        </div>
        <div class="cache-item-sub">${esc(view.sub)}</div>
      </div>
      ${
        view.id
          ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-delete-cache-id="${esc(view.id)}">Remove</button>`
          : ''
      }
    </div>
  `;
}

function patchCacheItemRow(row, item) {
  const view = cacheItemView(item);
  setText(row.querySelector('.cache-item-name'), view.name);
  setText(row.querySelector('.cache-item-sub'), view.sub);
  const badgeEl = row.querySelector('[data-cache-offload-badge]');
  if (badgeEl) {
    if (view.badge) {
      setText(badgeEl, view.badge.text);
      setClass(badgeEl, `offload-badge cache-item-badge ${view.badge.variant}`);
      setHidden(badgeEl, false);
    } else {
      setText(badgeEl, '');
      setClass(badgeEl, 'offload-badge cache-item-badge');
      setHidden(badgeEl, true);
    }
  }
}

function renderCacheItems() {
  const items = getCacheItems(state.cache);
  const list = el.cacheItemsList;
  const rows = Array.from(list.children);
  const sameOrder =
    rows.length === items.length &&
    items.every((item, i) => rows[i] && rows[i].dataset.cacheId === cacheItemView(item).id);
  if (!sameOrder) {
    list.innerHTML = items.map(renderCacheItemRow).join('');
    return;
  }
  items.forEach((item, i) => patchCacheItemRow(rows[i], item));
}

function renderCache() {
  if (state.authState === 'unauthorized') {
    setText(el.cachePillText, 'Locked');
    setStyleWidth(el.cachePillFill, '0%');
    el.cachePillFill.classList.remove('is-high');
    setText(el.cacheUsedLabel, '— used');
    setText(el.cacheCapLabel, 'Sign in required');
    setStyleWidth(el.cacheProgressFill, '0%');
    el.cacheProgressFill.classList.remove('is-danger');
    setAttr(el.cacheProgressTrack, 'aria-valuenow', '0');
    setText(el.cacheItemCount, '—');
    setText(el.cacheFreeDisk, '—');
    setText(el.cacheTotalDisk, '—');
    setText(el.cacheActiveCount, '—');
    setHidden(el.cacheItemsDetails, true);
    return;
  }

  const cache = state.cache;
  const used = Number(cache?.usedBytes) || 0;
  const cap = Number(cache?.capBytes) || 0;
  const pct = cap > 0 ? Math.min(100, Math.max(0, (used / cap) * 100)) : 0;

  // Topbar pill shows combined pool usage/quota when peer boxes are registered
  const pool = state.pool;
  const showPoolPill = pool && Number(pool.peerCount) > 0 && Number(pool.totalCapBytes) > 0;
  const pillUsed = showPoolPill ? (Number(pool.totalUsedBytes) || 0) : used;
  const pillCap = showPoolPill ? (Number(pool.totalCapBytes) || 0) : cap;
  const pillPct = pillCap > 0 ? Math.min(100, Math.max(0, (pillUsed / pillCap) * 100)) : 0;
  setText(el.cachePillText, pillCap > 0 ? `${formatGB(pillUsed)} / ${formatGB(pillCap)} GB` : `${formatBytes(pillUsed)}`);
  setStyleWidth(el.cachePillFill, `${pillPct.toFixed(1)}%`);
  el.cachePillFill.classList.toggle('is-high', pillPct >= 85);

  // Cache Card shows unified pool totals when peer boxes are active
  const displayUsed = showPoolPill ? pillUsed : used;
  const displayCap = showPoolPill ? pillCap : cap;
  const displayPct = showPoolPill ? pillPct : pct;
  const displayFreeDisk = showPoolPill && Number(pool.totalFreeDiskBytes) > 0
    ? Number(pool.totalFreeDiskBytes)
    : Number(cache?.freeDiskBytes) || 0;
  const displayTotalDisk = showPoolPill && Number(pool.totalDiskBytes) > 0
    ? Number(pool.totalDiskBytes)
    : Number(cache?.totalDiskBytes) || 0;

  setText(el.cacheUsedLabel, `${formatBytes(displayUsed)} used`);
  setText(
    el.cacheCapLabel,
    displayCap > 0
      ? `of ${formatBytes(displayCap)} ${showPoolPill ? 'pool cap' : 'cap'} (${displayPct.toFixed(0)}%)`
      : 'No cap configured'
  );
  setStyleWidth(el.cacheProgressFill, `${displayPct.toFixed(1)}%`);
  el.cacheProgressFill.classList.toggle('is-danger', displayPct >= 88);
  setAttr(el.cacheProgressTrack, 'aria-valuenow', String(Math.round(displayPct)));

  if (el.openPoolBtnMeta) {
    if (showPoolPill) {
      const online = Number(pool.onlineCount) || 0;
      const enabled = Number(pool.enabledCount) || 0;
      setText(el.openPoolBtnMeta, `${formatBytes(displayCap)} total · ${online}/${enabled} boxes online · Primary: ${formatBytes(used)} / ${formatBytes(cap)}`);
    } else {
      setText(el.openPoolBtnMeta, 'Adjust box quotas & pool nodes');
    }
  }

  const activeCount = getActiveJobs().length;
  setText(el.cacheItemCount, String(cache?.itemCount ?? 0));
  setText(el.cacheFreeDisk, displayFreeDisk ? formatBytes(displayFreeDisk) : '—');
  setText(el.cacheTotalDisk, displayTotalDisk ? formatBytes(displayTotalDisk) : '—');
  setText(el.cacheActiveCount, String(activeCount));

  const items = getCacheItems(cache);
  if (items.length > 0) {
    setHidden(el.cacheItemsDetails, false);
    setText(el.cacheItemsSummaryCount, `${items.length} file${items.length === 1 ? '' : 's'}`);
    if (state.view === 'downloads' && el.cacheItemsDetails.open) {
      renderCacheItems();
    }
  } else {
    setHidden(el.cacheItemsDetails, true);
    setText(el.cacheItemsSummaryCount, '');
  }
}

function getFilteredJobs() {
  switch (state.jobFilter) {
    case 'active':
      return state.jobs.filter((j) => j.status === 'resolving' || j.status === 'downloading');
    case 'ready':
      return state.jobs.filter((j) => j.status === 'ready');
    case 'error':
      return state.jobs.filter((j) => j.status === 'error');
    default:
      return state.jobs;
  }
}

function renderDownloadsUnauthorized() {
  if (el.jobsList.childElementCount) el.jobsList.innerHTML = '';
  setText(el.jobsCountLabel, '');
  setHidden(el.jobsEmptyState, false);
  if (el.jobsEmptyState.dataset.emptyKey === 'unauthorized') return;
  el.jobsEmptyState.dataset.emptyKey = 'unauthorized';
  el.jobsEmptyState.className = 'state-box';
  el.jobsEmptyState.innerHTML = `
    <div class="state-box-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <rect x="4" y="11" width="16" height="10" rx="2"></rect>
        <path d="M8 11V8a4 4 0 0 1 8 0v3"></path>
      </svg>
    </div>
    <h3>Sign in required</h3>
    <p>Your session has expired. Redirecting you to sign in…</p>
  `;
}

function renderDownloadsEmpty() {
  if (el.jobsList.childElementCount) el.jobsList.innerHTML = '';
  setHidden(el.jobsEmptyState, false);
  const emptyKey = `empty:${state.jobFilter}`;
  if (el.jobsEmptyState.dataset.emptyKey === emptyKey) return;
  el.jobsEmptyState.dataset.emptyKey = emptyKey;
  el.jobsEmptyState.className = 'state-box';
  const isAll = state.jobFilter === 'all';
  el.jobsEmptyState.innerHTML = `
    <div class="state-box-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
        <polyline points="7 10 12 15 17 10"></polyline>
        <line x1="12" y1="15" x2="12" y2="3"></line>
      </svg>
    </div>
    <h3>${isAll ? 'Your queue is empty' : `No ${esc(state.jobFilter)} jobs`}</h3>
    <p>${isAll ? 'Browse Movies or Series to pick a stream, or paste any magnet link to start leeching.' : 'Try switching the filter tab back to All.'}</p>
    <button type="button" class="btn btn-primary" id="emptyDownloadsActionBtn">${isAll ? 'Browse Movies' : 'Show All Jobs'}</button>
  `;
  document.getElementById('emptyDownloadsActionBtn')?.addEventListener('click', () => {
    if (isAll) switchNav('movie');
    else {
      state.jobFilter = 'all';
      updateJobFilterPills();
      renderDownloads();
    }
  });
}

function renderDownloads() {
  if (state.authState === 'unauthorized') {
    renderDownloadsUnauthorized();
    return;
  }
  const filtered = getFilteredJobs();
  setText(el.jobsCountLabel, `${filtered.length} item${filtered.length === 1 ? '' : 's'}`);

  if (filtered.length === 0) {
    renderDownloadsEmpty();
    return;
  }

  setHidden(el.jobsEmptyState, true);
  el.jobsEmptyState.dataset.emptyKey = '';
  const ids = filtered.map((job) => job.id);
  const cards = Array.from(el.jobsList.children);
  const sameOrder = cards.length === ids.length && cards.every((card, i) => card.dataset.jobId === ids[i]);
  if (!sameOrder) {
    el.jobsList.innerHTML = filtered.map((job) => renderJobCardSkeleton(job)).join('');
    const rendered = Array.from(el.jobsList.children);
    filtered.forEach((job, i) => patchJobCard(rendered[i], job));
    return;
  }
  filtered.forEach((job, i) => patchJobCard(cards[i], job));
}

function renderJobCardSkeleton(job) {
  const poster = safeUrl(job.poster, POSTER_FALLBACK);
  return `
    <article class="job-card" data-job-id="${esc(job.id)}">
      <div class="job-poster">
        <img src="${esc(poster)}" alt="${esc(job.title || 'Poster')}" loading="lazy" data-fallback="poster" />
      </div>
      <div class="job-main">
        <div class="job-top">
          <div class="job-titles">
            <div class="job-title-line">
              <h3 class="job-title"></h3>
              <span class="job-ep-pill" hidden></span>
              <span class="offload-badge" data-job-offload-badge hidden></span>
              <span class="pool-badge" data-job-pool-badge hidden></span>
            </div>
            <p class="job-filename" hidden></p>
          </div>
          <span class="status-pill"></span>
        </div>
        <div class="job-progress-wrap">
          <div class="progress-track">
            <div class="progress-fill"></div>
          </div>
          <div class="job-progress-meta">
            <div class="job-stats-inline">
              <span data-job-stat="resolving" hidden>Fetching torrent metadata &amp; peers…</span>
              <span data-job-stat="pct" hidden></span>
              <span data-job-stat="speed" hidden></span>
              <span data-job-stat="peers" hidden></span>
              <span data-job-stat="eta" hidden></span>
              <span data-job-stat="ready" hidden style="color:#86efac">100% · Ready to stream</span>
              <span data-job-stat="error" hidden style="color:#fda4af">Stopped</span>
            </div>
            <span data-job-bytes></span>
          </div>
        </div>
        <p class="job-error-text" hidden></p>
        <div class="direct-link-box" hidden>
          <span class="direct-link-label">Direct</span>
          <input type="text" class="direct-link-input" readonly aria-label="Direct HTTP link" data-select-on-click="1" />
          <button type="button" class="btn btn-secondary btn-sm" data-job-copy="${esc(job.id)}">Copy Link</button>
        </div>
        <div class="job-offload-detail" data-job-offload-detail hidden>
          <div class="job-offload-progress" data-job-offload-progress hidden>
            <div class="progress-track progress-track-sm" role="progressbar" aria-label="GitHub transfer progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
              <div class="progress-fill progress-violet progress-animated"></div>
            </div>
          </div>
          <p class="job-offload-error" data-job-offload-error hidden></p>
        </div>
        <span class="sr-only" data-job-offload-live aria-live="polite"></span>
        <div class="job-actions">
          <button type="button" class="btn btn-ready btn-sm" data-job-play="${esc(job.id)}" hidden>
            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
            <span>Play</span>
          </button>
          <a class="btn btn-secondary btn-sm" data-job-download="${esc(job.id)}" hidden download>
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>Download</span>
          </a>
          <button type="button" class="btn btn-secondary btn-sm job-offload-btn" data-job-offload-move="${esc(job.id)}" hidden>
            <span class="spinner job-offload-spinner" hidden aria-hidden="true"></span>
            <svg class="job-offload-btn-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 13v8"/><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="m8 17 4-4 4 4"/></svg>
            <span class="job-offload-btn-label">Move to GitHub</span>
          </button>
          <a class="btn btn-secondary btn-sm job-offload-release" data-job-offload-release hidden target="_blank" rel="noopener noreferrer" aria-label="Open GitHub release">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
            <span>Release</span>
          </a>
          <button type="button" class="btn btn-secondary btn-sm job-offload-btn" data-job-offload-restore="${esc(job.id)}" hidden>
            <span class="spinner job-offload-spinner" hidden aria-hidden="true"></span>
            <svg class="job-offload-btn-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
            <span class="job-offload-btn-label">Restore</span>
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-job-pool-move="${esc(job.id)}" hidden>Move to Pool</button>
          <button type="button" class="btn btn-primary btn-sm" data-job-resume="${esc(job.id)}" hidden>Resume</button>
          <span class="job-actions-spacer"></span>
          <button type="button" class="btn btn-danger-ghost btn-sm" data-job-delete="${esc(job.id)}">Delete</button>
        </div>
      </div>
    </article>
  `;
}

function patchJobCard(card, job) {
  if (!card || !job) return;
  const statusRaw = String(job.status || 'resolving');
  const status = statusRaw.replace(/[^a-z0-9_-]/gi, '') || 'resolving';
  const statusLabels = {
    resolving: 'Resolving',
    downloading: 'Downloading',
    ready: 'Ready',
    error: 'Error',
  };
  const statusLabel = statusLabels[status] || statusRaw;
  const progressRaw = Number(job.progress) || 0;
  const pct = Math.max(0, Math.min(100, status === 'ready' ? 100 : progressRaw * 100));
  const progressClass =
    status === 'ready'
      ? 'progress-green'
      : status === 'error'
        ? 'progress-rose'
        : status === 'resolving'
          ? 'progress-violet progress-indeterminate'
          : 'progress-sky progress-animated';
  const offloadView = deriveJobOffloadView(job, state.github);
  const directUrl = jobDirectLink(job);
  const downloadUrl = jobDownloadLink(job);
  const showDirect = Boolean(directUrl) && (status === 'ready' || status === 'downloading') && !offloadView.blocking;
  const showPlayback = (Boolean(directUrl) || offloadView.blocking) && (status === 'ready' || status === 'downloading');
  const epCode = job.type === 'series' ? formatEpCode(job.season, job.episode) : '';
  const title = job.title || job.filename || 'Untitled';

  const cardClass = `job-card is-${status}${offloadView.state === 'offloaded' ? ' is-offloaded' : ''}`;
  if (card.className !== cardClass) card.className = cardClass;

  const img = card.querySelector('.job-poster img');
  if (img) {
    const poster = safeUrl(job.poster, POSTER_FALLBACK);
    if (img.getAttribute('src') !== poster) {
      img.dataset.fallbackApplied = '';
      img.src = poster;
    }
    setAttr(img, 'alt', job.title || 'Poster');
  }
  setText(card.querySelector('.job-title'), title);
  const epEl = card.querySelector('.job-ep-pill');
  setText(epEl, epCode);
  setHidden(epEl, !epCode);
  const fileEl = card.querySelector('.job-filename');
  setText(fileEl, job.filename || '');
  setHidden(fileEl, !job.filename);

  const offloadBadge = card.querySelector('[data-job-offload-badge]');
  setText(offloadBadge, offloadView.badgeText);
  setHidden(offloadBadge, !offloadView.badgeText);
  setClass(offloadBadge, `offload-badge${offloadView.badgeText ? ' is-offloaded' : ''}`);

  const pill = card.querySelector('.status-pill');
  setClass(pill, `status-pill is-${status}`);
  setText(pill, statusLabel);

  const fill = card.querySelector('.progress-fill');
  setClass(fill, `progress-fill ${progressClass}`);
  setStyleWidth(fill, `${pct.toFixed(1)}%`);

  const stat = (name) => card.querySelector(`[data-job-stat="${name}"]`);
  const downloading = status === 'downloading';
  setHidden(stat('resolving'), status !== 'resolving');
  setHidden(stat('pct'), !downloading);
  setText(stat('pct'), downloading ? `${pct.toFixed(1)}%` : '');
  setHidden(stat('speed'), !downloading);
  setText(stat('speed'), downloading ? formatSpeed(job.downloadSpeed) : '');
  setHidden(stat('peers'), !downloading);
  setText(stat('peers'), downloading ? `${job.peers ?? 0} peers` : '');
  setHidden(stat('eta'), !downloading);
  setText(stat('eta'), downloading ? `ETA ${formatEta(job.etaSeconds)}` : '');
  setHidden(stat('ready'), status !== 'ready');
  setHidden(stat('error'), status !== 'error');

  setText(
    card.querySelector('[data-job-bytes]'),
    `${formatBytes(job.downloadedBytes)}${job.totalBytes ? ` / ${formatBytes(job.totalBytes)}` : ''}`
  );

  const errorEl = card.querySelector('.job-error-text');
  const showError = status === 'error' && Boolean(job.error);
  setHidden(errorEl, !showError);
  setText(errorEl, showError ? job.error : '');

  const box = card.querySelector('.direct-link-box');
  setHidden(box, !showDirect);
  const input = card.querySelector('.direct-link-input');
  if (input && input.value !== directUrl) input.value = directUrl;

  const copyBtn = card.querySelector('[data-job-copy]');
  if (copyBtn && copyBtn.dataset.jobCopy !== job.id) copyBtn.dataset.jobCopy = job.id;

  const offloadDetail = card.querySelector('[data-job-offload-detail]');
  setHidden(offloadDetail, !offloadView.showDetail);
  const offloadProgress = card.querySelector('[data-job-offload-progress]');
  setHidden(offloadProgress, !offloadView.progressVisible);
  if (offloadProgress && offloadView.progressVisible) {
    const offloadFill = offloadProgress.querySelector('.progress-fill');
    setStyleWidth(offloadFill, `${offloadView.progressPct}%`);
    setAttr(offloadProgress.querySelector('.progress-track'), 'aria-valuenow', String(offloadView.progressPct));
  }
  const offloadError = card.querySelector('[data-job-offload-error]');
  setHidden(offloadError, !offloadView.errorText);
  setText(offloadError, offloadView.errorText);
  const offloadLive = card.querySelector('[data-job-offload-live]');
  setText(offloadLive, offloadView.liveText);

  const playBtn = card.querySelector('[data-job-play]');
  if (playBtn) {
    if (playBtn.dataset.jobPlay !== job.id) playBtn.dataset.jobPlay = job.id;
    setHidden(playBtn, !showPlayback);
    setAttr(playBtn, 'aria-disabled', offloadView.blocking ? 'true' : 'false');
    playBtn.classList.toggle('is-offload-blocked', offloadView.blocking);
    setAttr(playBtn, 'title', offloadView.blocking ? 'File is on GitHub - restore it first' : '');
  }
  const downloadLink = card.querySelector('[data-job-download]');
  if (downloadLink) {
    if (downloadLink.dataset.jobDownload !== job.id) downloadLink.dataset.jobDownload = job.id;
    setHidden(downloadLink, !showPlayback);
    setAttr(downloadLink, 'aria-disabled', offloadView.blocking ? 'true' : 'false');
    downloadLink.classList.toggle('is-offload-blocked', offloadView.blocking);
    setAttr(downloadLink, 'title', offloadView.blocking ? 'File is on GitHub - restore it first' : '');
    if (downloadUrl) setAttr(downloadLink, 'href', downloadUrl);
    else if (downloadLink.hasAttribute('href')) downloadLink.removeAttribute('href');
  }

  const moveBtn = card.querySelector('[data-job-offload-move]');
  if (moveBtn) {
    if (moveBtn.dataset.jobOffloadMove !== job.id) moveBtn.dataset.jobOffloadMove = job.id;
    setHidden(moveBtn, !offloadView.moveVisible);
    moveBtn.disabled = offloadView.moveDisabled;
    setAttr(moveBtn, 'aria-disabled', offloadView.moveAriaDisabled ? 'true' : 'false');
    moveBtn.classList.toggle('is-disabled', offloadView.moveAriaDisabled && !offloadView.moveDisabled);
    moveBtn.classList.toggle('is-busy', offloadView.moveBusy);
    setText(moveBtn.querySelector('.job-offload-btn-label'), offloadView.moveLabel);
    setHidden(moveBtn.querySelector('.job-offload-spinner'), !offloadView.moveBusy);
    setHidden(moveBtn.querySelector('.job-offload-btn-icon'), offloadView.moveBusy);
    setAttr(moveBtn, 'title', !offloadView.configured ? offloadView.configHint : '');
  }
  const restoreBtn = card.querySelector('[data-job-offload-restore]');
  if (restoreBtn) {
    if (restoreBtn.dataset.jobOffloadRestore !== job.id) restoreBtn.dataset.jobOffloadRestore = job.id;
    setHidden(restoreBtn, !offloadView.restoreVisible);
    restoreBtn.disabled = offloadView.restoreDisabled;
    setAttr(restoreBtn, 'aria-disabled', offloadView.restoreAriaDisabled ? 'true' : 'false');
    restoreBtn.classList.toggle('is-disabled', offloadView.restoreAriaDisabled && !offloadView.restoreDisabled);
    restoreBtn.classList.toggle('is-busy', offloadView.restoreBusy);
    setText(restoreBtn.querySelector('.job-offload-btn-label'), offloadView.restoreLabel);
    setHidden(restoreBtn.querySelector('.job-offload-spinner'), !offloadView.restoreBusy);
    setHidden(restoreBtn.querySelector('.job-offload-btn-icon'), offloadView.restoreBusy);
    setAttr(restoreBtn, 'title', !offloadView.configured ? offloadView.configHint : '');
  }
  const poolBadge = card.querySelector('[data-job-pool-badge]');
  const onPoolNode = Boolean(job.storageNode?.nodeId);
  const splitParts = Array.isArray(job.storageParts) && job.storageParts.length > 0 ? job.storageParts : null;
  const inPool = onPoolNode || Boolean(splitParts);
  const poolTransfer = job.poolTransfer || null;
  if (poolBadge) {
    setHidden(poolBadge, !inPool && !poolTransfer);
    if (poolTransfer) {
      setText(poolBadge, `Moving → ${poolTransfer.label} (${Math.round((poolTransfer.progress || 0) * 100)}%)`);
    } else if (splitParts) {
      setText(poolBadge, `Split · ${splitParts.length} boxes`);
    } else if (onPoolNode) {
      setText(poolBadge, `On ${job.storageNode.label || job.storageNode.nodeId} · Direct`);
    }
  }
  const hasPeers = Number(state.pool?.peerCount) > 0;
  const offloadState = normalizeOffload(job.offload)?.state || '';
  const poolMoveBtn = card.querySelector('[data-job-pool-move]');
  if (poolMoveBtn) {
    if (poolMoveBtn.dataset.jobPoolMove !== job.id) poolMoveBtn.dataset.jobPoolMove = job.id;
    const showPoolMove = status === 'ready' && hasPeers && !inPool && !offloadState;
    setHidden(poolMoveBtn, !showPoolMove);
  }

  const releaseLink = card.querySelector('[data-job-offload-release]');
  if (releaseLink) {
    const href = offloadView.releaseVisible && offloadView.releaseUrl ? safeUrl(offloadView.releaseUrl) : '';
    setHidden(releaseLink, !href);
    if (href) setAttr(releaseLink, 'href', href);
    else if (releaseLink.hasAttribute('href')) releaseLink.removeAttribute('href');
  }

  const resumeBtn = card.querySelector('[data-job-resume]');
  if (resumeBtn) {
    if (resumeBtn.dataset.jobResume !== job.id) resumeBtn.dataset.jobResume = job.id;
    const canResume = status === 'error' && Boolean(job.magnet || job.infoHash || job.sourceUrl);
    setHidden(resumeBtn, !canResume);
  }

  const deleteBtn = card.querySelector('[data-job-delete]');
  if (deleteBtn && deleteBtn.dataset.jobDelete !== job.id) deleteBtn.dataset.jobDelete = job.id;
}

function updateJobFilterPills() {
  el.jobFilterPills.querySelectorAll('[data-job-filter]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.jobFilter === state.jobFilter);
  });
}

function renderMiniBar() {
  const active = getActiveJobs();
  if (state.view !== 'discover' || active.length === 0) {
    setHidden(el.miniBar, true);
    return;
  }
  const job = active[0];
  const epCode = job.type === 'series' ? ` ${formatEpCode(job.season, job.episode)}` : '';
  const pct = Math.round((Number(job.progress) || 0) * 100);
  setHidden(el.miniBar, false);
  setText(el.miniBarTitle, `${job.title || job.filename || 'Active leech'}${epCode}`);
  setText(
    el.miniBarMeta,
    job.status === 'resolving' ? 'Resolving…' : `${pct}% · ${formatSpeed(job.downloadSpeed)}`
  );
  setStyleWidth(el.miniBarFill, job.status === 'resolving' ? '40%' : `${pct}%`);
  el.miniBarFill.classList.toggle('progress-indeterminate', job.status === 'resolving');
  el.miniBarFill.classList.toggle('progress-animated', job.status === 'downloading');
}

function openVideoPlayer(jobId) {
  const job = state.jobs.find((j) => j.id === jobId);
  if (!job) return;
  if (isOffloadBlocking(job.offload)) {
    showOffloadBlockedToast(jobId);
    return;
  }
  if (!job.directUrl) return;
  const direct = jobDirectLink(job);
  const download = jobDownloadLink(job);
  const epCode = job.type === 'series' ? ` ${formatEpCode(job.season, job.episode)}` : '';

  state.playerJobId = jobId;
  state.playerHlsUrl = null;
  el.playerModalTitle.textContent = `${job.title || 'Now Playing'}${epCode}`;
  el.playerModalFilename.textContent = job.filename || direct;
  el.playerDownloadBtn.href = download;
  el.playerErrorDownloadBtn.href = download;

  openModal(el.playerModal, { focus: el.playerModal.querySelector('[data-close-modal="playerModal"]') });
  player.playDirect(direct);
}

function playHlsStream(stream) {
  const raw = stream?.proxyUrl || stream?.url || '';
  if (!raw) return;
  const abs = /^https?:\/\//i.test(raw) ? raw : `${window.location.origin}${raw.startsWith('/') ? '' : '/'}${raw}`;
  state.playerJobId = null;
  state.playerHlsUrl = abs;
  el.playerModalTitle.textContent = state.activeMeta?.name || stream.title || 'HLS Stream';
  el.playerModalFilename.textContent = stream.title || stream.filename || abs;
  el.playerDownloadBtn.href = abs;
  el.playerErrorDownloadBtn.href = abs;

  openModal(el.playerModal, { focus: el.playerModal.querySelector('[data-close-modal="playerModal"]') });
  player.playHls(abs);
}

async function fetchJobsSnapshot() {
  try {
    const data = await apiFetch('/api/jobs');
    applyServerState(data);
    return true;
  } catch {
    // quiet during background polling; 401 handled by apiFetch
    return false;
  }
}

async function deleteJob(jobId) {
  const job = state.jobs.find((j) => j.id === jobId);
  const label = job ? `${job.title || job.filename || 'this job'}` : 'this job';
  const activeStreams = Number(job?.activeStreams) || 0;
  const activeNote =
    activeStreams > 0 ? ` ${activeStreams} active stream${activeStreams === 1 ? '' : 's'} will be interrupted.` : '';
  const onGithub = normalizeOffload(job?.offload)?.state === 'offloaded';
  const ok = await confirmDialog(
    onGithub ? 'Delete job & GitHub copy?' : 'Delete job & cached file?',
    onGithub
      ? `Remove “${label}” from your queue? This also deletes its GitHub release.${activeNote}`
      : `Remove “${label}” from your queue and delete its local cached data?${activeNote}`,
    'Delete'
  );
  if (!ok) return;

  try {
    const data = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    state.jobs = state.jobs.filter((j) => j.id !== jobId);
    applyCacheStats(data.cache, { removedId: jobId });
    if (state.playerJobId === jobId) closeModal(el.playerModal);
    renderBadges();
    renderCache();
    if (state.view === 'downloads') renderDownloads();
    renderMiniBar();
    patchStreamsFromJobs();
    showToast('Job and cached file removed.', 'success');
  } catch (err) {
    if (!err?.unauthorized) showToast(`Failed to delete job: ${err.message}`, 'error');
  }
}

async function deleteCacheItem(cacheId) {
  const item = getCacheItems(state.cache).find(
    (entry) => String(entry?.id || entry?.key || '') === String(cacheId)
  );
  const onGithub = normalizeOffload(item?.offload)?.state === 'offloaded';
  const ok = await confirmDialog(
    'Remove cached entry?',
    onGithub
      ? 'This entry is stored on GitHub. Removing it deletes the cached record and its GitHub release.'
      : 'Delete this cached file from disk immediately?',
    'Remove'
  );
  if (!ok) return;
  try {
    const data = await apiFetch(`/api/cache/${encodeURIComponent(cacheId)}`, { method: 'DELETE' });
    applyCacheStats(data.cache, { removedId: cacheId });
    if (state.jobs.some((j) => j.id === cacheId)) {
      state.jobs = state.jobs.filter((j) => j.id !== cacheId);
      if (state.playerJobId === cacheId) closeModal(el.playerModal);
      renderBadges();
      renderMiniBar();
      if (state.view === 'downloads') renderDownloads();
      patchStreamsFromJobs();
    }
    renderCache();
    showToast('Cached entry removed.', 'success');
  } catch (err) {
    if (!err?.unauthorized) showToast(`Could not remove cache item: ${err.message}`, 'error');
  }
}

async function purgeUnusedCache() {
  const ok = await confirmDialog(
    'Purge unused cache?',
    'This removes all idle cached files to reclaim disk space. Active downloads will continue safely.',
    'Purge Cache'
  );
  if (!ok) return;

  el.purgeCacheBtn.disabled = true;
  try {
    const data = await apiFetch('/api/cache/purge', { method: 'POST' });
    applyCacheStats(data.cache);
    await fetchJobsSnapshot();
    renderCache();
    const removed = Number(data.removed) || 0;
    showToast(removed > 0 ? `Purged ${removed} unused file${removed === 1 ? '' : 's'}.` : 'No unused files to purge.', 'success');
  } catch (err) {
    if (!err?.unauthorized) showToast(`Cache purge failed: ${err.message}`, 'error');
  } finally {
    el.purgeCacheBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// GitHub Offload
// ---------------------------------------------------------------------------

function findJobById(jobId) {
  return state.jobs.find((job) => job.id === jobId) || null;
}

function renderGithubOffloadUi() {
  const config = describeGithubConfig(state.github);
  if (el.githubOffloadNote) {
    setText(el.githubOffloadNote, config.hint);
    el.githubOffloadNote.classList.toggle('is-warning', !config.configured);
  }
  if (el.offloadAllBtn) {
    const busy = state.offloadAllBusy;
    el.offloadAllBtn.disabled = busy;
    el.offloadAllBtn.classList.toggle('is-disabled', !config.configured);
    el.offloadAllBtn.classList.toggle('is-busy', busy);
    setAttr(el.offloadAllBtn, 'aria-disabled', busy || !config.configured ? 'true' : 'false');
    setAttr(el.offloadAllBtn, 'aria-busy', busy ? 'true' : 'false');
    setAttr(el.offloadAllBtn, 'title', config.configured ? 'Move all completed local files to GitHub' : config.hint);
    if (el.offloadAllBtnLabel) setText(el.offloadAllBtnLabel, busy ? 'Moving…' : 'Move all to GitHub');
    setHidden(el.offloadAllSpinner, !busy);
  }
  if (state.view === 'downloads') renderDownloads();
}

async function fetchGithubStatus() {
  try {
    const data = await apiFetch('/api/github/status');
    state.github = {
      loaded: true,
      configured: Boolean(data?.configured),
      repo: typeof data?.repo === 'string' ? data.repo : null,
      chunkBytes: Number(data?.chunkBytes) || 0,
      maxChunkBytes: Number(data?.maxChunkBytes) || 0,
      reason: typeof data?.reason === 'string' ? data.reason : null,
    };
  } catch (err) {
    if (err?.unauthorized) return;
    state.github = {
      loaded: true,
      configured: false,
      repo: null,
      chunkBytes: 0,
      maxChunkBytes: 0,
      reason: err?.message || 'Could not check server configuration',
    };
  }
  renderGithubOffloadUi();
}

function applyOffloadUpdate(id, offload) {
  if (!id) return;
  const job = findJobById(id);
  if (job) job.offload = offload;
  const entry = getCacheItems(state.cache).find((item) => String(item?.id || item?.key || '') === String(id));
  if (entry) entry.offload = offload;
  if (state.playerJobId === id && isOffloadBlocking(offload)) closeModal(el.playerModal);
  renderCache();
  if (state.view === 'downloads') renderDownloads();
  if (state.detailOpen && !state.streamsLoading && state.streams.length > 0) patchStreamsFromJobs();
}

async function startOffload(jobId) {
  const job = findJobById(jobId);
  if (!job) return;
  const config = describeGithubConfig(state.github);
  if (!config.configured) {
    showToast(config.hint, 'info');
    return;
  }
  const offload = normalizeOffload(job.offload);
  if (isOffloadBlocking(offload)) return;
  if (offload?.state === 'error' && (offload.releaseTag || offload.releaseUrl)) {
    await startRestore(jobId);
    return;
  }
  try {
    const data = await apiFetch('/api/github/offload', { method: 'POST', body: { id: jobId } });
    if (data?.offload) applyOffloadUpdate(jobId, data.offload);
    showToast('Queued to move to GitHub.', 'success');
  } catch (err) {
    if (err?.unauthorized) return;
    showToast(`Could not move to GitHub: ${err.message}`, 'error');
    fetchJobsSnapshot();
  }
}

async function startRestore(jobId) {
  const job = findJobById(jobId);
  if (!job) return;
  const config = describeGithubConfig(state.github);
  if (!config.configured) {
    showToast(config.hint, 'info');
    return;
  }
  const offload = normalizeOffload(job.offload);
  if (!offload) return;
  if (offload.state !== 'offloaded' && offload.state !== 'error') return;
  try {
    const data = await apiFetch('/api/github/restore', { method: 'POST', body: { id: jobId } });
    if (data?.offload) applyOffloadUpdate(jobId, data.offload);
    showToast('Restoring file from GitHub…', 'info');
  } catch (err) {
    if (err?.unauthorized) return;
    showToast(`Could not restore from GitHub: ${err.message}`, 'error');
    fetchJobsSnapshot();
  }
}

async function offloadAllCache() {
  const config = describeGithubConfig(state.github);
  if (!config.configured) {
    showToast(config.hint, 'info');
    return;
  }
  if (state.offloadAllBusy) return;
  state.offloadAllBusy = true;
  renderGithubOffloadUi();
  try {
    const data = await apiFetch('/api/github/offload-all', { method: 'POST', body: {} });
    const queued = Array.isArray(data?.queued) ? data.queued.map(String) : [];
    if (queued.length === 0) {
      showToast('Nothing to move', 'info');
    } else {
      const now = Date.now();
      for (const id of queued) {
        const optimistic = {
          state: 'queued',
          progress: 0,
          uploadedBytes: 0,
          totalBytes: 0,
          chunkIndex: 0,
          chunkCount: 0,
          releaseTag: null,
          releaseUrl: null,
          error: null,
          updatedAt: now,
        };
        const job = findJobById(id);
        if (job) job.offload = { ...optimistic };
        const entry = getCacheItems(state.cache).find((item) => String(item?.id || item?.key || '') === id);
        if (entry) entry.offload = { ...optimistic };
      }
      renderCache();
      if (state.view === 'downloads') renderDownloads();
      showToast(`Queued ${queued.length} file${queued.length === 1 ? '' : 's'} to move to GitHub.`, 'success');
      fetchJobsSnapshot();
    }
  } catch (err) {
    if (!err?.unauthorized) showToast(`Could not queue GitHub move: ${err.message}`, 'error');
  } finally {
    state.offloadAllBusy = false;
    renderGithubOffloadUi();
  }
}

function showOffloadBlockedToast(jobId) {
  const job = findJobById(jobId);
  const offload = normalizeOffload(job?.offload);
  const options = offload?.state === 'offloaded'
    ? { actionLabel: 'Restore', onAction: () => startRestore(jobId) }
    : undefined;
  showToast('File is on GitHub - restore it first', 'info', options);
}

// ---------------------------------------------------------------------------
// SSE Live Connection + Auto-Reconnect + Fallback Polling
// ---------------------------------------------------------------------------

function setSseIndicator(mode) {
  state.sseState = mode;
  el.liveIndicator.dataset.state = mode;
  const label = el.liveIndicator.querySelector('.live-label');
  if (label) {
    const labels = { live: 'Live', polling: 'Polling', unauthorized: 'Locked', connecting: 'Connecting' };
    label.textContent = labels[mode] || 'Connecting';
  }
}

function startFallbackPolling() {
  if (pollTimer || state.authState === 'unauthorized') return;
  setSseIndicator('polling');
  pollTimer = setInterval(fetchJobsSnapshot, 3000);
}

function stopFallbackPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function disconnectEvents() {
  if (sseController) {
    const controller = sseController;
    sseController = null;
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
}

function stopLiveUpdates() {
  disconnectEvents();
  stopFallbackPolling();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (state.authState === 'unauthorized') return;
  clearTimeout(reconnectTimer);
  const delay = Math.min(15000, 1500 * Math.pow(1.6, reconnectAttempt++));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (state.authState !== 'unauthorized') connectEvents();
  }, delay);
}

function handleSseFrame(frame) {
  if (!frame) return;
  let eventName = 'message';
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (eventName !== 'state' && eventName !== 'message') return;
  if (dataLines.length === 0) return;
  try {
    const payload = JSON.parse(dataLines.join('\n'));
    applyServerState(payload);
    stopFallbackPolling();
    setSseIndicator('live');
  } catch {
    // ignore malformed event payload
  }
}

async function connectEvents() {
  disconnectEvents();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (state.authState === 'unauthorized') return;
  if (typeof fetch === 'undefined' || typeof TextDecoder === 'undefined') {
    startFallbackPolling();
    return;
  }

  setSseIndicator(pollTimer ? 'polling' : 'connecting');
  const controller = new AbortController();
  sseController = controller;

  let res;
  try {
    res = await fetch('/api/events', {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'text/event-stream' },
      cache: 'no-store',
      signal: controller.signal,
    });
  } catch {
    if (controller.signal.aborted || state.authState === 'unauthorized') return;
    startFallbackPolling();
    scheduleReconnect();
    return;
  }
  if (controller.signal.aborted || state.authState === 'unauthorized') return;

  if (res.status === 401) {
    if (sseController === controller) sseController = null;
    handleUnauthorized();
    return;
  }
  if (!res.ok || !res.body || typeof res.body.getReader !== 'function') {
    if (sseController === controller) sseController = null;
    startFallbackPolling();
    scheduleReconnect();
    return;
  }

  reconnectAttempt = 0;
  stopFallbackPolling();
  setSseIndicator('live');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        handleSseFrame(frame);
        boundary = buffer.indexOf('\n\n');
      }
      if (controller.signal.aborted || state.authState === 'unauthorized') {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        return;
      }
    }
  } catch {
    if (controller.signal.aborted || state.authState === 'unauthorized') return;
  }

  if (sseController === controller) sseController = null;
  if (state.authState === 'unauthorized') return;
  startFallbackPolling();
  scheduleReconnect();
}

// ---------------------------------------------------------------------------
// Stremio Addon Modal
// ---------------------------------------------------------------------------

function buildStremioManifestUrl() {
  const token = (el.stremioTokenInput.value || '').trim();
  const base = `${window.location.origin}/stremio`;
  return token ? `${base}/${encodeURIComponent(token)}/manifest.json` : `${base}/manifest.json`;
}

function updateStremioManifestUrl() {
  el.stremioManifestUrl.value = buildStremioManifestUrl();
}

function openStremioModal() {
  updateStremioManifestUrl();
  openModal(el.stremioModal, { focus: el.stremioCopyManifestBtn });
}

function handleStremioTokenInput() {
  updateStremioManifestUrl();
}

// ---------------------------------------------------------------------------
// Paste Magnet Modal
// ---------------------------------------------------------------------------

function openMagnetModal() {
  el.magnetFormError.hidden = true;
  el.magnetForm.reset();
  openModal(el.magnetModal, { focus: el.magnetInput });
}

async function handleMagnetSubmit(evt) {
  evt.preventDefault();
  el.magnetFormError.hidden = true;

  const raw = el.magnetInput.value.trim();
  const title = el.magnetTitleInput.value.trim();
  const fileIdxRaw = el.magnetFileIdxInput.value.trim();

  const isMagnet = /^magnet:\?/i.test(raw);
  const isHash = /^[a-f0-9]{40}$/i.test(raw) || /^[a-z2-7]{32}$/i.test(raw);
  const isDirectUrl = /^https?:\/\//i.test(raw);

  if (!isMagnet && !isHash && !isDirectUrl) {
    el.magnetFormError.hidden = false;
    el.magnetFormError.textContent = 'Please paste a magnet:?xt=… URI, a 40-character infoHash, or a direct http(s) link.';
    return;
  }

  const payload = {};
  if (isMagnet) payload.magnet = raw;
  else if (isDirectUrl) payload.url = raw;
  else payload.infoHash = raw.toLowerCase();
  if (title) payload.title = title;
  if (fileIdxRaw !== '' && !isDirectUrl) {
    const idx = Number.parseInt(fileIdxRaw, 10);
    if (Number.isFinite(idx) && idx >= 0) payload.fileIdx = idx;
  }

  el.magnetSubmitBtn.disabled = true;
  el.magnetSubmitBtn.innerHTML = `<span class="spinner"></span><span>Starting…</span>`;

  try {
    const data = await apiFetch('/api/leech', { method: 'POST', body: payload });
    if (data.job) upsertJob(data.job);
    closeModal(el.magnetModal);
    showToast(isDirectUrl ? 'Direct link added — downloading into cache.' : 'Magnet added to download queue.', 'success');
    switchNav('downloads');
    renderBadges();
    renderDownloads();
  } catch (err) {
    el.magnetFormError.hidden = false;
    el.magnetFormError.textContent = err.message || 'Could not start magnet leech.';
  } finally {
    el.magnetSubmitBtn.disabled = false;
    el.magnetSubmitBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
        <polyline points="7 10 12 15 17 10"></polyline>
        <line x1="12" y1="15" x2="12" y2="3"></line>
      </svg>
      <span>Leech &amp; Get Link</span>
    `;
  }
}

// ---------------------------------------------------------------------------
// Global Event Delegation & Wiring
// ---------------------------------------------------------------------------

function bindEvents() {
  // Brand resets to Movies top
  el.brandBtn.addEventListener('click', () => {
    state.search = '';
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
    switchNav('movie');
  });

  // Nav buttons (desktop + mobile)
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchNav(btn.dataset.nav));
  });

  // Cache pill & mini bar jump
  el.cachePillBtn.addEventListener('click', () => switchNav('downloads'));
  el.miniBarJumpBtn.addEventListener('click', () => switchNav('downloads'));
  el.openPoolViewBtn?.addEventListener('click', () => switchNav('pool'));
  el.poolBackBtn?.addEventListener('click', () => switchNav('downloads'));

  // Sign out
  el.signOutBtn.addEventListener('click', handleSignOut);
  el.cacheItemsDetails.addEventListener('toggle', () => {
    if (el.cacheItemsDetails.open) renderCacheItems();
  });

  // Search with debounce
  el.searchInput.addEventListener('input', () => {
    const val = el.searchInput.value.trim();
    el.searchClearBtn.hidden = val.length === 0;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = val;
      if (state.view !== 'discover') switchNav(state.catalogType);
      loadCatalog({ reset: true });
    }, 320);
  });

  el.searchClearBtn.addEventListener('click', () => {
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
    state.search = '';
    loadCatalog({ reset: true });
    el.searchInput.focus();
  });

  // Genre chips
  el.genreChips.addEventListener('click', (evt) => {
    const chip = evt.target.closest('[data-genre]');
    if (!chip) return;
    state.genre = chip.dataset.genre;
    state.search = '';
    el.searchInput.value = '';
    el.searchClearBtn.hidden = true;
    renderGenreChips();
    loadCatalog({ reset: true });
  });

  // Poster grid click -> open detail modal
  el.catalogGrid.addEventListener('click', (evt) => {
    const card = evt.target.closest('[data-meta-id]');
    if (!card) return;
    openTitleDetail(card.dataset.metaType || state.catalogType, card.dataset.metaId);
  });

  // Load more
  el.loadMoreBtn.addEventListener('click', () => {
    if (!state.catalogLoadingMore && state.hasMore) {
      loadCatalog({ reset: false });
    }
  });

  // Paste Magnet buttons & form
  el.pasteMagnetBtn.addEventListener('click', openMagnetModal);
  el.downloadsPasteMagnetBtn.addEventListener('click', openMagnetModal);
  el.magnetForm.addEventListener('submit', handleMagnetSubmit);

  // Stremio addon modal
  el.stremioAddonBtn.addEventListener('click', openStremioModal);
  el.stremioTokenInput.addEventListener('input', handleStremioTokenInput);
  el.stremioCopyManifestBtn.addEventListener('click', () => {
    updateStremioManifestUrl();
    copyText(el.stremioManifestUrl.value, 'Stremio manifest URL copied!');
  });

  // Refresh & Purge
  el.refreshJobsBtn.addEventListener('click', async () => {
    const refreshed = await fetchJobsSnapshot();
    if (state.authState === 'unauthorized') return;
    showToast(refreshed ? 'Queue refreshed.' : 'Could not refresh queue.', refreshed ? 'info' : 'error');
  });
  el.purgeCacheBtn.addEventListener('click', purgeUnusedCache);
  el.offloadAllBtn.addEventListener('click', offloadAllCache);

  // Job filter pills
  el.jobFilterPills.addEventListener('click', (evt) => {
    const btn = evt.target.closest('[data-job-filter]');
    if (!btn) return;
    state.jobFilter = btn.dataset.jobFilter;
    updateJobFilterPills();
    renderDownloads();
  });

  // Jobs list delegation
  el.jobsList.addEventListener('click', (evt) => {
    const selectInput = evt.target.closest('[data-select-on-click]');
    if (selectInput) {
      selectInput.select();
      return;
    }
    const copyBtn = evt.target.closest('[data-job-copy]');
    if (copyBtn) {
      const job = state.jobs.find((j) => j.id === copyBtn.dataset.jobCopy);
      if (job?.directUrl) copyText(jobDirectLink(job), 'Direct link copied!');
      return;
    }
    const offloadMoveBtn = evt.target.closest('[data-job-offload-move]');
    if (offloadMoveBtn) {
      startOffload(offloadMoveBtn.dataset.jobOffloadMove);
      return;
    }
    const offloadRestoreBtn = evt.target.closest('[data-job-offload-restore]');
    if (offloadRestoreBtn) {
      startRestore(offloadRestoreBtn.dataset.jobOffloadRestore);
      return;
    }
    const poolMoveBtn = evt.target.closest('[data-job-pool-move]');
    if (poolMoveBtn) {
      const id = poolMoveBtn.dataset.jobPoolMove;
      poolMoveBtn.disabled = true;
      poolMoveBtn.textContent = 'Moving…';
      apiFetch('/api/pool/move', { method: 'POST', body: { id } })
        .then((res) => {
          const msg = res.storageParts?.length
            ? `Split across ${res.storageParts.length} pool boxes! Streaming works seamlessly.`
            : `Moved to ${res.storageNode?.label || 'pool box'}! Direct 1-hop link active.`;
          showToast(msg, 'success');
          if (res.pool) {
            state.pool = res.pool;
            if (poolController) poolController.load({ refresh: false });
          }
          if (res.cache) applyCacheStats(res.cache);
          fetchJobsSnapshot();
        })
        .catch((err) => showToast(err?.message || 'Move to pool failed', 'error'))
        .finally(() => {
          poolMoveBtn.disabled = false;
          poolMoveBtn.textContent = 'Move to Pool';
        });
      return;
    }
    const playBtn = evt.target.closest('[data-job-play]');
    if (playBtn) {
      const jobId = playBtn.dataset.jobPlay;
      const job = findJobById(jobId);
      if (job && isOffloadBlocking(job.offload)) {
        evt.preventDefault();
        showOffloadBlockedToast(jobId);
        return;
      }
      openVideoPlayer(jobId);
      return;
    }
    const downloadLink = evt.target.closest('[data-job-download]');
    if (downloadLink) {
      const jobId = downloadLink.dataset.jobDownload;
      const job = findJobById(jobId);
      if (job && isOffloadBlocking(job.offload)) {
        evt.preventDefault();
        showOffloadBlockedToast(jobId);
        return;
      }
      return;
    }
    const resumeBtn = evt.target.closest('[data-job-resume]');
    if (resumeBtn) {
      const job = findJobById(resumeBtn.dataset.jobResume);
      if (!job) return;
      resumeBtn.disabled = true;
      resumeBtn.textContent = 'Resuming…';
      const body = {
        title: job.title || '',
        poster: job.poster || '',
        type: job.type || '',
        imdbId: job.imdbId || '',
        season: job.season ?? undefined,
        episode: job.episode ?? undefined,
      };
      if (job.sourceUrl) body.url = job.sourceUrl;
      else if (job.magnet) body.magnet = job.magnet;
      else if (job.infoHash) body.infoHash = job.infoHash;
      if (job.fileIdx !== null && job.fileIdx !== undefined) body.fileIdx = job.fileIdx;
      apiFetch('/api/leech', { method: 'POST', body })
        .then((res) => {
          if (res.job) upsertJob(res.job);
          showToast(`Resuming “${job.title || 'download'}”…`, 'success');
          renderDownloads();
        })
        .catch((err) => showToast(err?.message || 'Failed to resume download', 'error'))
        .finally(() => {
          resumeBtn.disabled = false;
          resumeBtn.textContent = 'Resume';
        });
      return;
    }
    const delBtn = evt.target.closest('[data-job-delete]');
    if (delBtn) {
      deleteJob(delBtn.dataset.jobDelete);
    }
  });

  // Cache item individual delete
  el.cacheItemsList.addEventListener('click', (evt) => {
    const btn = evt.target.closest('[data-delete-cache-id]');
    if (btn) deleteCacheItem(btn.dataset.deleteCacheId);
  });

  // Detail modal interactions
  el.detailModalBody.addEventListener('click', (evt) => {
    const seasonBtn = evt.target.closest('[data-season]');
    if (seasonBtn && state.activeMeta) {
      state.activeSeason = Number(seasonBtn.dataset.season);
      renderDetailModal();
      return;
    }
    const epBtn = evt.target.closest('[data-ep-num]');
    if (epBtn && state.activeMeta) {
      const s = Number(epBtn.dataset.epSeason);
      const e = Number(epBtn.dataset.epNum);
      const videos = Array.isArray(state.activeMeta.videos) ? state.activeMeta.videos : [];
      const found = videos.find((v) => Number(v.season) === s && Number(v.episode) === e);
      if (found) {
        state.activeEpisode = found;
        state.activeSeason = s;
        renderDetailModal();
        loadStreams('series', buildEpisodeStreamId(state.activeMeta.id, found));
      }
      return;
    }
    const filterBtn = evt.target.closest('[data-stream-filter]');
    if (filterBtn) {
      state.streamFilter = filterBtn.dataset.streamFilter;
      if (state.streamFilter === 'All') state.streamSourceFilter = 'all';
      updateStreamsControlsState();
      renderStreamsListArea({ resetLimit: true });
      return;
    }
    const sourceFilterBtn = evt.target.closest('[data-stream-source-filter]');
    if (sourceFilterBtn) {
      state.streamSourceFilter = sourceFilterBtn.dataset.streamSourceFilter || 'all';
      updateStreamsControlsState();
      renderStreamsListArea({ resetLimit: true });
      return;
    }
    if (evt.target.closest('#streamsMoreBtn')) {
      showMoreStreams();
      return;
    }
    const leechBtn = evt.target.closest('[data-stream-leech]');
    if (leechBtn) {
      startLeechFromStream(Number(leechBtn.dataset.streamLeech), leechBtn);
      return;
    }
    const copyMagBtn = evt.target.closest('[data-stream-copy-magnet]');
    if (copyMagBtn) {
      const stream = state.streams[Number(copyMagBtn.dataset.streamCopyMagnet)];
      if (stream) {
        const magnet = stream.magnet || (stream.infoHash ? `magnet:?xt=urn:btih:${stream.infoHash}` : '');
        copyText(magnet, 'Magnet link copied!');
      }
      return;
    }
    const copyHlsBtn = evt.target.closest('[data-stream-copy-hls]');
    if (copyHlsBtn) {
      const stream = state.streams[Number(copyHlsBtn.dataset.streamCopyHls)];
      if (stream) {
        const raw = stream.proxyUrl || stream.url || '';
        const abs = /^https?:\/\//i.test(raw) ? raw : `${window.location.origin}${raw.startsWith('/') ? '' : '/'}${raw}`;
        copyText(abs, 'HLS stream link copied!');
      }
      return;
    }
    const playHlsBtn = evt.target.closest('[data-stream-play-hls]');
    if (playHlsBtn) {
      const stream = state.streams[Number(playHlsBtn.dataset.streamPlayHls)];
      if (stream) playHlsStream(stream);
      return;
    }
    const copyLinkBtn = evt.target.closest('[data-stream-copy-link]');
    if (copyLinkBtn) {
      const job = state.jobs.find((j) => j.id === copyLinkBtn.dataset.streamCopyLink);
      if (job?.directUrl) copyText(jobDirectLink(job), 'Direct link copied!');
      return;
    }
    const playBtn = evt.target.closest('[data-stream-play]');
    if (playBtn) {
      openVideoPlayer(playBtn.dataset.streamPlay);
      return;
    }
    const streamRestoreBtn = evt.target.closest('[data-stream-restore]');
    if (streamRestoreBtn) {
      startRestore(streamRestoreBtn.dataset.streamRestore);
      return;
    }
    const jumpBtn = evt.target.closest('[data-jump-downloads]');
    if (jumpBtn) {
      closeModal(el.detailModal);
      switchNav('downloads');
      return;
    }
    if (evt.target.closest('#retryStreamsBtn') && state.activeMeta) {
      const isSeries = state.activeMeta.type === 'series' && state.activeEpisode;
      loadStreams(
        isSeries ? 'series' : state.activeMeta.type,
        isSeries ? buildEpisodeStreamId(state.activeMeta.id, state.activeEpisode) : state.activeMeta.id
      );
    }
  });

  el.detailModalBody.addEventListener('change', (evt) => {
    if (evt.target.id === 'streamSortSelect') {
      state.streamSort = evt.target.value;
      renderStreamsListArea({ resetLimit: true });
    }
  });

  const copyActivePlayerLink = () => {
    if (state.playerHlsUrl) {
      copyText(state.playerHlsUrl, 'HLS stream link copied!');
      return;
    }
    const job = state.jobs.find((j) => j.id === state.playerJobId);
    if (job?.directUrl) copyText(jobDirectLink(job), 'Direct link copied — open in VLC/MPV!');
  };
  el.playerCopyBtn.addEventListener('click', copyActivePlayerLink);
  el.playerErrorCopyBtn.addEventListener('click', copyActivePlayerLink);

  // Confirm modal
  el.confirmCancelBtn.addEventListener('click', () => resolveConfirm(false));
  el.confirmAcceptBtn.addEventListener('click', () => resolveConfirm(true));

  // Modal close buttons & backdrop clicks
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.closeModal);
      if (target) closeModal(target);
    });
  });

  for (const modal of [el.detailModal, el.magnetModal, el.stremioModal, el.playerModal, el.confirmModal]) {
    modal.addEventListener('click', (evt) => {
      if (evt.target === modal) {
        if (modal === el.confirmModal) resolveConfirm(false);
        else closeModal(modal);
      }
    });
  }

  // Focus trap + Escape closes topmost modal
  document.addEventListener('keydown', (evt) => {
    if (evt.key === 'Tab') {
      handleModalTabKey(evt);
      return;
    }
    if (evt.key !== 'Escape') return;
    const top = topModal();
    if (!top) return;
    if (top === el.confirmModal) {
      resolveConfirm(false);
      return;
    }
    closeModal(top);
  });

  // Graceful fallback for failed poster / thumbnail images (capture phase)
  document.addEventListener(
    'error',
    (evt) => {
      const target = evt.target;
      if (!(target instanceof HTMLImageElement)) return;
      if (target.dataset.fallbackApplied) return;
      const kind = target.dataset.fallback;
      if (kind === 'poster') {
        target.dataset.fallbackApplied = '1';
        target.src = POSTER_FALLBACK;
      } else if (kind === 'thumb') {
        target.dataset.fallbackApplied = '1';
        target.src = THUMB_FALLBACK;
      }
    },
    true
  );
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

async function fetchSessionState() {
  try {
    const res = await fetch('/api/auth/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') {
        return {
          authRequired: Boolean(data.authRequired),
          authenticated: data.authenticated !== false,
        };
      }
    }
  } catch {
    // fall through to the health check
  }
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.ok) {
      const health = await res.json().catch(() => null);
      if (health && typeof health === 'object') {
        const authRequired = Boolean(health.authRequired);
        return { authRequired, authenticated: !authRequired };
      }
    }
  } catch {
    // server unreachable — let the app boot and show its own error states
  }
  return { authRequired: false, authenticated: true };
}

let poolController = null;

async function init() {
  try {
    localStorage.removeItem('freakymagnets.accessToken');
  } catch {
    // storage unavailable — nothing to clean up
  }
  poolController = createPoolController({
    apiFetch,
    showToast,
    onPoolChanged: (poolData, cacheData) => {
      if (poolData) state.pool = poolData;
      if (cacheData) applyCacheStats(cacheData);
      renderCache();
      if (state.view === 'downloads') renderDownloads();
    },
  });
  renderGenreChips();
  bindEvents();
  renderAuthUi();
  renderCache();
  renderGithubOffloadUi();

  const session = await fetchSessionState();
  state.authRequired = session.authRequired;
  state.authenticated = session.authenticated;

  if (state.authRequired && !state.authenticated) {
    state.authState = 'unauthorized';
    renderAuthUi();
    setSseIndicator('unauthorized');
    redirectToLogin();
    return;
  }

  state.authState = 'ok';
  renderAuthUi();
  revealApp();
  setSseIndicator('connecting');
  await Promise.allSettled([
    loadCatalog({ reset: true }),
    fetchJobsSnapshot(),
    fetchGithubStatus(),
    poolController.load({ refresh: true }),
  ]);
  if (state.authState === 'unauthorized') return;
  connectEvents();
}

init();
