// Freakymagnets video player controller.
// Custom chrome for direct media and HLS via hls.js 1.7.5 (vendored at
// /vendor/hls.min.js, Apache-2.0, loaded on demand when an HLS stream starts).

const PLAYER_PREFS_KEY = 'freakymagnets.player.prefs';
const HLS_SCRIPT_PATH = '/vendor/hls.min.js';
const SEEK_STEP_SECONDS = 5;
const VOLUME_STEP = 0.05;
const CONTROLS_HIDE_DELAY_MS = 2600;
const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2];

const HINT_DEFAULT = 'MKV / AC3 / DTS audio may play best in VLC or MPV via the copied direct link.';
const HINT_HLS = 'HLS stream · switch audio, subtitles and quality from the player controls.';

const ERROR_COPY = {
  direct: {
    title: 'Browser can’t decode this container or audio codec',
    body: 'MKV files or AC3/DTS/TrueHD audio tracks play reliably in VLC, MPV, or IINA using the direct link below.',
  },
  'hls-network': {
    title: 'HLS stream failed to load',
    body: 'The signed HLS link may have expired or the upstream provider is unreachable. Close and open the stream again to refresh the link.',
  },
  'hls-codec': {
    title: 'This stream isn’t playable in this browser',
    body: 'This stream only offers HEVC video, which this browser cannot decode. Try Safari or download it.',
  },
  'hls-media': {
    title: 'HLS playback failed',
    body: 'The browser could not decode this stream. Close and reopen the player, or download it instead.',
  },
  'hls-unsupported': {
    title: 'HLS playback is not supported in this browser',
    body: 'This browser has neither Media Source playback nor native HLS support. Try a current browser or download the file.',
  },
  'hls-unknown': {
    title: 'HLS playback failed',
    body: 'An unexpected error interrupted playback. Close and open the stream again to refresh the link.',
  },
};

const ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.4v13.2L19 12 8 5.4Z" fill="currentColor"/></svg>',
  pause:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor"/></svg>',
  replay:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5"/><path d="M4.5 4.5V9H9"/></svg>',
  volumeHigh:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" fill="currentColor" stroke="none"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/><path d="M18 6.5a7.6 7.6 0 0 1 0 11"/></svg>',
  volumeLow:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" fill="currentColor" stroke="none"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/></svg>',
  volumeMute:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" fill="currentColor" stroke="none"/><path d="m16 9.5 5 5M21 9.5l-5 5"/></svg>',
  pip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="6.5" height="4.5" rx="1" fill="currentColor" stroke="none"/></svg>',
  fullscreen:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
  exitFullscreen:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>',
  audio:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9.5v5h3.5L12 18V6L7.5 9.5H4Z" fill="currentColor" stroke="none"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6"/><path d="M18 6.5a7.6 7.6 0 0 1 0 11"/></svg>',
  subtitles:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M6.5 12.5h4M13 12.5h4.5M6.5 15.5h2.5M11.5 15.5h6"/></svg>',
  quality:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
};

const MENU_TITLES = {
  speed: 'Playback speed',
  audio: 'Audio track',
  subtitles: 'Subtitles',
  quality: 'Video quality',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(value) {
  const total = Math.max(0, Math.floor(Number(value) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function loadPrefs() {
  const prefs = { audio: null, subtitles: null, quality: 'auto', volume: 1, muted: false, speed: 1 };
  try {
    const raw = localStorage.getItem(PLAYER_PREFS_KEY);
    if (!raw) return prefs;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return prefs;
    if (parsed.audio && typeof parsed.audio === 'object') {
      prefs.audio = {
        name: typeof parsed.audio.name === 'string' ? parsed.audio.name : '',
        lang: typeof parsed.audio.lang === 'string' ? parsed.audio.lang : '',
      };
    }
    if (parsed.subtitles === 'off') {
      prefs.subtitles = 'off';
    } else if (parsed.subtitles && typeof parsed.subtitles === 'object') {
      prefs.subtitles = {
        name: typeof parsed.subtitles.name === 'string' ? parsed.subtitles.name : '',
        lang: typeof parsed.subtitles.lang === 'string' ? parsed.subtitles.lang : '',
      };
    }
    if (
      parsed.quality === 'auto' ||
      (typeof parsed.quality === 'number' && Number.isFinite(parsed.quality) && parsed.quality > 0)
    ) {
      prefs.quality = parsed.quality;
    }
    if (typeof parsed.volume === 'number' && Number.isFinite(parsed.volume)) {
      prefs.volume = Math.min(1, Math.max(0, parsed.volume));
    }
    if (typeof parsed.muted === 'boolean') prefs.muted = parsed.muted;
    if (typeof parsed.speed === 'number' && SPEED_OPTIONS.includes(parsed.speed)) prefs.speed = parsed.speed;
  } catch {
    // storage unavailable or malformed — use defaults
  }
  return prefs;
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // storage unavailable — preferences last for this session only
  }
}

let hlsScriptPromise = null;

function loadHlsScript() {
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsScriptPromise) return hlsScriptPromise;
  hlsScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = HLS_SCRIPT_PATH;
    script.async = true;
    script.onload = () => {
      if (window.Hls) {
        resolve(window.Hls);
        return;
      }
      hlsScriptPromise = null;
      script.remove();
      reject(new Error('hls.js did not expose window.Hls'));
    };
    script.onerror = () => {
      hlsScriptPromise = null;
      script.remove();
      reject(new Error('Could not load hls.js'));
    };
    document.head.appendChild(script);
  });
  return hlsScriptPromise;
}

function hasMediaSourceSupport() {
  return typeof window.MediaSource !== 'undefined' || typeof window.ManagedMediaSource !== 'undefined';
}

export function canPlayHlsStreams() {
  if (window.Hls) {
    if (typeof window.Hls.isSupported === 'function' && window.Hls.isSupported()) return true;
  } else if (hasMediaSourceSupport()) {
    return true;
  }
  const video = document.getElementById('playerVideo') || document.createElement('video');
  return Boolean(typeof video.canPlayType === 'function' && video.canPlayType('application/vnd.apple.mpegurl'));
}

