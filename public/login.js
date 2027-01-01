// Freakymagnets — Login page controller (vanilla ES module, no dependencies)

const REMEMBER_STORAGE_KEY = 'freakymagnets.loginRemember';
const COOLDOWN_STORAGE_KEY = 'freakymagnets.loginCooldownUntil';
const REQUEST_TIMEOUT_MS = 12_000;
const SESSION_TIMEOUT_MS = 6_000;
const DEFAULT_COOLDOWN_SECONDS = 30;
const MAX_COOLDOWN_SECONDS = 3600;

const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

const el = {
  shell: document.querySelector('.shell'),
  hero: document.querySelector('.hero'),
  magnetStage: document.getElementById('magnetStage'),
  fieldCanvas: document.getElementById('fieldCanvas'),
  loginCard: document.getElementById('loginCard'),
  loginForm: document.getElementById('loginForm'),
  tokenInput: document.getElementById('tokenInput'),
  inputShell: document.getElementById('inputShell'),
  revealBtn: document.getElementById('revealBtn'),
  rememberInput: document.getElementById('rememberInput'),
  rememberHelp: document.getElementById('rememberHelp'),
  capsHint: document.getElementById('capsHint'),
  submitBtn: document.getElementById('submitBtn'),
  submitLabel: document.getElementById('submitLabel'),
  formAlert: document.getElementById('formAlert'),
  formAlertTitle: document.getElementById('formAlertTitle'),
  formAlertDetail: document.getElementById('formAlertDetail'),
  srStatus: document.getElementById('srStatus'),
  serverStatus: document.getElementById('serverStatus'),
  serverStatusText: document.getElementById('serverStatusText'),
  redirectVeil: document.getElementById('redirectVeil'),
  redirectTitle: document.getElementById('redirectTitle'),
  redirectDetail: document.getElementById('redirectDetail'),
};

const state = {
  status: 'idle', // 'idle' | 'loading' | 'success' | 'cooldown' | 'redirecting'
  alertKind: '', // '' | 'error' | 'cooldown' | 'info'
  cooldownUntil: 0,
  cooldownTimer: null,
  redirectTimer: null,
};

let announceSeq = 0;
let alertSeq = 0;

function prefersReducedMotion() {
  return Boolean(motionQuery && motionQuery.matches);
}

function readStorage(storeName, key) {
  try {
    return window[storeName].getItem(key);
  } catch {
    // Storage can be unavailable in private modes — treat as empty.
    return null;
  }
}

function writeStorage(storeName, key, value) {
  try {
    if (value === null) window[storeName].removeItem(key);
    else window[storeName].setItem(key, value);
  } catch {
    // Storage can be unavailable in private modes — ignore.
  }
}

