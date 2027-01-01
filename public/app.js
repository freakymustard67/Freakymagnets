// Freakymagnets — Vanilla ES Module Frontend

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
  jobFilter: 'all', // 'all' | 'active' | 'ready' | 'error'
  sseState: 'connecting', // 'connecting' | 'live' | 'polling'

  // Detail modal state
  detailOpen: false,
  detailLoading: false,
  detailError: null,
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
  streamSort: 'best',

  // Player modal
  playerJobId: null,

  // Confirm modal resolver
  confirmResolver: null,
};

let searchTimer = null;
let eventSource = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pollTimer = null;

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------

const el = {
  brandBtn: document.getElementById('brandBtn'),
  searchInput: document.getElementById('searchInput'),
  searchClearBtn: document.getElementById('searchClearBtn'),
  pasteMagnetBtn: document.getElementById('pasteMagnetBtn'),
  downloadsPasteMagnetBtn: document.getElementById('downloadsPasteMagnetBtn'),
  cachePillBtn: document.getElementById('cachePillBtn'),
  cachePillFill: document.getElementById('cachePillFill'),
  cachePillText: document.getElementById('cachePillText'),
  navJobsBadge: document.getElementById('navJobsBadge'),
  mobileJobsBadge: document.getElementById('mobileJobsBadge'),

  discoverView: document.getElementById('discoverView'),
  downloadsView: document.getElementById('downloadsView'),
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
  playerVideo: document.getElementById('playerVideo'),
  playerError: document.getElementById('playerError'),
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

function qualityScore(stream) {
  const res = normalizeResolution(stream);
  let score = 100;
  if (res === '4K') score = 400;
  else if (res === '1080p') score = 300;
  else if (res === '720p') score = 200;
  else if (res === '480p') score = 120;
  if (normalizeHdr(stream)) score += 35;
  const seeds = Math.max(0, Number(stream.seeders) || 0);
  // Reward quality while giving healthy seed count strong weight
  return score + Math.log10(seeds + 1) * 85;
}

// ---------------------------------------------------------------------------
// API & Clipboard & Toasts
// ---------------------------------------------------------------------------

function getStoredAccessToken() {
  try {
    return (localStorage.getItem('freakymagnets.accessToken') || '').trim();
  } catch {
    return '';
  }
}

async function apiFetch(url, options = {}) {
  const headers = { ...(options.headers || {}) };
  const token = getStoredAccessToken();
  if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;
  if (options.body && typeof options.body === 'object' && !(options.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    options = { ...options, body: JSON.stringify(options.body) };
  }
  const res = await fetch(url, { ...options, headers });
  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) {
    const message = (data && typeof data === 'object' && (data.error || data.message)) || `Request failed (${res.status})`;
    throw new Error(message);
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

function showToast(message, variant = 'info') {
  const node = document.createElement('div');
  node.className = `toast is-${variant}`;
  node.innerHTML = `<span class="toast-dot" aria-hidden="true"></span><span>${esc(message)}</span>`;
  el.toastStack.appendChild(node);
  setTimeout(() => {
    node.classList.add('is-leaving');
    setTimeout(() => node.remove(), 220);
  }, 3400);
}

function openModal(modalEl) {
  modalEl.hidden = false;
  document.body.classList.add('modal-open');
}

function closeModal(modalEl) {
  modalEl.hidden = true;
  if (modalEl === el.playerModal) {
    el.playerVideo.pause();
    el.playerVideo.removeAttribute('src');
    el.playerVideo.load();
    el.playerError.hidden = true;
    state.playerJobId = null;
  }
  if (modalEl === el.detailModal) {
    state.detailOpen = false;
  }
  const anyOpen = [el.detailModal, el.magnetModal, el.stremioModal, el.playerModal, el.confirmModal].some((m) => !m.hidden);
  if (!anyOpen) {
    document.body.classList.remove('modal-open');
  }
}

function confirmDialog(title, message, acceptLabel = 'Confirm') {
  el.confirmModalTitle.textContent = title;
  el.confirmModalMessage.textContent = message;
  el.confirmAcceptBtn.textContent = acceptLabel;
  openModal(el.confirmModal);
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
// Navigation & View Switching
// ---------------------------------------------------------------------------

function switchNav(target) {
  if (target === 'downloads') {
    state.view = 'downloads';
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

  document.querySelectorAll('[data-nav]').forEach((btn) => {
    const navTarget = btn.dataset.nav;
    const isActive =
      (state.view === 'downloads' && navTarget === 'downloads') ||
      (state.view === 'discover' && navTarget === state.catalogType);
    btn.classList.toggle('is-active', isActive);
  });

  if (state.view === 'downloads') {
    renderDownloads();
    renderCache();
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
  state.detailOpen = true;
  state.detailLoading = true;
  state.detailError = null;
  state.activeMeta = null;
  state.activeSeason = null;
  state.activeEpisode = null;
  state.streams = [];
  state.streamsSource = null;
  state.streamsWarning = null;
  state.streamsError = null;
  state.streamFilter = 'All';
  state.streamSort = 'best';

  el.detailModalBody.innerHTML = `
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
    if (!state.detailOpen) return;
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
    if (!state.detailOpen) return;
    state.detailLoading = false;
    state.detailError = err.message || 'Failed to load title details.';
    el.detailModalBody.innerHTML = `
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
      ${backdrop ? `<div class="detail-backdrop" style="background-image:url('${esc(backdrop)}')"></div>` : ''}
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
        ${renderStreamsSectionInner()}
      </section>
    </div>
  `;
}

function getFilteredSortedStreams() {
  let list = [...state.streams];
  if (state.streamFilter !== 'All') {
    list = list.filter((s) => {
      if (state.streamFilter === 'HDR') return Boolean(normalizeHdr(s));
      return normalizeResolution(s) === state.streamFilter;
    });
  }
  switch (state.streamSort) {
    case 'seeds':
      list.sort((a, b) => (Number(b.seeders) || 0) - (Number(a.seeders) || 0));
      break;
    case 'largest':
      list.sort((a, b) => (Number(b.sizeBytes) || 0) - (Number(a.sizeBytes) || 0));
      break;
    case 'smallest':
      list.sort((a, b) => {
        const av = Number(a.sizeBytes) || Number.MAX_SAFE_INTEGER;
        const bv = Number(b.sizeBytes) || Number.MAX_SAFE_INTEGER;
        return av - bv;
      });
      break;
    case 'best':
    default:
      list.sort((a, b) => qualityScore(b) - qualityScore(a));
      break;
  }
  return list;
}

function renderStreamsSectionInner() {
  const headingSuffix =
    state.activeMeta?.type === 'series' && state.activeEpisode
      ? ` — ${formatEpCode(state.activeEpisode.season, state.activeEpisode.episode)}`
      : '';

  const sourceBadge = state.streamsSource
    ? `<span class="source-badge${state.streamsSource === 'comet' ? ' is-fallback' : ''}">${esc(state.streamsSource === 'comet' ? 'Comet Fallback' : 'Torrentio')}</span>`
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

  const filtered = getFilteredSortedStreams();

  const controlsHtml = `
    <div class="streams-controls">
      <div class="filter-pills">
        ${STREAM_FILTERS.map(
          (f) =>
            `<button type="button" class="chip${state.streamFilter === f ? ' is-active' : ''}" data-stream-filter="${esc(f)}">${esc(f)}</button>`
        ).join('')}
      </div>
      <select class="sort-select" id="streamSortSelect" aria-label="Sort streams">
        <option value="best"${state.streamSort === 'best' ? ' selected' : ''}>Best (Quality + Seeds)</option>
        <option value="seeds"${state.streamSort === 'seeds' ? ' selected' : ''}>Most Seeders</option>
        <option value="largest"${state.streamSort === 'largest' ? ' selected' : ''}>Largest</option>
        <option value="smallest"${state.streamSort === 'smallest' ? ' selected' : ''}>Smallest</option>
      </select>
    </div>
  `;

  let listHtml = '';
  if (state.streams.length === 0) {
    listHtml = `
      <div class="state-box" style="margin:12px auto">
        <h3>No streams available</h3>
        <p>Torrentio returned no magnet streams for this title yet. You can also paste any magnet manually.</p>
      </div>
    `;
  } else if (filtered.length === 0) {
    listHtml = `
      <div class="state-box" style="margin:12px auto">
        <h3>No streams match “${esc(state.streamFilter)}”</h3>
        <p>Try switching the quality filter back to All.</p>
        <button type="button" class="btn btn-secondary btn-sm" data-stream-filter="All">Show All Streams</button>
      </div>
    `;
  } else {
    listHtml = `<div class="streams-list">${filtered.map((s) => renderStreamCard(s)).join('')}</div>`;
  }

  return `
    <div class="section-heading-row">
      <h3 class="section-title">Streams${esc(headingSuffix)} ${sourceBadge}</h3>
      <span class="jobs-count-label">${filtered.length} of ${state.streams.length}</span>
    </div>
    ${warningHtml}
    ${state.streams.length > 0 ? controlsHtml : ''}
    ${listHtml}
  `;
}

function renderStreamCard(stream) {
  const res = normalizeResolution(stream);
  const hdr = normalizeHdr(stream);
  const seeds = Number(stream.seeders);
  const hasSeeds = Number.isFinite(seeds);
  const size = stream.sizeLabel || (stream.sizeBytes ? formatBytes(stream.sizeBytes) : '');
  const languages = formatArrayOrString(stream.languages, 4);
  const provider = stream.provider || '';
  const codec = stream.codec || '';
  const subtitle = stream.filename || stream.rawTitle || stream.title || stream.rawName || '';
  const origIdx = state.streams.indexOf(stream);

  const resClass = res === '4K' ? 'spill-4k' : res === '1080p' ? 'spill-1080p' : res === '720p' ? 'spill-720p' : '';
  const seedClass = hasSeeds
    ? seeds >= 50
      ? 'spill-seeds-high'
      : seeds >= 10
        ? 'spill-seeds-mid'
        : 'spill-seeds-low'
    : '';

  const job = findJobForStream(stream);
  const cardStateClass = job ? (job.status === 'ready' ? 'is-ready' : job.status === 'error' ? '' : 'is-active') : '';

  let inlineStatusHtml = '';
  let actionsHtml = '';

  if (job && job.status === 'ready') {
    inlineStatusHtml = `<div class="stream-inline-status is-ready">● Ready in cache</div>`;
    actionsHtml = `
      <button type="button" class="btn btn-ready btn-sm" data-stream-play="${esc(job.id)}">Play</button>
      <button type="button" class="btn btn-secondary btn-sm" data-stream-copy-link="${esc(job.id)}">Copy Link</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Magnet</button>
    `;
  } else if (job && (job.status === 'downloading' || job.status === 'resolving')) {
    const pct = Math.round((Number(job.progress) || 0) * 100);
    const label = job.status === 'resolving' ? 'Resolving metadata…' : `Downloading ${pct}%`;
    inlineStatusHtml = `<div class="stream-inline-status is-active">● ${esc(label)}</div>`;
    actionsHtml = `
      <button type="button" class="btn btn-secondary btn-sm" data-jump-downloads="1">View Progress</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Copy Magnet</button>
    `;
  } else {
    if (job && job.status === 'error') {
      inlineStatusHtml = `<div class="stream-inline-status is-error">● Previous attempt failed</div>`;
    }
    actionsHtml = `
      <button type="button" class="btn btn-primary btn-sm" data-stream-leech="${origIdx}">Leech &amp; Get Link</button>
      <button type="button" class="btn btn-ghost btn-sm" data-stream-copy-magnet="${origIdx}">Copy Magnet</button>
    `;
  }

  return `
    <div class="stream-card ${cardStateClass}" data-stream-key="${esc(jobStreamKey(stream.infoHash, stream.fileIdx))}">
      <div class="stream-info">
        <div class="stream-pills">
          ${res ? `<span class="spill ${resClass}">${esc(res)}</span>` : ''}
          ${hdr ? `<span class="spill spill-hdr">${esc(hdr)}</span>` : ''}
          ${codec ? `<span class="spill">${esc(codec)}</span>` : ''}
          ${size ? `<span class="spill">${esc(size)}</span>` : ''}
          ${hasSeeds ? `<span class="spill ${seedClass}">▲ ${seeds}</span>` : ''}
          ${provider ? `<span class="spill">${esc(provider)}</span>` : ''}
          ${languages ? `<span class="spill">${esc(languages)}</span>` : ''}
        </div>
        ${subtitle ? `<p class="stream-filename">${esc(subtitle)}</p>` : ''}
        ${inlineStatusHtml}
      </div>
      <div class="stream-actions">
        ${actionsHtml}
      </div>
    </div>
  `;
}

function updateStreamsSectionDOM() {
  const container = document.getElementById('detailStreamsSection');
  if (!container) return;
  container.innerHTML = renderStreamsSectionInner();
}

async function loadStreams(type, id) {
  const reqId = ++state.streamsRequestId;
  state.streamsLoading = true;
  state.streamsError = null;
  state.streams = [];
  state.streamsSource = null;
  state.streamsWarning = null;
  updateStreamsSectionDOM();

  try {
    const data = await apiFetch(`/api/streams/${encodeURIComponent(type)}/${encodeURIComponent(id)}`);
    if (reqId !== state.streamsRequestId) return;
    state.streams = Array.isArray(data.streams) ? data.streams : [];
    state.streamsSource = data.source || 'torrentio';
    state.streamsWarning = data.warning || null;
  } catch (err) {
    if (reqId !== state.streamsRequestId) return;
    state.streamsError = err.message || 'Could not fetch streams.';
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
    const payload = {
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
    if (data.job) {
      upsertJob(data.job);
    }
    showToast(`Started leeching “${payload.title}${ep ? ` ${formatEpCode(ep.season, ep.episode)}` : ''}”`, 'success');
    updateStreamsSectionDOM();
    renderBadges();
    renderMiniBar();
  } catch (err) {
    showToast(`Could not start leech: ${err.message}`, 'error');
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

function applyServerState(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (Array.isArray(payload.jobs)) {
    state.jobs = payload.jobs;
  }
  if (payload.cache && typeof payload.cache === 'object') {
    state.cache = payload.cache;
  }
  renderBadges();
  renderCache();
  renderMiniBar();
  if (state.view === 'downloads') {
    renderDownloads();
  }
  if (state.detailOpen && !state.streamsLoading && state.streams.length > 0) {
    updateStreamsSectionDOM();
  }
}

function getActiveJobs() {
  return state.jobs.filter((j) => j.status === 'resolving' || j.status === 'downloading');
}

function renderBadges() {
  const count = state.jobs.filter((j) => j.status !== 'error').length;
  const text = count > 99 ? '99+' : String(count);
  for (const badge of [el.navJobsBadge, el.mobileJobsBadge]) {
    badge.hidden = count === 0;
    badge.textContent = text;
  }
}

function renderCache() {
  const cache = state.cache;
  const used = Number(cache?.usedBytes) || 0;
  const cap = Number(cache?.capBytes) || 0;
  const pct = cap > 0 ? Math.min(100, Math.max(0, (used / cap) * 100)) : 0;

  // Topbar pill
  el.cachePillText.textContent = cap > 0 ? `${formatGB(used)} / ${formatGB(cap)} GB` : `${formatBytes(used)}`;
  el.cachePillFill.style.width = `${pct.toFixed(1)}%`;
  el.cachePillFill.classList.toggle('is-high', pct >= 85);

  // Cache Card
  el.cacheUsedLabel.textContent = `${formatBytes(used)} used`;
  el.cacheCapLabel.textContent = cap > 0 ? `of ${formatBytes(cap)} cap (${pct.toFixed(0)}%)` : 'No cap configured';
  el.cacheProgressFill.style.width = `${pct.toFixed(1)}%`;
  el.cacheProgressFill.classList.toggle('is-danger', pct >= 88);
  el.cacheProgressTrack.setAttribute('aria-valuenow', String(Math.round(pct)));

  const activeCount = getActiveJobs().length;
  el.cacheItemCount.textContent = String(cache?.itemCount ?? 0);
  el.cacheFreeDisk.textContent = cache?.freeDiskBytes ? formatBytes(cache.freeDiskBytes) : '—';
  el.cacheTotalDisk.textContent = cache?.totalDiskBytes ? formatBytes(cache.totalDiskBytes) : '—';
  el.cacheActiveCount.textContent = String(activeCount);

  const items = Array.isArray(cache?.items) ? cache.items : [];
  if (items.length > 0) {
    el.cacheItemsDetails.hidden = false;
    el.cacheItemsSummaryCount.textContent = `${items.length} file${items.length === 1 ? '' : 's'}`;
    el.cacheItemsList.innerHTML = items
      .map((item) => {
        const id = item.id || item.key || '';
        const name = item.title || item.filename || item.name || id || 'Cached item';
        const size = item.sizeBytes || item.totalBytes || item.bytes || 0;
        const when = item.lastAccessedAt ? new Date(item.lastAccessedAt).toLocaleString() : '';
        return `
          <div class="cache-item-row">
            <div class="cache-item-info">
              <div class="cache-item-name">${esc(name)}</div>
              <div class="cache-item-sub">${esc(formatBytes(size))}${when ? ` · Last used ${esc(when)}` : ''}</div>
            </div>
            ${
              id
                ? `<button type="button" class="btn btn-danger-ghost btn-sm" data-delete-cache-id="${esc(id)}">Remove</button>`
                : ''
            }
          </div>
        `;
      })
      .join('');
  } else {
    el.cacheItemsDetails.hidden = true;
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

function renderDownloads() {
  const filtered = getFilteredJobs();
  el.jobsCountLabel.textContent = `${filtered.length} item${filtered.length === 1 ? '' : 's'}`;

  if (filtered.length === 0) {
    el.jobsList.innerHTML = '';
    el.jobsEmptyState.hidden = false;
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
    return;
  }

  el.jobsEmptyState.hidden = true;
  el.jobsList.innerHTML = filtered.map(renderJobCard).join('');
}

function renderJobCard(job) {
  const poster = safeUrl(job.poster, POSTER_FALLBACK);
  const epCode = job.type === 'series' ? formatEpCode(job.season, job.episode) : '';
  const status = job.status || 'resolving';
  const progressRaw = Number(job.progress) || 0;
  const pct = Math.max(0, Math.min(100, status === 'ready' ? 100 : progressRaw * 100));
  const statusLabels = {
    resolving: 'Resolving',
    downloading: 'Downloading',
    ready: 'Ready',
    error: 'Error',
  };
  const statusLabel = statusLabels[status] || status;

  const progressClass =
    status === 'ready'
      ? 'progress-green'
      : status === 'error'
        ? 'progress-rose'
        : status === 'resolving'
          ? 'progress-violet progress-indeterminate'
          : 'progress-sky progress-animated';

  const directUrl = absoluteUrl(job.directUrl);
  const downloadUrl = absoluteUrl(job.downloadUrl) || (directUrl ? `${directUrl}${directUrl.includes('?') ? '&' : '?'}download=1` : '');

  const showDirect = Boolean(directUrl) && (status === 'ready' || status === 'downloading');

  return `
    <article class="job-card is-${esc(status)}" data-job-id="${esc(job.id)}">
      <div class="job-poster">
        <img src="${esc(poster)}" alt="${esc(job.title || 'Poster')}" loading="lazy" data-fallback="poster" />
      </div>
      <div class="job-main">
        <div class="job-top">
          <div class="job-titles">
            <div class="job-title-line">
              <h3 class="job-title">${esc(job.title || job.filename || 'Untitled')}</h3>
              ${epCode ? `<span class="job-ep-pill">${esc(epCode)}</span>` : ''}
            </div>
            ${job.filename ? `<p class="job-filename">${esc(job.filename)}</p>` : ''}
          </div>
          <span class="status-pill is-${esc(status)}">${esc(statusLabel)}</span>
        </div>

        <div class="job-progress-wrap">
          <div class="progress-track">
            <div class="progress-fill ${progressClass}" style="width:${pct.toFixed(1)}%"></div>
          </div>
          <div class="job-progress-meta">
            <div class="job-stats-inline">
              ${status === 'resolving' ? '<span>Fetching torrent metadata &amp; peers…</span>' : ''}
              ${
                status === 'downloading'
                  ? `<span>${pct.toFixed(1)}%</span>
                     <span>${esc(formatSpeed(job.downloadSpeed))}</span>
                     <span>${esc(String(job.peers ?? 0))} peers</span>
                     <span>ETA ${esc(formatEta(job.etaSeconds))}</span>`
                  : ''
              }
              ${status === 'ready' ? `<span style="color:#86efac">100% · Ready to stream</span>` : ''}
              ${status === 'error' ? `<span style="color:#fda4af">Stopped</span>` : ''}
            </div>
            <span>${esc(formatBytes(job.downloadedBytes))}${job.totalBytes ? ` / ${esc(formatBytes(job.totalBytes))}` : ''}</span>
          </div>
        </div>

        ${status === 'error' && job.error ? `<p class="job-error-text">${esc(job.error)}</p>` : ''}

        ${
          showDirect
            ? `<div class="direct-link-box">
                <span class="direct-link-label">Direct</span>
                <input type="text" class="direct-link-input" readonly value="${esc(directUrl)}" aria-label="Direct HTTP link" data-select-on-click="1" />
                <button type="button" class="btn btn-secondary btn-sm" data-job-copy="${esc(job.id)}">Copy Link</button>
              </div>`
            : ''
        }

        <div class="job-actions">
          ${
            showDirect
              ? `<button type="button" class="btn btn-ready btn-sm" data-job-play="${esc(job.id)}">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
                  <span>Play</span>
                </button>
                <a class="btn btn-secondary btn-sm" href="${esc(downloadUrl)}" download>
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  <span>Download</span>
                </a>`
              : ''
          }
          <span class="job-actions-spacer"></span>
          <button type="button" class="btn btn-danger-ghost btn-sm" data-job-delete="${esc(job.id)}">Delete</button>
        </div>
      </div>
    </article>
  `;
}

function updateJobFilterPills() {
  el.jobFilterPills.querySelectorAll('[data-job-filter]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.jobFilter === state.jobFilter);
  });
}

function renderMiniBar() {
  const active = getActiveJobs();
  if (state.view !== 'discover' || active.length === 0) {
    el.miniBar.hidden = true;
    return;
  }
  const job = active[0];
  const epCode = job.type === 'series' ? ` ${formatEpCode(job.season, job.episode)}` : '';
  const pct = Math.round((Number(job.progress) || 0) * 100);
  el.miniBar.hidden = false;
  el.miniBarTitle.textContent = `${job.title || job.filename || 'Active leech'}${epCode}`;
  el.miniBarMeta.textContent =
    job.status === 'resolving' ? 'Resolving…' : `${pct}% · ${formatSpeed(job.downloadSpeed)}`;
  el.miniBarFill.style.width = job.status === 'resolving' ? '40%' : `${pct}%`;
  el.miniBarFill.classList.toggle('progress-indeterminate', job.status === 'resolving');
  el.miniBarFill.classList.toggle('progress-animated', job.status === 'downloading');
}

function openVideoPlayer(jobId) {
  const job = state.jobs.find((j) => j.id === jobId);
  if (!job || !job.directUrl) return;
  const direct = absoluteUrl(job.directUrl);
  const download = absoluteUrl(job.downloadUrl) || `${direct}${direct.includes('?') ? '&' : '?'}download=1`;
  const epCode = job.type === 'series' ? ` ${formatEpCode(job.season, job.episode)}` : '';

  state.playerJobId = jobId;
  el.playerModalTitle.textContent = `${job.title || 'Now Playing'}${epCode}`;
  el.playerModalFilename.textContent = job.filename || direct;
  el.playerDownloadBtn.href = download;
  el.playerErrorDownloadBtn.href = download;
  el.playerError.hidden = true;

  el.playerVideo.src = direct;
  openModal(el.playerModal);
  el.playerVideo.play().catch(() => {
    // Autoplay may be blocked by browser policy; user can click play manually
  });
}

async function fetchJobsSnapshot() {
  try {
    const data = await apiFetch('/api/jobs');
    applyServerState(data);
  } catch {
    // quiet during background polling
  }
}

async function deleteJob(jobId) {
  const job = state.jobs.find((j) => j.id === jobId);
  const label = job ? `${job.title || job.filename || 'this job'}` : 'this job';
  const ok = await confirmDialog(
    'Delete job & cached file?',
    `Remove “${label}” from your queue and delete its local cached data?`,
    'Delete'
  );
  if (!ok) return;

  try {
    const data = await apiFetch(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    state.jobs = state.jobs.filter((j) => j.id !== jobId);
    if (data.cache) state.cache = data.cache;
    renderBadges();
    renderCache();
    renderDownloads();
    renderMiniBar();
    if (state.detailOpen) updateStreamsSectionDOM();
    showToast('Job and cached file removed.', 'success');
  } catch (err) {
    showToast(`Failed to delete job: ${err.message}`, 'error');
  }
}

async function deleteCacheItem(cacheId) {
  const ok = await confirmDialog('Remove cached entry?', 'Delete this cached file from disk immediately?', 'Remove');
  if (!ok) return;
  try {
    const data = await apiFetch(`/api/cache/${encodeURIComponent(cacheId)}`, { method: 'DELETE' });
    if (data.cache) state.cache = data.cache;
    renderCache();
    showToast('Cached entry removed.', 'success');
  } catch (err) {
    showToast(`Could not remove cache item: ${err.message}`, 'error');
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
    if (data.cache) state.cache = data.cache;
    await fetchJobsSnapshot();
    const removed = Number(data.removed) || 0;
    showToast(removed > 0 ? `Purged ${removed} unused file${removed === 1 ? '' : 's'}.` : 'No unused files to purge.', 'success');
  } catch (err) {
    showToast(`Cache purge failed: ${err.message}`, 'error');
  } finally {
    el.purgeCacheBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// SSE Live Connection + Auto-Reconnect + Fallback Polling
// ---------------------------------------------------------------------------

function setSseIndicator(mode) {
  state.sseState = mode;
  el.liveIndicator.dataset.state = mode;
  const label = el.liveIndicator.querySelector('.live-label');
  if (label) {
    label.textContent = mode === 'live' ? 'Live' : mode === 'polling' ? 'Polling' : 'Connecting';
  }
}

function startFallbackPolling() {
  if (pollTimer) return;
  setSseIndicator('polling');
  pollTimer = setInterval(fetchJobsSnapshot, 3000);
}

function stopFallbackPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function connectEvents() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {
      // ignore
    }
    eventSource = null;
  }

  if (typeof EventSource === 'undefined') {
    startFallbackPolling();
    return;
  }

  setSseIndicator(pollTimer ? 'polling' : 'connecting');
  const es = new EventSource('/api/events');
  eventSource = es;

  es.addEventListener('open', () => {
    reconnectAttempt = 0;
    stopFallbackPolling();
    setSseIndicator('live');
  });

  es.addEventListener('state', (evt) => {
    try {
      const payload = JSON.parse(evt.data);
      applyServerState(payload);
      stopFallbackPolling();
      setSseIndicator('live');
    } catch {
      // ignore malformed event payload
    }
  });

  es.addEventListener('error', () => {
    es.close();
    eventSource = null;
    startFallbackPolling();
    clearTimeout(reconnectTimer);
    const delay = Math.min(15000, 1500 * Math.pow(1.6, reconnectAttempt++));
    reconnectTimer = setTimeout(connectEvents, delay);
  });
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
  const saved = getStoredAccessToken();
  if (saved && !el.stremioTokenInput.value) el.stremioTokenInput.value = saved;
  updateStremioManifestUrl();
  openModal(el.stremioModal);
  setTimeout(() => el.stremioCopyManifestBtn.focus(), 60);
}

function handleStremioTokenInput() {
  const token = (el.stremioTokenInput.value || '').trim();
  try {
    if (token) localStorage.setItem('freakymagnets.accessToken', token);
    else localStorage.removeItem('freakymagnets.accessToken');
  } catch {
    // ignore storage failures
  }
  updateStremioManifestUrl();
}

// ---------------------------------------------------------------------------
// Paste Magnet Modal
// ---------------------------------------------------------------------------

function openMagnetModal() {
  el.magnetFormError.hidden = true;
  el.magnetForm.reset();
  openModal(el.magnetModal);
  setTimeout(() => el.magnetInput.focus(), 60);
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
    await fetchJobsSnapshot();
    showToast('Queue refreshed.', 'info');
  });
  el.purgeCacheBtn.addEventListener('click', purgeUnusedCache);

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
      if (job?.directUrl) copyText(absoluteUrl(job.directUrl), 'Direct link copied!');
      return;
    }
    const playBtn = evt.target.closest('[data-job-play]');
    if (playBtn) {
      openVideoPlayer(playBtn.dataset.jobPlay);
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
      updateStreamsSectionDOM();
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
    const copyLinkBtn = evt.target.closest('[data-stream-copy-link]');
    if (copyLinkBtn) {
      const job = state.jobs.find((j) => j.id === copyLinkBtn.dataset.streamCopyLink);
      if (job?.directUrl) copyText(absoluteUrl(job.directUrl), 'Direct link copied!');
      return;
    }
    const playBtn = evt.target.closest('[data-stream-play]');
    if (playBtn) {
      openVideoPlayer(playBtn.dataset.streamPlay);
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
      updateStreamsSectionDOM();
    }
  });

  // Video player events
  el.playerVideo.addEventListener('error', () => {
    if (el.playerModal.hidden) return;
    el.playerError.hidden = false;
  });

  const copyActivePlayerLink = () => {
    const job = state.jobs.find((j) => j.id === state.playerJobId);
    if (job?.directUrl) copyText(absoluteUrl(job.directUrl), 'Direct link copied — open in VLC/MPV!');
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

  // Escape closes topmost modal
  document.addEventListener('keydown', (evt) => {
    if (evt.key !== 'Escape') return;
    if (!el.confirmModal.hidden) return resolveConfirm(false);
    if (!el.playerModal.hidden) return closeModal(el.playerModal);
    if (!el.stremioModal.hidden) return closeModal(el.stremioModal);
    if (!el.magnetModal.hidden) return closeModal(el.magnetModal);
    if (!el.detailModal.hidden) return closeModal(el.detailModal);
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

async function init() {
  renderGenreChips();
  bindEvents();
  await Promise.allSettled([loadCatalog({ reset: true }), fetchJobsSnapshot()]);
  connectEvents();
}

init();