export function createPlayer({ video, stage, errorEl, errorTitleEl, errorBodyEl, hintEl }) {
  const modalEl = stage.closest('.modal-backdrop');

  const root = document.createElement('div');
  root.className = 'fp-root';
  root.id = 'fpRoot';
  root.dataset.state = 'idle';
  root.innerHTML = `
    <div class="fp-center">
      <div class="fp-spinner" aria-hidden="true" hidden></div>
      <button type="button" class="fp-big-play" aria-label="Play" hidden></button>
    </div>
    <div class="fp-controls">
      <div class="fp-progress" role="slider" tabindex="0" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-valuetext="0:00 of --:--">
        <div class="fp-progress-track">
          <div class="fp-progress-buffered"></div>
          <div class="fp-progress-played"></div>
        </div>
        <div class="fp-progress-thumb" aria-hidden="true"></div>
        <div class="fp-hover-preview" hidden><span class="fp-hover-time">0:00</span></div>
      </div>
      <div class="fp-bar">
        <div class="fp-bar-left">
          <button type="button" class="fp-btn fp-play-btn" aria-label="Play"></button>
          <div class="fp-volume">
            <button type="button" class="fp-btn fp-mute-btn" aria-label="Mute"></button>
            <input type="range" class="fp-volume-slider" min="0" max="1" step="0.05" value="1" aria-label="Volume" />
          </div>
          <span class="fp-time" aria-hidden="true">
            <span class="fp-time-current">0:00</span>
            <span class="fp-time-sep">/</span>
            <span class="fp-time-total">--:--</span>
          </span>
        </div>
        <div class="fp-bar-right">
          <div class="fp-menu" data-fp-menu="speed">
            <button type="button" class="fp-chip fp-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="Playback speed">
              <span class="fp-chip-label">1×</span>
            </button>
            <div class="fp-menu-pop" role="menu" aria-label="Playback speed" hidden></div>
          </div>
          <div class="fp-menu" data-fp-menu="audio" hidden>
            <button type="button" class="fp-chip fp-menu-btn" data-player-menu="audio" aria-haspopup="menu" aria-expanded="false" aria-label="Audio tracks">
              <span class="fp-chip-icon" aria-hidden="true"></span>
              <span class="fp-chip-label">Audio</span>
            </button>
            <div class="fp-menu-pop" role="menu" aria-label="Audio tracks" hidden></div>
          </div>
          <div class="fp-menu" data-fp-menu="subtitles" hidden>
            <button type="button" class="fp-chip fp-menu-btn" data-player-menu="subtitles" aria-haspopup="menu" aria-expanded="false" aria-label="Subtitles">
              <span class="fp-chip-icon" aria-hidden="true"></span>
              <span class="fp-chip-label">Subtitles</span>
            </button>
            <div class="fp-menu-pop" role="menu" aria-label="Subtitles" hidden></div>
          </div>
          <div class="fp-menu" data-fp-menu="quality" hidden>
            <button type="button" class="fp-chip fp-menu-btn" data-player-menu="quality" aria-haspopup="menu" aria-expanded="false" aria-label="Video quality">
              <span class="fp-chip-icon" aria-hidden="true"></span>
              <span class="fp-chip-label">Quality</span>
            </button>
            <div class="fp-menu-pop" role="menu" aria-label="Video quality" hidden></div>
          </div>
          <button type="button" class="fp-btn fp-pip-btn" aria-label="Picture in picture" hidden></button>
          <button type="button" class="fp-btn fp-fs-btn" aria-label="Enter fullscreen"></button>
        </div>
      </div>
    </div>
  `;
  stage.appendChild(root);

  const $ = (selector) => root.querySelector(selector);
  const bigPlay = $('.fp-big-play');
  const spinner = $('.fp-spinner');
  const controls = $('.fp-controls');
  const progressEl = $('.fp-progress');
  const bufferedEl = $('.fp-progress-buffered');
  const playedEl = $('.fp-progress-played');
  const thumbEl = $('.fp-progress-thumb');
  const hoverPreview = $('.fp-hover-preview');
  const hoverTime = $('.fp-hover-time');
  const playBtn = $('.fp-play-btn');
  const muteBtn = $('.fp-mute-btn');
  const volumeSlider = $('.fp-volume-slider');
  const timeCurrent = $('.fp-time-current');
  const timeTotal = $('.fp-time-total');
  const pipBtn = $('.fp-pip-btn');
  const fsBtn = $('.fp-fs-btn');

  const menus = {};
  root.querySelectorAll('.fp-menu').forEach((wrap) => {
    menus[wrap.dataset.fpMenu] = {
      name: wrap.dataset.fpMenu,
      wrap,
      btn: wrap.querySelector('.fp-menu-btn'),
      label: wrap.querySelector('.fp-chip-label'),
      icon: wrap.querySelector('.fp-chip-icon'),
      pop: wrap.querySelector('.fp-menu-pop'),
    };
  });
  if (menus.audio?.icon) menus.audio.icon.innerHTML = ICONS.audio;
  if (menus.subtitles?.icon) menus.subtitles.icon.innerHTML = ICONS.subtitles;
  if (menus.quality?.icon) menus.quality.icon.innerHTML = ICONS.quality;

  const state = {
    kind: 'idle',
    hls: null,
    loadToken: 0,
    retries: { network: 0, media: 0 },
    prefs: loadPrefs(),
    lastVolume: 0.8,
    lastSubtitleIndex: -1,
    dragging: false,
    dragRatio: 0,
    buffering: false,
    hideTimer: null,
    rafId: 0,
  };

  function isOpen() {
    return Boolean(modalEl && !modalEl.hidden);
  }

  function persistPrefs() {
    savePrefs(state.prefs);
  }

  function canNativeHlsPlayback() {
    return Boolean(
      typeof video.canPlayType === 'function' && video.canPlayType('application/vnd.apple.mpegurl')
    );
  }

  function setHint(text) {
    if (hintEl) hintEl.textContent = text;
  }

  function clearError() {
    errorEl.hidden = true;
    root.classList.remove('is-error');
  }

  function showError(key = 'direct') {
    const copy = ERROR_COPY[key] || ERROR_COPY.direct;
    if (errorTitleEl) errorTitleEl.textContent = copy.title;
    if (errorBodyEl) errorBodyEl.textContent = copy.body;
    errorEl.hidden = false;
    root.classList.add('is-error');
    closeAllMenus();
    clearTimeout(state.hideTimer);
    setBuffering(false);
    syncPlayUi();
  }

  function failPlayback(key) {
    showError(key);
    teardown();
  }

  function syncPlayUi() {
    const active = state.kind !== 'idle' && errorEl.hidden;
    const ended = Boolean(video.ended);
    const paused = video.paused || ended;
    const showBigPlay = active && state.kind !== 'pending' && paused;
    bigPlay.hidden = !showBigPlay;
    bigPlay.innerHTML = ended ? ICONS.replay : ICONS.play;
    bigPlay.setAttribute('aria-label', ended ? 'Replay' : 'Play');
    playBtn.innerHTML = ended ? ICONS.replay : paused ? ICONS.play : ICONS.pause;
    playBtn.setAttribute('aria-label', ended ? 'Replay' : paused ? 'Play' : 'Pause');
    root.classList.toggle('is-playing', active && !paused);
    root.classList.toggle('is-paused', !active || paused);
  }

  function setBuffering(value) {
    const next = Boolean(value) && state.kind !== 'idle' && errorEl.hidden;
    if (state.buffering === next) return;
    state.buffering = next;
    spinner.hidden = !next;
    root.classList.toggle('is-buffering', next);
  }

  function getDuration() {
    const duration = Number(video.duration);
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  function updateProgressUi() {
    const duration = getDuration();
    const current = state.dragging
      ? state.dragRatio * duration
      : Math.min(Number(video.currentTime) || 0, duration || 0);
    const ratio = state.dragging ? state.dragRatio : duration > 0 ? current / duration : 0;
    const pct = `${(ratio * 100).toFixed(2)}%`;
    playedEl.style.width = pct;
    thumbEl.style.left = pct;
    let bufferedEnd = 0;
    try {
      for (let i = 0; i < video.buffered.length; i += 1) {
        bufferedEnd = Math.max(bufferedEnd, video.buffered.end(i));
      }
    } catch {
      // ignore buffered inspection failures
    }
    const bufferedRatio = duration > 0 ? Math.min(bufferedEnd / duration, 1) : 0;
    bufferedEl.style.width = `${(bufferedRatio * 100).toFixed(2)}%`;
    timeCurrent.textContent = formatTime(current);
    timeTotal.textContent = duration > 0 ? formatTime(duration) : '--:--';
    progressEl.setAttribute('aria-valuenow', duration > 0 ? String(Math.round(ratio * 100)) : '0');
    progressEl.setAttribute(
      'aria-valuetext',
      `${formatTime(current)} of ${duration > 0 ? formatTime(duration) : '--:--'}`
    );
    progressEl.classList.toggle('is-scrubbable', duration > 0);
  }

  function resetTimelineUi() {
    state.dragging = false;
    state.dragRatio = 0;
    progressEl.classList.remove('is-dragging');
    root.classList.remove('is-seeking');
    playedEl.style.width = '0%';
    bufferedEl.style.width = '0%';
    thumbEl.style.left = '0%';
    timeCurrent.textContent = '0:00';
    timeTotal.textContent = '--:--';
    progressEl.setAttribute('aria-valuenow', '0');
    progressEl.setAttribute('aria-valuetext', '0:00 of --:--');
    hoverPreview.hidden = true;
  }

  function startRaf() {
    if (state.rafId) return;
    const tick = () => {
      updateProgressUi();
      if (!video.paused && !video.ended) {
        state.rafId = requestAnimationFrame(tick);
      } else {
        state.rafId = 0;
      }
    };
    state.rafId = requestAnimationFrame(tick);
  }

  function stopRaf() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    updateProgressUi();
  }

  function anyMenuOpen() {
    return Object.values(menus).some((menu) => !menu.wrap.hidden && !menu.pop.hidden);
  }

  function showControls() {
    root.classList.remove('is-idle');
    stage.classList.remove('fp-idle');
    clearTimeout(state.hideTimer);
    if (
      state.kind !== 'idle' &&
      errorEl.hidden &&
      !video.paused &&
      !video.ended &&
      !anyMenuOpen()
    ) {
      state.hideTimer = setTimeout(() => {
        if (video.paused || video.ended || !errorEl.hidden || anyMenuOpen()) return;
        root.classList.add('is-idle');
        stage.classList.add('fp-idle');
      }, CONTROLS_HIDE_DELAY_MS);
    }
  }

  function openMenu(menu) {
    if (!menu || menu.wrap.hidden) return;
    clearTimeout(state.hideTimer);
    root.classList.remove('is-idle');
    stage.classList.remove('fp-idle');
    for (const other of Object.values(menus)) {
      if (other !== menu) closeMenu(other);
    }
    menu.pop.hidden = false;
    menu.btn.setAttribute('aria-expanded', 'true');
    const items = Array.from(menu.pop.querySelectorAll('.fp-menu-item'));
    const active = items.find((item) => item.getAttribute('aria-checked') === 'true') || items[0];
    if (active) {
      try {
        active.focus({ preventScroll: true });
      } catch {
        active.focus();
      }
    }
  }

  function closeMenu(menu, { restoreFocus = false } = {}) {
    if (!menu) return;
    menu.pop.hidden = true;
    menu.btn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) {
      try {
        menu.btn.focus();
      } catch {
        // ignore
      }
    }
  }

  function closeAllMenus(options = {}) {
    for (const menu of Object.values(menus)) {
      if (!menu.pop.hidden) closeMenu(menu, options);
    }
  }

  function toggleMenu(menu) {
    if (!menu || menu.wrap.hidden) return;
    if (menu.pop.hidden) openMenu(menu);
    else {
      closeMenu(menu);
      showControls();
    }
  }

  function renderMenu(menu, items, activeValue, options = {}) {
    if (!menu) return;
    const focusedValue = menu.pop.contains(document.activeElement)
      ? document.activeElement.dataset.fpValue ?? null
      : null;
    const hasItems = items.length > 0;
    menu.wrap.hidden = !hasItems;
    if (options.buttonLabel !== undefined && menu.label) menu.label.textContent = options.buttonLabel;
    if (options.ariaLabel) menu.btn.setAttribute('aria-label', options.ariaLabel);
    if (!hasItems) {
      closeMenu(menu);
      menu.pop.innerHTML = '';
      return;
    }
    const title = MENU_TITLES[menu.name] || '';
    menu.pop.innerHTML =
      `<div class="fp-menu-title" aria-hidden="true">${escapeHtml(title)}</div>` +
      items
        .map((item) => {
          const checked = item.value === activeValue;
          return `<button type="button" class="fp-menu-item${checked ? ' is-active' : ''}" role="menuitemradio" aria-checked="${checked}" data-fp-value="${item.value}"><span class="fp-menu-item-label">${escapeHtml(item.label)}</span><span class="fp-menu-check" aria-hidden="true">${checked ? ICONS.check : ''}</span></button>`;
        })
        .join('');
    if (focusedValue !== null) {
      const nextFocus = Array.from(menu.pop.querySelectorAll('.fp-menu-item')).find(
        (node) => node.dataset.fpValue === focusedValue
      );
      if (nextFocus) {
        try {
          nextFocus.focus({ preventScroll: true });
        } catch {
          nextFocus.focus();
        }
      }
    }
  }

  function formatAudioTrackLabel(track, index) {
    const name = String(track?.name || '').trim();
    const lang = String(track?.lang || '').trim();
    let label = name || lang || `Audio ${index + 1}`;
    const channels = String(track?.channels ?? track?.attrs?.CHANNELS ?? '');
    if ((channels === '6' || channels === '6.0' || channels === '5.1') && !/5\.1|6\s*ch/i.test(label)) {
      label += ' · 5.1';
    }
    return label;
  }

  function formatSubtitleTrackLabel(track, index) {
    let label = String(track?.name || track?.lang || '').trim() || `Subtitle ${index + 1}`;
    if (track?.forced === true && !/forced/i.test(label)) label += ' (forced)';
    return label;
  }

  function getPlayableLevelOptions(hls) {
    const levels = Array.isArray(hls?.levels) ? hls.levels : [];
    const byHeight = new Map();
    levels.forEach((level, index) => {
      const height = Number(level?.height) || 0;
      const bitrate = Number(level?.bitrate) || 0;
      const key = height > 0 ? `h${height}` : `l${Number(level?.width) || 0}x${height}`;
      const existing = byHeight.get(key);
      if (!existing || bitrate > existing.bitrate) {
        byHeight.set(key, { index, height, width: Number(level?.width) || 0, bitrate });
      }
    });
    return Array.from(byHeight.values()).sort((a, b) => a.height - b.height || a.bitrate - b.bitrate);
  }

  function formatLevelHeight(level) {
    if (!level) return '';
    const height = Number(level.height) || 0;
    if (height > 0) return `${height}p`;
    const width = Number(level.width) || 0;
    if (width > 0) return `${width}×${Number(level.height) || '?'}`;
    return '';
  }

  function getActiveLevelIndex(hls) {
    if (!hls) return -1;
    if (typeof hls.currentLevel === 'number' && hls.currentLevel >= 0) return hls.currentLevel;
    if (typeof hls.loadLevel === 'number' && hls.loadLevel >= 0) return hls.loadLevel;
    return -1;
  }

  function rebuildSpeedMenu() {
    const active = SPEED_OPTIONS.includes(video.playbackRate) ? video.playbackRate : 1;
    const items = SPEED_OPTIONS.map((speed) => ({ value: speed, label: `${speed}×` }));
    renderMenu(menus.speed, items, active, {
      buttonLabel: `${active}×`,
      ariaLabel: `Playback speed: ${active}×`,
    });
  }

  function rebuildAudioMenu(hls) {
    if (!hls || state.hls !== hls || state.kind !== 'hls') return;
    const tracks = Array.isArray(hls.audioTracks) ? hls.audioTracks : [];
    if (tracks.length === 0) {
      renderMenu(menus.audio, [], -1);
      return;
    }
    const active =
      Number.isInteger(hls.audioTrack) && hls.audioTrack >= 0
        ? hls.audioTrack
        : Math.max(0, tracks.findIndex((track) => track.default === true));
    const items = tracks.map((track, index) => ({ value: index, label: formatAudioTrackLabel(track, index) }));
    renderMenu(menus.audio, items, active, {
      buttonLabel: 'Audio',
      ariaLabel: `Audio track: ${items[active]?.label || 'Audio'}`,
    });
  }

  function rebuildSubtitleMenu(hls) {
    if (!hls || state.hls !== hls || state.kind !== 'hls') return;
    const tracks = Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks : [];
    if (tracks.length === 0) {
      renderMenu(menus.subtitles, [], -1);
      return;
    }
    const active = Number.isInteger(hls.subtitleTrack) ? hls.subtitleTrack : -1;
    const items = [
      { value: -1, label: 'Off' },
      ...tracks.map((track, index) => ({ value: index, label: formatSubtitleTrackLabel(track, index) })),
    ];
    const activeLabel = active === -1 ? 'Off' : items[active + 1]?.label || 'Off';
    renderMenu(menus.subtitles, items, active, {
      buttonLabel: 'Subtitles',
      ariaLabel: `Subtitles: ${activeLabel}`,
    });
  }

  function rebuildQualityMenu(hls) {
    if (!hls || state.hls !== hls || state.kind !== 'hls') return;
    const levels = Array.isArray(hls.levels) ? hls.levels : [];
    if (levels.length <= 1) {
      renderMenu(menus.quality, [], -1);
      return;
    }
    const options = getPlayableLevelOptions(hls);
    const autoEnabled = hls.autoLevelEnabled !== false;
    const activeLevelIndex = getActiveLevelIndex(hls);
    const activeHeight = formatLevelHeight(levels[activeLevelIndex]);
    const activeValue = autoEnabled
      ? -1
      : typeof hls.manualLevel === 'number' && hls.manualLevel >= 0
        ? hls.manualLevel
        : activeLevelIndex;
    const items = [
      { value: -1, label: activeHeight ? `Auto (${activeHeight})` : 'Auto' },
      ...options.map((option) => {
        const level = levels[option.index];
        const heightLabel = formatLevelHeight(level) || `Level ${option.index + 1}`;
        const bitrateLabel = option.bitrate > 0 ? ` · ${(option.bitrate / 1e6).toFixed(1)} Mbps` : '';
        return { value: option.index, label: `${heightLabel}${bitrateLabel}` };
      }),
    ];
    const activeLabel = autoEnabled
      ? activeHeight
        ? `Auto (${activeHeight})`
        : 'Auto'
      : formatLevelHeight(levels[activeValue]) || formatLevelHeight(levels[activeLevelIndex]) || 'Manual';
    renderMenu(menus.quality, items, activeValue, {
      buttonLabel: activeLabel,
      ariaLabel: `Video quality: ${activeLabel}`,
    });
  }

  function rebuildHlsMenus(hls) {
    rebuildAudioMenu(hls);
    rebuildSubtitleMenu(hls);
    rebuildQualityMenu(hls);
  }

  function applyDefaultAudio(hls) {
    const tracks = Array.isArray(hls.audioTracks) ? hls.audioTracks : [];
    if (tracks.length === 0) return;
    const pref = state.prefs.audio;
    let target = -1;
    if (pref && (pref.name || pref.lang)) {
      target = tracks.findIndex(
        (track) => String(track.name || '') === pref.name && String(track.lang || '') === pref.lang
      );
      if (target === -1 && pref.lang) {
        const matches = tracks
          .map((track, index) => ({ track, index }))
          .filter(({ track }) => String(track.lang || '').toLowerCase() === pref.lang.toLowerCase());
        if (matches.length > 0) {
          matches.sort((a, b) => {
            const defaultDiff = Number(Boolean(b.track.default)) - Number(Boolean(a.track.default));
            if (defaultDiff !== 0) return defaultDiff;
            return (Number(b.track.channels) || 0) - (Number(a.track.channels) || 0);
          });
          target = matches[0].index;
        }
      }
    }
    if (target === -1) target = tracks.findIndex((track) => track.default === true);
    if (target === -1) {
      const languages = (
        Array.isArray(navigator.languages) && navigator.languages.length ? navigator.languages : [navigator.language]
      )
        .filter(Boolean)
        .map((lang) => String(lang).toLowerCase().split('-')[0]);
      for (const lang of languages) {
        target = tracks.findIndex((track) => String(track.lang || '').toLowerCase().split('-')[0] === lang);
        if (target !== -1) break;
      }
    }
    if (target === -1) target = 0;
    if (hls.audioTrack !== target) hls.audioTrack = target;
  }

  function applyDefaultSubtitles(hls) {
    const tracks = Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks : [];
    const pref = state.prefs.subtitles;
    if (pref === 'off') {
      hls.subtitleDisplay = true;
      hls.subtitleTrack = -1;
      return;
    }
    if (tracks.length === 0) return;
    if (pref && typeof pref === 'object' && (pref.name || pref.lang)) {
      let target = tracks.findIndex(
        (track) => String(track.name || '') === pref.name && String(track.lang || '') === pref.lang
      );
      if (target === -1 && pref.lang) {
        target = tracks.findIndex((track) => String(track.lang || '').toLowerCase() === pref.lang.toLowerCase());
      }
      if (target !== -1) {
        hls.subtitleDisplay = true;
        if (hls.subtitleTrack !== target) hls.subtitleTrack = target;
        return;
      }
    }
    const defaultIndex = tracks.findIndex((track) => track.default === true);
    if (defaultIndex !== -1) {
      hls.subtitleDisplay = true;
      if (hls.subtitleTrack === -1) hls.subtitleTrack = defaultIndex;
    } else if (hls.subtitleTrack !== -1) {
      hls.subtitleTrack = -1;
    }
  }

  function applyDefaultQuality(hls) {
    const pref = state.prefs.quality;
    if (typeof pref === 'number' && pref > 0) {
      const options = getPlayableLevelOptions(hls);
      const match = options.find((option) => option.height === pref);
      if (match) {
        if (hls.manualLevel !== match.index) hls.currentLevel = match.index;
        return;
      }
    }
    if (typeof hls.manualLevel === 'number' && hls.manualLevel !== -1) hls.currentLevel = -1;
  }

  function applyHlsDefaults(hls) {
    applyDefaultAudio(hls);
    applyDefaultSubtitles(hls);
    applyDefaultQuality(hls);
    rebuildHlsMenus(hls);
  }

  function selectAudio(value) {
    const index = Number(value);
    if (!Number.isInteger(index)) return;
    if (state.kind === 'hls' && state.hls) {
      const hls = state.hls;
      const track = Array.isArray(hls.audioTracks) ? hls.audioTracks[index] : null;
      if (!track) return;
      state.prefs.audio = { name: String(track.name || ''), lang: String(track.lang || '') };
      persistPrefs();
      if (hls.audioTrack !== index) hls.audioTrack = index;
      rebuildAudioMenu(hls);
    } else if (state.kind === 'native-hls') {
      const tracks = getNativeAudioTracks();
      const track = tracks[index];
      if (!track) return;
      tracks.forEach((item, i) => {
        item.enabled = i === index;
      });
      state.prefs.audio = { name: String(track.label || ''), lang: String(track.language || '') };
      persistPrefs();
      rebuildNativeMenus();
    }
  }

  function selectSubtitles(value) {
    const index = Number(value);
    if (!Number.isInteger(index)) return;
    if (state.kind === 'hls' && state.hls) {
      const hls = state.hls;
      if (index === -1) {
        state.prefs.subtitles = 'off';
        hls.subtitleDisplay = true;
        if (hls.subtitleTrack !== -1) hls.subtitleTrack = -1;
      } else {
        const track = Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks[index] : null;
        if (!track) return;
        state.lastSubtitleIndex = index;
        state.prefs.subtitles = { name: String(track.name || ''), lang: String(track.lang || '') };
        hls.subtitleDisplay = true;
        if (hls.subtitleTrack !== index) hls.subtitleTrack = index;
      }
      persistPrefs();
      rebuildSubtitleMenu(hls);
    } else if (state.kind === 'native-hls') {
      const tracks = getNativeSubtitleTracks();
      if (index === -1) {
        tracks.forEach((track) => {
          track.mode = 'disabled';
        });
        state.prefs.subtitles = 'off';
      } else {
        const track = tracks[index];
        if (!track) return;
        state.lastSubtitleIndex = index;
        tracks.forEach((item, i) => {
          item.mode = i === index ? 'showing' : 'disabled';
        });
        state.prefs.subtitles = { name: String(track.label || ''), lang: String(track.language || '') };
      }
      persistPrefs();
      rebuildNativeMenus();
    }
  }

  function selectQuality(value) {
    const index = Number(value);
    if (!Number.isInteger(index)) return;
    const hls = state.hls;
    if (state.kind !== 'hls' || !hls) return;
    if (index === -1) {
      state.prefs.quality = 'auto';
      hls.currentLevel = -1;
    } else {
      const level = Array.isArray(hls.levels) ? hls.levels[index] : null;
      if (!level) return;
      const height = Number(level.height);
      if (height > 0) state.prefs.quality = height;
      hls.currentLevel = index;
    }
    persistPrefs();
    rebuildQualityMenu(hls);
  }

  function selectSpeed(value) {
    const speed = Number(value);
    if (!SPEED_OPTIONS.includes(speed)) return;
    video.playbackRate = speed;
    state.prefs.speed = speed;
    persistPrefs();
    rebuildSpeedMenu();
  }

  function toggleCaptions() {
    if (state.kind === 'hls' && state.hls) {
      const tracks = Array.isArray(state.hls.subtitleTracks) ? state.hls.subtitleTracks : [];
      if (tracks.length === 0) return;
      const current = state.hls.subtitleTrack;
      if (current >= 0) {
        state.lastSubtitleIndex = current;
        selectSubtitles(-1);
        return;
      }
      const defaultIndex = tracks.findIndex((track) => track.default === true);
      const fallback =
        Number.isInteger(state.lastSubtitleIndex) && state.lastSubtitleIndex < tracks.length
          ? state.lastSubtitleIndex
          : defaultIndex !== -1
            ? defaultIndex
            : 0;
      selectSubtitles(fallback);
    } else if (state.kind === 'native-hls') {
      const tracks = getNativeSubtitleTracks();
      if (tracks.length === 0) return;
      const current = tracks.findIndex((track) => track.mode === 'showing');
      if (current >= 0) {
        state.lastSubtitleIndex = current;
        selectSubtitles(-1);
        return;
      }
      const fallback =
        Number.isInteger(state.lastSubtitleIndex) && state.lastSubtitleIndex < tracks.length
          ? state.lastSubtitleIndex
          : 0;
      selectSubtitles(fallback);
    }
  }

  function getNativeAudioTracks() {
    const list = video.audioTracks;
    return list ? Array.from(list) : [];
  }

  function getNativeSubtitleTracks() {
    const list = video.textTracks;
    if (!list) return [];
    return Array.from(list).filter((track) => track.kind === 'subtitles' || track.kind === 'captions');
  }

  function rebuildNativeMenus() {
    if (state.kind !== 'native-hls') return;
    const audioTracks = getNativeAudioTracks();
    if (audioTracks.length === 0) {
      renderMenu(menus.audio, [], -1);
    } else {
      const active = Math.max(
        0,
        audioTracks.findIndex((track) => track.enabled)
      );
      const items = audioTracks.map((track, index) => ({
        value: index,
        label: String(track.label || track.language || `Audio ${index + 1}`),
      }));
      renderMenu(menus.audio, items, active, {
        buttonLabel: 'Audio',
        ariaLabel: `Audio track: ${items[active]?.label || 'Audio'}`,
      });
    }
    const subtitleTracks = getNativeSubtitleTracks();
    if (subtitleTracks.length === 0) {
      renderMenu(menus.subtitles, [], -1);
    } else {
      const active = subtitleTracks.findIndex((track) => track.mode === 'showing');
      const items = [
        { value: -1, label: 'Off' },
        ...subtitleTracks.map((track, index) => ({
          value: index,
          label: String(track.label || track.language || `Subtitle ${index + 1}`),
        })),
      ];
      renderMenu(menus.subtitles, items, active, {
        buttonLabel: 'Subtitles',
        ariaLabel: `Subtitles: ${active === -1 ? 'Off' : items[active + 1]?.label || 'Off'}`,
      });
    }
    renderMenu(menus.quality, [], -1);
  }

  function applyNativeDefaults() {
    if (state.kind !== 'native-hls') return;
    const audioTracks = getNativeAudioTracks();
    const audioPref = state.prefs.audio;
    if (audioTracks.length > 0 && audioPref) {
      let index = audioTracks.findIndex(
        (track) =>
          String(track.label || '') === audioPref.name && String(track.language || '') === audioPref.lang
      );
      if (index === -1 && audioPref.lang) {
        index = audioTracks.findIndex(
          (track) => String(track.language || '').toLowerCase() === audioPref.lang.toLowerCase()
        );
      }
      if (index !== -1) {
        audioTracks.forEach((track, i) => {
          track.enabled = i === index;
        });
      }
    }

    const subtitleTracks = getNativeSubtitleTracks();
    const subPref = state.prefs.subtitles;
    if (subtitleTracks.length > 0) {
      if (subPref === 'off') {
        subtitleTracks.forEach((track) => {
          track.mode = 'disabled';
        });
      } else if (subPref && typeof subPref === 'object') {
        let index = subtitleTracks.findIndex(
          (track) =>
            String(track.label || '') === subPref.name && String(track.language || '') === subPref.lang
        );
        if (index === -1 && subPref.lang) {
          index = subtitleTracks.findIndex(
            (track) => String(track.language || '').toLowerCase() === subPref.lang.toLowerCase()
          );
        }
        if (index !== -1) {
          subtitleTracks.forEach((track, i) => {
            track.mode = i === index ? 'showing' : 'disabled';
          });
        }
      }
    }
  }

  function handleHlsError(hls, data) {
    if (state.hls !== hls) return;
    if (!data || !data.fatal) return;
    const Hls = window.Hls;
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      if (
        data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
        data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT
      ) {
        failPlayback('hls-network');
        return;
      }
      if (state.retries.network < 1) {
        state.retries.network += 1;
        hls.startLoad();
        return;
      }
      failPlayback('hls-network');
      return;
    }
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      if (data.details === Hls.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR) {
        failPlayback('hls-codec');
        return;
      }
      if (state.retries.media < 2) {
        state.retries.media += 1;
        hls.recoverMediaError();
        return;
      }
      failPlayback('hls-media');
      return;
    }
    failPlayback('hls-unknown');
  }

  function scheduleSubtitlePrefReassert(hls) {
    const pref = state.prefs.subtitles;
    if (!pref) return;
    queueMicrotask(() => {
      if (state.hls !== hls || state.kind !== 'hls' || state.prefs.subtitles !== pref) return;
      applyDefaultSubtitles(hls);
      rebuildSubtitleMenu(hls);
    });
  }

  function wireHlsEvents(hls) {
    const Hls = window.Hls;
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      if (state.hls !== hls) return;
      applyHlsDefaults(hls);
      scheduleSubtitlePrefReassert(hls);
    });
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
      if (state.hls !== hls) return;
      applyDefaultAudio(hls);
      rebuildAudioMenu(hls);
    });
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
      if (state.hls !== hls) return;
      applyDefaultSubtitles(hls);
      rebuildSubtitleMenu(hls);
      scheduleSubtitlePrefReassert(hls);
    });
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => {
      if (state.hls !== hls) return;
      rebuildAudioMenu(hls);
    });
    hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, () => {
      if (state.hls !== hls) return;
      rebuildSubtitleMenu(hls);
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, () => {
      if (state.hls !== hls) return;
      rebuildQualityMenu(hls);
    });
    hls.on(Hls.Events.ERROR, (_evt, data) => handleHlsError(hls, data));
  }

  function hideTrackMenus() {
    for (const name of ['audio', 'subtitles', 'quality']) {
      const menu = menus[name];
      if (!menu) continue;
      closeMenu(menu);
      menu.wrap.hidden = true;
      menu.pop.innerHTML = '';
    }
  }

  function teardown() {
    const hls = state.hls;
    state.hls = null;
    if (hls) {
      try {
        hls.destroy();
      } catch {
        // ignore teardown errors
      }
    }
    state.kind = 'idle';
    state.retries = { network: 0, media: 0 };
    state.dragging = false;
    progressEl.classList.remove('is-dragging');
    root.classList.remove('is-playing', 'is-idle', 'is-seeking');
    root.dataset.state = 'idle';
    stage.classList.remove('fp-idle');
    clearTimeout(state.hideTimer);
    closeAllMenus();
    hideTrackMenus();
    hoverPreview.hidden = true;
    setBuffering(false);
    stopRaf();
    syncPlayUi();
  }

  function resetVideoElement() {
    try {
      video.pause();
    } catch {
      // ignore
    }
    video.removeAttribute('src');
    video.load();
  }

  function applyVideoPrefs() {
    const volume = Number.isFinite(state.prefs.volume) ? Math.min(1, Math.max(0, state.prefs.volume)) : 1;
    video.volume = volume;
    video.muted = Boolean(state.prefs.muted);
    video.playbackRate = SPEED_OPTIONS.includes(state.prefs.speed) ? state.prefs.speed : 1;
    if (video.volume > 0) state.lastVolume = video.volume;
    syncVolumeUi();
    rebuildSpeedMenu();
  }

  function close() {
    state.loadToken += 1;
    teardown();
    resetVideoElement();
    clearError();
    setHint(HINT_DEFAULT);
    resetTimelineUi();
    syncPlayUi();
  }

  function playDirect(url) {
    state.loadToken += 1;
    teardown();
    clearError();
    resetVideoElement();
    applyVideoPrefs();
    state.kind = 'direct';
    root.dataset.state = 'direct';
    setHint(HINT_DEFAULT);
    hideTrackMenus();
    rebuildSpeedMenu();
    resetTimelineUi();
    setBuffering(true);
    video.src = url;
    video.load();
    updateProgressUi();
    syncPlayUi();
    showControls();
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        setBuffering(false);
        syncPlayUi();
        showControls();
      });
    }
  }

  function startNativeHls(url, token) {
    if (token !== state.loadToken) return;
    state.kind = 'native-hls';
    root.dataset.state = 'native-hls';
    setHint(HINT_HLS);
    hideTrackMenus();
    video.src = url;
    applyNativeDefaults();
    rebuildNativeMenus();
    syncPlayUi();
    showControls();
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        setBuffering(false);
        syncPlayUi();
        showControls();
      });
    }
  }

  function startHls(Hls, url, token) {
    if (token !== state.loadToken) return;
    const supported = Boolean(Hls && typeof Hls.isSupported === 'function' && Hls.isSupported());
    if (!supported) {
      if (canNativeHlsPlayback()) {
        startNativeHls(url, token);
        return;
      }
      showError('hls-unsupported');
      teardown();
      return;
    }
    state.kind = 'hls';
    root.dataset.state = 'hls';
    state.retries = { network: 0, media: 0 };
    const hls = new Hls({
      enableWorker: true,
      startLevel: -1,
      capLevelToPlayerSize: true,
      backBufferLength: 90,
    });
    state.hls = hls;
    wireHlsEvents(hls);
    hls.attachMedia(video);
    hls.loadSource(url);
    syncPlayUi();
    showControls();
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {
        setBuffering(false);
        syncPlayUi();
        showControls();
      });
    }
  }

  function playHls(url) {
    const token = ++state.loadToken;
    teardown();
    clearError();
    resetVideoElement();
    applyVideoPrefs();
    state.kind = 'pending';
    root.dataset.state = 'pending';
    setHint(HINT_HLS);
    hideTrackMenus();
    rebuildSpeedMenu();
    resetTimelineUi();
    setBuffering(true);
    syncPlayUi();
    showControls();
    if (window.Hls) {
      startHls(window.Hls, url, token);
      return;
    }
    loadHlsScript()
      .then((Hls) => {
        if (token === state.loadToken) startHls(Hls, url, token);
      })
      .catch(() => {
        if (token !== state.loadToken) return;
        if (canNativeHlsPlayback()) startNativeHls(url, token);
        else {
          showError('hls-unsupported');
          teardown();
        }
      });
  }

  function togglePlay() {
    if (state.kind === 'idle' || !errorEl.hidden) return;
    if (video.paused || video.ended) {
      if (video.ended) video.currentTime = 0;
      const playPromise = video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          setBuffering(false);
          syncPlayUi();
          showControls();
        });
      }
    } else {
      video.pause();
    }
    showControls();
  }

  function syncVolumeUi() {
    const volume = Math.min(1, Math.max(0, Number(video.volume) || 0));
    const muted = Boolean(video.muted);
    const effective = muted ? 0 : volume;
    volumeSlider.value = String(effective);
    volumeSlider.style.setProperty('--fp-volume', `${Math.round(effective * 100)}%`);
    muteBtn.innerHTML = effective === 0 ? ICONS.volumeMute : effective < 0.5 ? ICONS.volumeLow : ICONS.volumeHigh;
    muteBtn.setAttribute('aria-label', muted || volume === 0 ? 'Unmute' : 'Mute');
    muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
    volumeSlider.setAttribute('aria-valuetext', `${Math.round(effective * 100)}%`);
  }

  function persistVolume() {
    state.prefs.volume = Math.min(1, Math.max(0, Number(video.volume) || 0));
    state.prefs.muted = Boolean(video.muted);
    if (!video.muted && video.volume > 0) state.lastVolume = video.volume;
    persistPrefs();
  }

  function toggleMute() {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = state.lastVolume || 0.8;
    } else {
      state.lastVolume = video.volume;
      video.muted = true;
    }
    persistVolume();
    syncVolumeUi();
    showControls();
  }

  function nudgeVolume(delta) {
    const next = Math.min(1, Math.max(0, (video.muted ? 0 : video.volume) + delta));
    video.volume = next;
    video.muted = next === 0;
    persistVolume();
    syncVolumeUi();
    showControls();
  }

  function isFullscreen() {
    return document.fullscreenElement === stage || document.webkitFullscreenElement === stage;
  }

  function syncFullscreenUi() {
    const full = isFullscreen();
    fsBtn.innerHTML = full ? ICONS.exitFullscreen : ICONS.fullscreen;
    fsBtn.setAttribute('aria-label', full ? 'Exit fullscreen' : 'Enter fullscreen');
  }

  async function toggleFullscreen() {
    try {
      if (isFullscreen()) {
        if (document.exitFullscreen) await document.exitFullscreen();
        else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
      } else if (stage.requestFullscreen) {
        await stage.requestFullscreen();
      } else if (stage.webkitRequestFullscreen) {
        stage.webkitRequestFullscreen();
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {
      // ignore fullscreen rejections
    }
    showControls();
  }

  function seekTo(seconds) {
    const duration = getDuration();
    if (duration <= 0) return;
    video.currentTime = Math.min(duration, Math.max(0, seconds));
    updateProgressUi();
  }

  function seekBy(delta) {
    const duration = getDuration();
    if (duration <= 0) return;
    seekTo((Number(video.currentTime) || 0) + delta);
    showControls();
  }

  function ratioFromPointer(evt) {
    const rect = progressEl.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.min(1, Math.max(0, (evt.clientX - rect.left) / rect.width));
  }

  function showPreview(ratio) {
    const duration = getDuration();
    const pct = ratio * 100;
    hoverPreview.hidden = false;
    hoverPreview.style.left = `${pct}%`;
    hoverPreview.classList.toggle('is-left', pct < 10);
    hoverPreview.classList.toggle('is-right', pct > 90);
    hoverTime.textContent = duration > 0 ? formatTime(ratio * duration) : '--:--';
  }

  function hidePreview() {
    hoverPreview.hidden = true;
  }

  function onDocumentKeydown(evt) {
    if (evt.key === 'Escape') {
      const open = Object.values(menus).find((menu) => !menu.wrap.hidden && !menu.pop.hidden);
      if (open) {
        evt.preventDefault();
        evt.stopImmediatePropagation();
        closeMenu(open, { restoreFocus: true });
        showControls();
      }
      return;
    }
    if (!isOpen()) return;
    if (state.kind === 'idle' || !errorEl.hidden) return;
    const target = evt.target instanceof Element ? evt.target : null;
    if (target && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (evt.ctrlKey || evt.metaKey || evt.altKey) return;
    const key = evt.key;
    if (key === ' ' || key === 'Spacebar' || key === 'k' || key === 'K') {
      if (target && target.closest('button, [role="slider"], [role="menuitemradio"]')) return;
      evt.preventDefault();
      togglePlay();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      if (target && target.closest('.fp-progress, input[type="range"]')) return;
      evt.preventDefault();
      seekBy(key === 'ArrowLeft' ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS);
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (target && target.closest('input[type="range"]')) return;
      evt.preventDefault();
      nudgeVolume(key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP);
    } else if (key === 'm' || key === 'M') {
      evt.preventDefault();
      toggleMute();
    } else if (key === 'f' || key === 'F') {
      evt.preventDefault();
      toggleFullscreen();
    } else if (key === 'c' || key === 'C') {
      if (target && target.closest('button, [role="slider"]')) return;
      evt.preventDefault();
      toggleCaptions();
    }
  }

  // --- Video events -------------------------------------------------------

  video.addEventListener('play', () => {
    syncPlayUi();
    startRaf();
    showControls();
  });
  video.addEventListener('playing', () => {
    setBuffering(false);
    syncPlayUi();
    startRaf();
    showControls();
  });
  video.addEventListener('pause', () => {
    setBuffering(false);
    stopRaf();
    syncPlayUi();
    showControls();
  });
  video.addEventListener('ended', () => {
    setBuffering(false);
    stopRaf();
    syncPlayUi();
    showControls();
  });
  video.addEventListener('waiting', () => {
    if (!video.paused && !video.ended) setBuffering(true);
  });
  video.addEventListener('stalled', () => {
    if (!video.paused && !video.ended) setBuffering(true);
  });
  video.addEventListener('canplay', () => {
    setBuffering(false);
    updateProgressUi();
  });
  video.addEventListener('loadeddata', () => {
    setBuffering(false);
  });
  video.addEventListener('loadedmetadata', () => {
    updateProgressUi();
    if (state.kind === 'native-hls') {
      applyNativeDefaults();
      rebuildNativeMenus();
    }
  });
  video.addEventListener('durationchange', updateProgressUi);
  video.addEventListener('timeupdate', updateProgressUi);
  video.addEventListener('progress', updateProgressUi);
  video.addEventListener('seeking', updateProgressUi);
  video.addEventListener('seeked', () => {
    updateProgressUi();
    if (state.kind !== 'idle' && !video.paused && video.readyState < 3) setBuffering(true);
  });
  video.addEventListener('volumechange', () => {
    if (video.volume > 0 && !video.muted) state.lastVolume = video.volume;
    syncVolumeUi();
  });
  video.addEventListener('ratechange', () => {
    if (SPEED_OPTIONS.includes(video.playbackRate)) {
      state.prefs.speed = video.playbackRate;
      persistPrefs();
    }
    rebuildSpeedMenu();
  });
  video.addEventListener('error', () => {
    if (!isOpen()) return;
    if (state.kind === 'direct') failPlayback('direct');
    else if (state.kind === 'native-hls') failPlayback('hls-network');
  });

  const nativeTextTracks = video.textTracks;
  if (nativeTextTracks && typeof nativeTextTracks.addEventListener === 'function') {
    nativeTextTracks.addEventListener('addtrack', () => {
      if (state.kind === 'native-hls') rebuildNativeMenus();
    });
    nativeTextTracks.addEventListener('change', () => {
      if (state.kind === 'native-hls') rebuildNativeMenus();
    });
  }
  const nativeAudioTracks = video.audioTracks;
  if (nativeAudioTracks && typeof nativeAudioTracks.addEventListener === 'function') {
    nativeAudioTracks.addEventListener('addtrack', () => {
      if (state.kind === 'native-hls') rebuildNativeMenus();
    });
  }

  // --- Control events -----------------------------------------------------

  bigPlay.addEventListener('click', (evt) => {
    evt.stopPropagation();
    togglePlay();
  });
  playBtn.addEventListener('click', (evt) => {
    evt.stopPropagation();
    togglePlay();
  });
  muteBtn.addEventListener('click', (evt) => {
    evt.stopPropagation();
    toggleMute();
  });
  volumeSlider.addEventListener('input', () => {
    const next = Math.min(1, Math.max(0, Number(volumeSlider.value) || 0));
    video.volume = next;
    video.muted = next === 0;
    persistVolume();
    syncVolumeUi();
    showControls();
  });
  fsBtn.addEventListener('click', (evt) => {
    evt.stopPropagation();
    toggleFullscreen();
  });

  const pipSupported = Boolean(
    document.pictureInPictureEnabled && typeof video.requestPictureInPicture === 'function'
  );
  pipBtn.hidden = !pipSupported;
  if (pipSupported) {
    pipBtn.innerHTML = ICONS.pip;
    pipBtn.addEventListener('click', async (evt) => {
      evt.stopPropagation();
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else await video.requestPictureInPicture();
      } catch {
        // ignore PiP rejections
      }
      showControls();
    });
    video.addEventListener('enterpictureinpicture', () => pipBtn.classList.add('is-active'));
    video.addEventListener('leavepictureinpicture', () => pipBtn.classList.remove('is-active'));
  }

  progressEl.addEventListener('pointerdown', (evt) => {
    if (evt.pointerType === 'mouse' && evt.button !== 0) return;
    if (getDuration() <= 0) return;
    state.dragging = true;
    state.dragRatio = ratioFromPointer(evt);
    progressEl.classList.add('is-dragging');
    root.classList.add('is-seeking');
    try {
      progressEl.setPointerCapture(evt.pointerId);
    } catch {
      // ignore capture failures
    }
    showPreview(state.dragRatio);
    updateProgressUi();
    showControls();
    evt.preventDefault();
  });
  progressEl.addEventListener('pointermove', (evt) => {
    if (getDuration() <= 0) return;
    const ratio = ratioFromPointer(evt);
    showPreview(ratio);
    if (state.dragging) {
      state.dragRatio = ratio;
      updateProgressUi();
    }
  });
  const endDrag = (evt) => {
    if (!state.dragging) return;
    const ratio = state.dragRatio;
    state.dragging = false;
    progressEl.classList.remove('is-dragging');
    root.classList.remove('is-seeking');
    try {
      progressEl.releasePointerCapture(evt.pointerId);
    } catch {
      // ignore release failures
    }
    hidePreview();
    const duration = getDuration();
    if (duration > 0) video.currentTime = ratio * duration;
    updateProgressUi();
    showControls();
  };
  progressEl.addEventListener('pointerup', endDrag);
  progressEl.addEventListener('pointercancel', endDrag);
  progressEl.addEventListener('pointerleave', () => {
    if (!state.dragging) hidePreview();
  });
  progressEl.addEventListener('keydown', (evt) => {
    if (evt.key === 'ArrowLeft' || evt.key === 'ArrowRight') {
      evt.preventDefault();
      evt.stopPropagation();
      seekBy(evt.key === 'ArrowLeft' ? -SEEK_STEP_SECONDS : SEEK_STEP_SECONDS);
    } else if (evt.key === 'ArrowUp' || evt.key === 'ArrowDown') {
      evt.preventDefault();
      evt.stopPropagation();
      nudgeVolume(evt.key === 'ArrowUp' ? VOLUME_STEP : -VOLUME_STEP);
    } else if (evt.key === 'Home') {
      evt.preventDefault();
      evt.stopPropagation();
      seekTo(0);
    } else if (evt.key === 'End') {
      evt.preventDefault();
      evt.stopPropagation();
      seekTo(getDuration());
    }
  });

  stage.addEventListener('pointermove', showControls);
  stage.addEventListener('pointerdown', showControls);
  stage.addEventListener('pointerleave', () => {
    if (!video.paused && !video.ended && errorEl.hidden && !anyMenuOpen() && !state.dragging) {
      root.classList.add('is-idle');
      stage.classList.add('fp-idle');
    }
  });
  stage.addEventListener('click', (evt) => {
    if (!isOpen() || state.kind === 'idle' || !errorEl.hidden) return;
    const target = evt.target instanceof Element ? evt.target : null;
    if (target && target.closest('.fp-controls, .fp-big-play, button, input')) return;
    togglePlay();
  });
  controls.addEventListener('focusin', showControls);

  for (const menu of Object.values(menus)) {
    menu.btn.addEventListener('click', (evt) => {
      evt.stopPropagation();
      toggleMenu(menu);
    });
    menu.btn.addEventListener('keydown', (evt) => {
      if ((evt.key === 'ArrowDown' || evt.key === 'ArrowUp') && menu.pop.hidden) {
        evt.preventDefault();
        openMenu(menu);
      }
    });
    menu.pop.addEventListener('click', (evt) => {
      const item = evt.target instanceof Element ? evt.target.closest('[data-fp-value]') : null;
      if (!item) return;
      const value = item.dataset.fpValue;
      const name = menu.name;
      if (name === 'speed') selectSpeed(Number(value));
      else if (name === 'audio') selectAudio(Number(value));
      else if (name === 'subtitles') selectSubtitles(Number(value));
      else if (name === 'quality') selectQuality(Number(value));
      closeMenu(menu, { restoreFocus: true });
      showControls();
    });
    menu.pop.addEventListener('keydown', (evt) => {
      const items = Array.from(menu.pop.querySelectorAll('.fp-menu-item'));
      if (items.length === 0) return;
      const currentIndex = items.indexOf(document.activeElement);
      if (evt.key === 'ArrowDown' || evt.key === 'ArrowUp') {
        evt.preventDefault();
        const delta = evt.key === 'ArrowDown' ? 1 : -1;
        const nextIndex =
          currentIndex === -1
            ? delta > 0
              ? 0
              : items.length - 1
            : (currentIndex + delta + items.length) % items.length;
        items[nextIndex].focus();
      } else if (evt.key === 'Home') {
        evt.preventDefault();
        items[0].focus();
      } else if (evt.key === 'End') {
        evt.preventDefault();
        items[items.length - 1].focus();
      } else if (evt.key === 'Escape') {
        evt.preventDefault();
        evt.stopImmediatePropagation();
        closeMenu(menu, { restoreFocus: true });
        showControls();
      } else if (evt.key === 'Tab') {
        closeMenu(menu);
      }
    });
  }

  document.addEventListener('click', (evt) => {
    if (!(evt.target instanceof Element)) return;
    if (evt.target.closest('.fp-menu')) return;
    const hadOpen = anyMenuOpen();
    closeAllMenus();
    if (hadOpen) showControls();
  });
  document.addEventListener('keydown', onDocumentKeydown);
  document.addEventListener('fullscreenchange', syncFullscreenUi);
  document.addEventListener('webkitfullscreenchange', syncFullscreenUi);

  rebuildSpeedMenu();
  syncVolumeUi();
  syncFullscreenUi();
  resetTimelineUi();
  syncPlayUi();

  return {
    playDirect,
    playHls,
    close,
    showError,
    clearError,
    getKind: () => state.kind,
    getPrefs: () => state.prefs,
  };
}