function hasControlChar(value) {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function readSearchParam(name) {
  try {
    return new URLSearchParams(window.location.search).get(name) || '';
  } catch {
    return '';
  }
}

function getNextTarget() {
  const raw = readSearchParam('next');
  if (!raw) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '/';
  if (hasControlChar(raw)) return '/';
  let parsed;
  try {
    parsed = new URL(raw, window.location.origin);
  } catch {
    return '/';
  }
  if (parsed.origin !== window.location.origin) return '/';
  if (
    parsed.pathname === '/login' ||
    parsed.pathname === '/login.html' ||
    parsed.pathname.startsWith('/login/')
  ) {
    return '/';
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function setServerStatus(next) {
  if (!el.serverStatus || !el.serverStatusText) return;
  el.serverStatus.dataset.state = next;
  if (next === 'online') el.serverStatusText.textContent = 'Server online';
  else if (next === 'offline') el.serverStatusText.textContent = 'Server unreachable';
  else el.serverStatusText.textContent = 'Checking server…';
}

function announce(message) {
  if (!el.srStatus) return;
  const seq = ++announceSeq;
  el.srStatus.textContent = '';
  if (!message) return;
  window.setTimeout(() => {
    if (seq === announceSeq) el.srStatus.textContent = message;
  }, 60);
}

function showAlert({ tone = 'error', title, detail = '', hideDetailFromAT = false }) {
  if (!el.formAlert) return;
  const seq = ++alertSeq;
  el.formAlert.dataset.tone = tone;
  el.formAlertTitle.textContent = title;
  el.formAlertDetail.textContent = detail;
  el.formAlertDetail.hidden = !detail;
  if (hideDetailFromAT) el.formAlertDetail.setAttribute('aria-hidden', 'true');
  else el.formAlertDetail.removeAttribute('aria-hidden');
  // Re-insert so identical repeated errors are announced again.
  el.formAlert.hidden = true;
  window.requestAnimationFrame(() => {
    if (seq === alertSeq) el.formAlert.hidden = false;
  });
}

function clearAlert() {
  if (!el.formAlert) return;
  alertSeq += 1;
  el.formAlert.hidden = true;
  state.alertKind = '';
}

function setInvalid(on) {
  if (!el.inputShell || !el.tokenInput) return;
  el.inputShell.classList.toggle('is-invalid', on);
  if (on) {
    el.tokenInput.setAttribute('aria-invalid', 'true');
    el.tokenInput.setAttribute('aria-describedby', 'tokenHelp formAlert');
  } else {
    el.tokenInput.removeAttribute('aria-invalid');
    el.tokenInput.setAttribute('aria-describedby', 'tokenHelp');
  }
}

function focusToken({ select = false } = {}) {
  if (!el.tokenInput) return;
  try {
    el.tokenInput.focus({ preventScroll: true });
  } catch {
    el.tokenInput.focus();
  }
  if (select) {
    try {
      el.tokenInput.select();
    } catch {
      // Selection is best-effort only.
    }
  }
}

function shakeCard() {
  if (prefersReducedMotion() || !el.loginCard) return;
  if (typeof el.loginCard.animate !== 'function') return;
  el.loginCard.animate(
    [
      { transform: 'translateX(0)' },
      { transform: 'translateX(-7px)' },
      { transform: 'translateX(6px)' },
      { transform: 'translateX(-4px)' },
      { transform: 'translateX(3px)' },
      { transform: 'translateX(-2px)' },
      { transform: 'translateX(0)' },
    ],
    { duration: 480, easing: 'cubic-bezier(0.36, 0.07, 0.19, 0.97)' }
  );
}

function setIdle() {
  state.status = 'idle';
  state.alertKind = '';
  el.loginForm.dataset.state = 'idle';
  el.loginForm.setAttribute('aria-busy', 'false');
  el.submitBtn.disabled = false;
  el.submitLabel.textContent = 'Unlock studio';
  el.tokenInput.readOnly = false;
}

function setLoading() {
  state.status = 'loading';
  state.alertKind = '';
  clearAlert();
  setInvalid(false);
  el.loginForm.dataset.state = 'loading';
  el.loginForm.setAttribute('aria-busy', 'true');
  el.submitBtn.disabled = true;
  el.submitLabel.textContent = 'Unlocking…';
  el.tokenInput.readOnly = true;
  announce('');
}

function failWith({ tone = 'error', title, detail = '', select = false, invalid = true }) {
  setIdle();
  state.alertKind = 'error';
  setInvalid(invalid);
  showAlert({ tone, title, detail });
  if (invalid) shakeCard();
  focusToken({ select });
}

function formatCooldown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function updateCooldownUi() {
  const remaining = state.cooldownUntil - Date.now();
  if (remaining <= 0) {
    endCooldown();
    return;
  }
  const label = `Try again in ${formatCooldown(remaining)}`;
  if (el.submitLabel.textContent !== label) el.submitLabel.textContent = label;
  if (state.alertKind === 'cooldown' && el.formAlertDetail) {
    const detail = `Try again in ${formatCooldown(remaining)}.`;
    if (el.formAlertDetail.textContent !== detail) el.formAlertDetail.textContent = detail;
  }
}

function endCooldown() {
  if (state.cooldownTimer) {
    window.clearInterval(state.cooldownTimer);
    state.cooldownTimer = null;
  }
  state.cooldownUntil = 0;
  writeStorage('sessionStorage', COOLDOWN_STORAGE_KEY, null);
  if (state.status !== 'cooldown') return;
  state.status = 'idle';
  el.loginForm.dataset.state = 'idle';
  el.loginForm.setAttribute('aria-busy', 'false');
  el.submitBtn.disabled = false;
  el.submitLabel.textContent = 'Unlock studio';
  if (state.alertKind === 'cooldown') clearAlert();
  announce('You can try signing in again.');
}

function startCooldown(seconds, { absoluteUntil = 0 } = {}) {
  const safeSeconds = Math.min(
    MAX_COOLDOWN_SECONDS,
    Math.max(1, Math.ceil(Number(seconds) || DEFAULT_COOLDOWN_SECONDS))
  );
  state.cooldownUntil = absoluteUntil || Date.now() + safeSeconds * 1000;
  writeStorage('sessionStorage', COOLDOWN_STORAGE_KEY, String(state.cooldownUntil));
  state.status = 'cooldown';
  state.alertKind = 'cooldown';
  el.loginForm.dataset.state = 'cooldown';
  el.loginForm.setAttribute('aria-busy', 'false');
  el.submitBtn.disabled = true;
  el.tokenInput.readOnly = false;
  setInvalid(false);
  showAlert({
    tone: 'warn',
    title: 'Too many attempts',
    detail: `Try again in ${formatCooldown(state.cooldownUntil - Date.now())}.`,
    hideDetailFromAT: true,
  });
  announce(
    `Too many attempts. Try again in ${safeSeconds} ${safeSeconds === 1 ? 'second' : 'seconds'}.`
  );
  updateCooldownUi();
  if (state.cooldownTimer) window.clearInterval(state.cooldownTimer);
  state.cooldownTimer = window.setInterval(updateCooldownUi, 250);
  focusToken();
}

function restoreCooldown() {
  const raw = readStorage('sessionStorage', COOLDOWN_STORAGE_KEY);
  const until = Number(raw);
  if (!Number.isFinite(until) || until <= Date.now()) {
    if (raw !== null) writeStorage('sessionStorage', COOLDOWN_STORAGE_KEY, null);
    return;
  }
  const remaining = Math.ceil((until - Date.now()) / 1000);
  startCooldown(remaining, { absoluteUntil: until });
}

function enterSuccess(target) {
  if (state.status === 'redirecting') return;
  state.status = 'success';
  writeStorage('sessionStorage', COOLDOWN_STORAGE_KEY, null);
  if (state.cooldownTimer) {
    window.clearInterval(state.cooldownTimer);
    state.cooldownTimer = null;
  }
  el.loginForm.dataset.state = 'success';
  el.loginForm.setAttribute('aria-busy', 'false');
  el.submitBtn.disabled = true;
  el.submitLabel.textContent = 'Unlocked';
  el.tokenInput.readOnly = true;
  el.loginCard.classList.add('is-success');
  clearAlert();
  setInvalid(false);
  announce('Access granted. Opening your studio.');
  const delay = prefersReducedMotion() ? 250 : 850;
  state.redirectTimer = window.setTimeout(() => {
    window.location.replace(target);
  }, delay);
}

function enterRedirect({ title, detail, target, delay }) {
  if (state.status === 'redirecting' || state.status === 'success' || state.status === 'loading') {
    return;
  }
  state.status = 'redirecting';
  if (state.cooldownTimer) {
    window.clearInterval(state.cooldownTimer);
    state.cooldownTimer = null;
  }
  el.redirectTitle.textContent = title;
  el.redirectDetail.textContent = detail;
  if (el.shell) {
    el.shell.setAttribute('inert', '');
    el.shell.setAttribute('aria-hidden', 'true');
  }
  el.redirectVeil.hidden = false;
  el.loginForm.dataset.state = 'idle';
  el.submitBtn.disabled = true;
  el.tokenInput.disabled = true;
  setServerStatus('online');
  const wait = prefersReducedMotion() ? 250 : delay;
  state.redirectTimer = window.setTimeout(() => {
    window.location.replace(target);
  }, wait);
}

function sanitizeServerError(body) {
  if (!body || typeof body.error !== 'string') return '';
  const clean = Array.from(body.error, (ch) => {
    const code = ch.codePointAt(0);
    return code < 32 || code === 127 ? ' ' : ch;
  })
    .join('')
    .trim();
  if (!clean) return '';
  return clean.length > 160 ? `${clean.slice(0, 157)}…` : clean;
}

function parseRetryAfter(res, body) {
  const header = res.headers.get('Retry-After');
  if (header) {
    const trimmed = header.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isFinite(secs) && secs > 0) return Math.min(MAX_COOLDOWN_SECONDS, Math.ceil(secs));
    }
    const date = Date.parse(trimmed);
    if (Number.isFinite(date)) {
      const diff = Math.ceil((date - Date.now()) / 1000);
      if (diff > 0) return Math.min(MAX_COOLDOWN_SECONDS, diff);
    }
  }
  if (body && Number.isFinite(body.retryAfterSeconds) && body.retryAfterSeconds > 0) {
    return Math.min(MAX_COOLDOWN_SECONDS, Math.ceil(body.retryAfterSeconds));
  }
  return DEFAULT_COOLDOWN_SECONDS;
}

function setRevealed(revealed) {
  el.tokenInput.type = revealed ? 'text' : 'password';
  el.revealBtn.setAttribute('aria-pressed', revealed ? 'true' : 'false');
  el.revealBtn.setAttribute('aria-label', revealed ? 'Hide access token' : 'Show access token');
  el.revealBtn.title = revealed ? 'Hide token' : 'Show token';
  if (revealed) el.capsHint.hidden = true;
}

function isCapsLockOn(evt) {
  try {
    return typeof evt.getModifierState === 'function' && evt.getModifierState('CapsLock');
  } catch {
    return false;
  }
}

function updateCapsLock(evt) {
  el.capsHint.hidden = !isCapsLockOn(evt) || el.tokenInput.type === 'text';
}

function updateRememberCopy() {
  el.rememberHelp.textContent = el.rememberInput.checked
    ? '7 days on this device'
    : 'Ends when the browser closes';
}

function restoreRemember() {
  const saved = readStorage('localStorage', REMEMBER_STORAGE_KEY);
  if (saved === '0') el.rememberInput.checked = false;
  else if (saved === '1') el.rememberInput.checked = true;
  updateRememberCopy();
}

function handleRememberChange() {
  updateRememberCopy();
  writeStorage('localStorage', REMEMBER_STORAGE_KEY, el.rememberInput.checked ? '1' : '0');
}

function applySignedOutNotice() {
  if (readSearchParam('signedout') !== '1') return;
  state.alertKind = 'info';
  showAlert({
    tone: 'info',
    title: 'Signed out',
    detail: 'Your session was cleared. Sign in again to continue.',
  });
}

async function handleSubmit(evt) {
  evt.preventDefault();
  if (state.status === 'loading' || state.status === 'success' || state.status === 'redirecting') {
    return;
  }
  if (state.cooldownUntil > Date.now()) {
    updateCooldownUi();
    return;
  }

  const token = el.tokenInput.value.trim();
  if (!token) {
    failWith({
      title: 'Access token required',
      detail: 'Paste the ACCESS_TOKEN from your server to continue.',
    });
    return;
  }

  setLoading();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token, remember: el.rememberInput.checked }),
      signal: controller.signal,
    });
    setServerStatus('online');
    const body = await res.json().catch(() => null);

    if (res.ok) {
      enterSuccess(getNextTarget());
      return;
    }

    if (res.status === 401) {
      const serverMessage = sanitizeServerError(body);
      failWith({
        tone: 'error',
        title: "That token didn't work",
        detail: serverMessage || 'Double-check ACCESS_TOKEN on your server and try again.',
        select: true,
      });
      return;
    }

    if (res.status === 429) {
      startCooldown(parseRetryAfter(res, body));
      return;
    }

    if (res.status === 403) {
      failWith({
        tone: 'error',
        title: 'Request blocked',
        detail: 'The server rejected this sign-in attempt (403). Reload the page and try again.',
      });
      return;
    }

    failWith({
      tone: 'error',
      title: res.status >= 500 ? 'Server hiccup' : 'Sign-in failed',
      detail: `Freakymagnets responded with ${res.status}. Try again in a moment.`,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') {
      failWith({
        tone: 'warn',
        title: 'The server took too long',
        detail: 'It did not answer within 12 seconds. Try again in a moment.',
        invalid: false,
      });
    } else {
      setServerStatus('offline');
      failWith({
        tone: 'warn',
        title: "Can't reach the server",
        detail: 'Check that Freakymagnets is running and your connection is up, then try again.',
        invalid: false,
      });
    }
  } finally {
    window.clearTimeout(timeout);
  }
}

async function checkSession() {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS);
  try {
    const res = await fetch('/api/auth/session', {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      setServerStatus(res.status >= 500 ? 'unknown' : 'online');
      return false;
    }
    const data = await res.json().catch(() => null);
    setServerStatus('online');
    if (!data || typeof data !== 'object') return false;
    const target = getNextTarget();
    if (data.authRequired === false) {
      enterRedirect({
        title: 'No access token configured',
        detail: 'Opening your studio…',
        target,
        delay: 450,
      });
      return true;
    }
    if (data.authenticated === true) {
      enterRedirect({
        title: "You're already signed in",
        detail: 'Opening your studio…',
        target,
        delay: 700,
      });
      return true;
    }
    return false;
  } catch {
    setServerStatus('offline');
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

function bindEvents() {
  el.loginForm.addEventListener('submit', handleSubmit);

  el.revealBtn.addEventListener('click', () => {
    setRevealed(el.tokenInput.type === 'password');
  });

  el.tokenInput.addEventListener('input', () => {
    if (state.status !== 'idle') return;
    if (state.alertKind === 'error') {
      clearAlert();
      setInvalid(false);
    }
  });

  el.tokenInput.addEventListener('keydown', updateCapsLock);
  el.tokenInput.addEventListener('keyup', updateCapsLock);
  el.tokenInput.addEventListener('blur', () => {
    el.capsHint.hidden = true;
  });

  el.rememberInput.addEventListener('change', handleRememberChange);

  document.addEventListener('keydown', (evt) => {
    if (evt.key !== 'Escape') return;
    if (state.alertKind === 'error' || state.alertKind === 'info') {
      clearAlert();
      setInvalid(false);
    }
  });
}

function initParticleField() {
  const canvas = el.fieldCanvas;
  const hero = el.hero;
  const stage = el.magnetStage;
  if (!canvas || !hero || !stage) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const palette = ['251, 191, 36', '253, 230, 138', '249, 115, 22', '56, 189, 248', '167, 139, 250'];
  let width = 0;
  let height = 0;
  let center = { x: 0, y: 0 };
  let coreRadius = 26;
  let particles = [];
  let rafId = 0;
  let running = false;
  let lastTs = 0;

  function spawn(initial) {
    let x;
    let y;
    if (initial) {
      x = Math.random() * width;
      y = Math.random() * height;
    } else if (Math.random() < 0.5) {
      x = Math.random() * width;
      y = Math.random() < 0.5 ? -8 : height + 8;
    } else {
      x = Math.random() < 0.5 ? -8 : width + 8;
      y = Math.random() * height;
    }
    return {
      x,
      y,
      vx: (Math.random() - 0.5) * 0.16,
      vy: (Math.random() - 0.5) * 0.16,
      size: 0.7 + Math.random() * 1.5,
      alpha: 0.22 + Math.random() * 0.5,
      color: palette[Math.floor(Math.random() * palette.length)],
      phase: Math.random() * Math.PI * 2,
      speed: 0.5 + Math.random() * 0.9,
    };
  }

  function computeCenter() {
    const heroRect = hero.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    center = {
      x: stageRect.left - heroRect.left + stageRect.width / 2,
      y: stageRect.top - heroRect.top + stageRect.height / 2,
    };
    coreRadius = Math.max(22, stageRect.width * 0.3);
  }

  function resize() {
    const rect = hero.getBoundingClientRect();
    width = Math.max(1, rect.width);
    height = Math.max(1, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    computeCenter();
    const count = Math.round(Math.min(110, Math.max(26, (width * height) / 9000)));
    particles = Array.from({ length: count }, () => spawn(true));
    if (prefersReducedMotion()) draw();
  }

  function step(dt) {
    const pullRadius = Math.max(170, Math.min(width, height) * 0.62);
    for (const p of particles) {
      const dx = center.x - p.x;
      const dy = center.y - p.y;
      const dist = Math.hypot(dx, dy) || 1;
      if (dist < pullRadius) {
        const strength = (1 - dist / pullRadius) * 0.03 * p.speed;
        p.vx += (dx / dist) * strength * dt;
        p.vy += (dy / dist) * strength * dt;
        p.vx += (-dy / dist) * strength * 0.5 * dt;
        p.vy += (dx / dist) * strength * 0.5 * dt;
      }
      p.phase += 0.012 * p.speed * dt;
      p.vx += Math.cos(p.phase) * 0.0025 * dt;
      p.vy += Math.sin(p.phase * 0.8) * 0.0025 * dt;
      p.vx *= 0.985;
      p.vy *= 0.985;
      const speed = Math.hypot(p.vx, p.vy);
      if (speed > 1.5) {
        p.vx = (p.vx / speed) * 1.5;
        p.vy = (p.vy / speed) * 1.5;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      if (dist < coreRadius || p.x < -24 || p.x > width + 24 || p.y < -24 || p.y > height + 24) {
        Object.assign(p, spawn(false));
      }
    }
  }

  function draw() {
    ctx.clearRect(0, 0, width, height);
    for (const p of particles) {
      const dx = center.x - p.x;
      const dy = center.y - p.y;
      const dist = Math.hypot(dx, dy);
      const fade = Math.min(1, Math.max(0, (dist - coreRadius) / (coreRadius * 2.2)));
      const alpha = p.alpha * (0.18 + 0.82 * fade);
      ctx.fillStyle = `rgba(${p.color}, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      ctx.fill();
      const speed = Math.hypot(p.vx, p.vy);
      if (!prefersReducedMotion() && speed > 0.12) {
        ctx.strokeStyle = `rgba(${p.color}, ${(alpha * 0.35).toFixed(3)})`;
        ctx.lineWidth = Math.max(0.5, p.size * 0.7);
        ctx.beginPath();
        ctx.moveTo(p.x - p.vx * 5, p.y - p.vy * 5);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
    }
  }

  function frame(ts) {
    if (!running) return;
    const dt = lastTs ? Math.min(2.4, (ts - lastTs) / 16.67) : 1;
    lastTs = ts;
    step(dt);
    draw();
    rafId = window.requestAnimationFrame(frame);
  }

  function start() {
    if (running || prefersReducedMotion() || document.hidden) return;
    running = true;
    lastTs = 0;
    rafId = window.requestAnimationFrame(frame);
  }

  function stop() {
    running = false;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  resize();
  if (!prefersReducedMotion()) start();

  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      resize();
    });
    observer.observe(hero);
  } else {
    window.addEventListener('resize', resize);
  }
  window.addEventListener('load', resize);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else start();
  });

  if (motionQuery && typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', () => {
      if (prefersReducedMotion()) {
        stop();
        resize();
        draw();
      } else {
        start();
      }
    });
  }
}

async function init() {
  bindEvents();
  restoreRemember();
  restoreCooldown();
  if (state.alertKind !== 'cooldown') applySignedOutNotice();
  initParticleField();

  const redirected = await checkSession();
  if (redirected) return;

  if (state.status !== 'cooldown') focusToken();
}

init();
