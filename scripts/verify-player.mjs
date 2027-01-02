#!/usr/bin/env node
/**
 * End-to-end verification for the HDHub/HLS player.
 *
 * Boots the app in open mode (ACCESS_TOKEN unset) on a free local port with a
 * temp cache dir, drives the real SPA in headless Chromium (Playwright) and
 * checks:
 *   - an HLS stream with multiple audio renditions + WebVTT subtitles plays
 *     with audio decoded (prefers a live HDPlay4u stream; falls back to the
 *     hermetic fixture under tests/fixtures/player/hls),
 *   - the audio menu lists >= 2 tracks and switching changes the active track,
 *   - the subtitle menu lists tracks, enabling shows cues, Off hides them,
 *   - quality levels switch,
 *   - a direct MP4 plays with audio and without HLS menus,
 *   - controls work (native controls, seek, fullscreen/PiP when exposed),
 *   - no console errors / page errors / CSP violations,
 *   - closing the modal destroys the player (video cleared, media requests stop).
 *
 * Dev-only: not part of `npm test`. Requires Playwright + Chromium:
 *   npm i -D playwright && npx playwright install chromium
 * Usage:
 *   node scripts/verify-player.mjs [--mode=auto|live|fixture] [--title=tt12042730]
 *                                  [--out=<dir>] [--headed] [--keep] [--port=N]
 */
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'player');
const DEFAULT_OUT_DIR = path.join(
  os.homedir(),
  '.capy',
  'artifacts',
  'captain-freakymustard',
  'renders',
  'FREA-28',
);
const FALLBACK_TITLES = ['tt12042730', 'tt0111161'];

const args = parseArgs(process.argv.slice(2));
const MODE = args.mode || 'auto';
const OUT_DIR = args.out || process.env.VERIFY_RENDERS_DIR || DEFAULT_OUT_DIR;
const HEADED = Boolean(args.headed);
const KEEP = Boolean(args.keep);
const TITLE = args.title || FALLBACK_TITLES[0];

const summary = {
  startedAt: new Date().toISOString(),
  mode: MODE,
  title: TITLE,
  checks: [],
  screenshots: [],
  live: null,
  fixture: null,
};

function parseArgs(argv) {
  const out = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const [key, ...rest] = arg.slice(2).split('=');
    const value = rest.length > 0 ? rest.join('=') : true;
    out[key] = value;
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(...parts) {
  console.log(...parts);
}

class CheckFailure extends Error {}

function assert(condition, message, detail) {
  if (condition) return;
  const suffix = detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  throw new CheckFailure(`${message}${suffix}`);
}

async function runCheck(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    summary.checks.push({ name, ok: true, ms: Date.now() - started, detail: detail ?? null });
    log(`PASS  ${name}${detail ? `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})` : ''}`);
    return detail;
  } catch (err) {
    const message = err instanceof CheckFailure ? err.message : `${err?.message || err}`;
    summary.checks.push({ name, ok: false, ms: Date.now() - started, error: message });
    log(`FAIL  ${name}: ${message}`);
    throw err instanceof CheckFailure ? err : new CheckFailure(message);
  }
}

async function waitForValue(fn, predicate, { timeout = 20000, interval = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      lastError = null;
      if (predicate(last)) return last;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  const reason = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${timeout}ms waiting for ${label}${reason}; last value: ${safeJson(last)}`);
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startAppServer() {
  const port = args.port ? Number(args.port) : await freePort();
  const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'freakymagnets-verify-cache-'));
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', CACHE_DIR: cacheDir };
  delete env.ACCESS_TOKEN;
  delete env.PUBLIC_BASE_URL;
  delete env.ALLOWED_HOSTS;
  env.CACHE_CAP_GB = env.CACHE_CAP_GB || '1';
  env.CACHE_CAP_FORCE = '1';
  env.CACHE_AUTO_EVICT = '0';

  const logs = [];
  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const capture = (chunk) => {
    logs.push(chunk.toString());
    if (logs.length > 200) logs.shift();
  };
  proc.stdout.on('data', capture);
  proc.stderr.on('data', capture);
  let exited = null;
  proc.on('exit', (code, signal) => {
    exited = { code, signal };
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`App server exited early (${safeJson(exited)}):\n${logs.join('')}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const health = await res.json();
        if (health.authRequired !== false) {
          throw new Error(`Expected open mode (authRequired false), got ${safeJson(health)}`);
        }
        return {
          proc,
          base,
          port,
          cacheDir,
          logs,
          async stop() {
            if (exited) return;
            proc.kill('SIGTERM');
            const stopDeadline = Date.now() + 5000;
            while (!exited && Date.now() < stopDeadline) await sleep(100);
            if (!exited) proc.kill('SIGKILL');
          },
        };
      }
    } catch (err) {
      if (String(err?.message || '').includes('Expected open mode')) throw err;
    }
    await sleep(200);
  }
  proc.kill('SIGKILL');
  throw new Error(`App server did not become healthy on ${base}:\n${logs.join('')}`);
}

function fixtureStream() {
  return {
    kind: 'hls',
    provider: 'HDPlay4u',
    providerId: 'hdplay4u',
    providerLabel: 'HDPlay4u',
    name: 'HDPlay4u Fixture 720p',
    title: 'Fixture HLS (2 audio tracks, 2 subtitle tracks, 2 qualities)',
    quality: '720p',
    url: '/__fixtures/hls/master.m3u8',
    proxyUrl: '/__fixtures/hls/master.m3u8',
    sourceUrl: '/__fixtures/hls/master.m3u8',
    jobId: 'verify-fixture-hls',
    filename: 'fixture.m3u8',
  };
}

function directStream() {
  return {
    kind: 'direct',
    provider: 'Fixture',
    providerId: 'fixture',
    providerLabel: 'Fixture',
    name: 'Direct MP4 fixture',
    title: 'Fixture direct MP4 (h264 + aac)',
    quality: '360p',
    url: '/__fixtures/direct.mp4',
    jobId: 'verify-direct-job',
    filename: 'direct.mp4',
  };
}

function directJob() {
  return {
    id: 'verify-direct-job',
    title: 'Fixture Direct MP4',
    filename: 'direct.mp4',
    status: 'ready',
    progress: 1,
    type: 'movie',
    directUrl: '/__fixtures/direct.mp4',
    sizeBytes: 222212,
    source: 'direct',
  };
}

async function fetchLiveStream(base, titleId) {
  const res = await fetch(`${base}/api/streams/movie/${encodeURIComponent(titleId)}`, {
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`/api/streams returned HTTP ${res.status}`);
  const data = await res.json();
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const hlsStreams = streams.filter((s) => s && s.kind === 'hls' && (s.proxyUrl || s.url));
  const preferred = hlsStreams.find((s) => s.providerId === 'hdplay4u') || hlsStreams[0];
  if (!preferred) throw new Error('No HLS stream returned by /api/streams');
  const masterUrl = preferred.proxyUrl || preferred.url;
  const absolute = /^https?:\/\//i.test(masterUrl) ? masterUrl : `${base}${masterUrl.startsWith('/') ? '' : '/'}${masterUrl}`;
  const masterRes = await fetch(absolute, { signal: AbortSignal.timeout(30_000) });
  if (!masterRes.ok) throw new Error(`Signed master returned HTTP ${masterRes.status}`);
  const masterText = await masterRes.text();
  if (!masterText.includes('#EXTM3U')) throw new Error('Signed master did not return an m3u8 playlist');
  const audioRenditions = (masterText.match(/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO/gi) || []).length;
  const subtitleRenditions = (masterText.match(/#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/gi) || []).length;
  const streamInfLines = masterText.split(/\r?\n/).filter((line) => line.startsWith('#EXT-X-STREAM-INF'));
  const audioCodecInjected = streamInfLines.some(
    (line) => /AUDIO="/.test(line) && /CODECS="[^"]*(mp4a|ac-3|ec-3|opus)/i.test(line),
  );
  const levels = streamInfLines.length;
  return {
    titleId,
    stream: preferred,
    masterUrl,
    audioRenditions,
    subtitleRenditions,
    levels,
    audioCodecInjected,
    warning: data.warning || null,
    totalStreams: streams.length,
  };
}

async function resolveStreams(base) {
  const fixture = fixtureStream();
  if (MODE === 'fixture') {
    return { mode: 'fixture', hlsStreams: [fixture], live: null, titleId: 'tt0000028' };
  }
  const candidates = MODE === 'live' ? [TITLE, ...FALLBACK_TITLES.filter((t) => t !== TITLE)] : [TITLE];
  const errors = [];
  for (const titleId of candidates) {
    try {
      const live = await fetchLiveStream(base, titleId);
      if (live.audioRenditions < 2 || live.subtitleRenditions < 1 || live.levels < 2) {
        errors.push(
          `${titleId}: insufficient tracks (audio=${live.audioRenditions}, subs=${live.subtitleRenditions}, levels=${live.levels})`,
        );
        continue;
      }
      summary.live = {
        titleId,
        provider: live.stream.providerId || live.stream.provider || '',
        streamName: live.stream.name || live.stream.title || '',
        audioRenditions: live.audioRenditions,
        subtitleRenditions: live.subtitleRenditions,
        levels: live.levels,
        audioCodecInjected: live.audioCodecInjected,
        warning: live.warning,
      };
      return { mode: 'live', hlsStreams: [live.stream], live, titleId };
    } catch (err) {
      errors.push(`${titleId}: ${err?.message || err}`);
    }
  }
  if (MODE === 'live') {
    throw new Error(`Live HDPlay4u stream unavailable: ${errors.join('; ')}`);
  }
  log(`Live stream unavailable, falling back to local fixture (${errors.join('; ')})`);
  summary.live = { error: errors.join('; ') };
  return { mode: 'fixture', hlsStreams: [fixture], live: null, titleId: 'tt0000028' };
}

const MIME_BY_EXT = {
  '.m3u8': 'application/vnd.apple.mpegurl; charset=utf-8',
  '.ts': 'video/mp2t',
  '.vtt': 'text/vtt; charset=utf-8',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.json': 'application/json; charset=utf-8',
};

async function serveFixtureRoute(route, pathname) {
  const rel = decodeURIComponent(pathname.replace(/^\/__fixtures\//, ''));
  const filePath = path.resolve(FIXTURE_DIR, rel);
  if (!filePath.startsWith(FIXTURE_DIR + path.sep)) {
    await route.fulfill({ status: 403, body: 'forbidden' });
    return;
  }
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    await route.fulfill({ status: 404, body: 'not found' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
  const rangeHeader = route.request().headers().range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start <= end && end < stat.size) {
        const fh = await fsp.open(filePath, 'r');
        const length = end - start + 1;
        const buffer = Buffer.alloc(length);
        await fh.read(buffer, 0, length, start);
        await fh.close();
        await route.fulfill({
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': String(length),
            'Accept-Ranges': 'bytes',
          },
          body: buffer,
        });
        return;
      }
    }
  }
  const body = await fsp.readFile(filePath);
  await route.fulfill({
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'Accept-Ranges': 'bytes',
    },
    body,
  });
}

async function installRoutes(page, { base, streams, titleId }) {
  const meta = {
    id: titleId,
    type: 'movie',
    name: 'Project Hail Mary',
    poster: '',
    background: '',
    logo: '',
    year: '2026',
    releaseInfo: '2026',
    imdbRating: '8.1',
    genres: ['Sci-Fi'],
    description: 'Verification title for the HLS player.',
    cast: [],
    director: [],
    writer: [],
    runtime: '120 min',
    videos: [],
  };
  const catalog = {
    type: 'movie',
    catalogId: 'top',
    metas: [meta],
    hasMore: false,
    skip: 0,
  };
  const allStreams = [...streams, directStream()];

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== base) {
      await route.continue();
      return;
    }
    const pathname = url.pathname;
    try {
      if (pathname.startsWith('/__fixtures/')) {
        await serveFixtureRoute(route, pathname);
        return;
      }
      if (pathname.startsWith('/api/catalog/')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalog) });
        return;
      }
      if (pathname.startsWith('/api/meta/')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ meta }) });
        return;
      }
      if (pathname.startsWith('/api/streams/')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ streams: allStreams, source: 'merged', warning: null }),
        });
        return;
      }
      if (pathname === '/api/events') {
        await route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: '' });
        return;
      }
      if (pathname === '/api/jobs' && req.method() === 'GET') {
        const response = await route.fetch();
        const payload = await response.json();
        const jobs = Array.isArray(payload.jobs) ? payload.jobs : [];
        if (!jobs.some((job) => job.id === 'verify-direct-job')) jobs.push(directJob());
        await route.fulfill({ response, json: { ...payload, jobs } });
        return;
      }
      if (pathname.startsWith('/api/jobs/')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      await route.continue();
    } catch (err) {
      log(`[route error] ${pathname}: ${err?.message || err}`);
      try {
        await route.continue();
      } catch {
        // page or route already gone
      }
    }
  });
}

function attachTelemetry(page, base) {
  const telemetry = {
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    badResponses: [],
    mediaRequests: [],
  };
  page.on('console', (msg) => {
    const text = msg.text();
    const location = msg.location();
    const entry = { type: msg.type(), text, url: location?.url || '' };
    if (msg.type() === 'error') {
      telemetry.consoleErrors.push(entry);
    } else if (/Content Security Policy|violates/i.test(text)) {
      telemetry.consoleErrors.push(entry);
    } else if (msg.type() === 'warning') {
      telemetry.consoleWarnings.push(entry);
    }
  });
  page.on('pageerror', (err) => {
    telemetry.pageErrors.push({ message: err?.message || String(err), stack: err?.stack || '' });
  });
  page.on('requestfailed', (req) => {
    const failure = req.failure();
    const errorText = failure?.errorText || '';
    if (errorText.includes('ERR_ABORTED')) return;
    const url = req.url();
    if (!url.startsWith(base) && !url.startsWith('data:') && !url.startsWith('blob:')) {
      telemetry.failedRequests.push({ url, errorText, external: true });
      return;
    }
    telemetry.failedRequests.push({ url, errorText, external: false });
  });
  page.on('response', (res) => {
    const url = res.url();
    const status = res.status();
    if (url.startsWith(base) && status >= 400) {
      telemetry.badResponses.push({ url, status });
    }
  });
  page.on('request', (req) => {
    const url = req.url();
    if (url.startsWith(base) && (url.includes('/hls/') || url.includes('/__fixtures/'))) {
      telemetry.mediaRequests.push({ url, time: Date.now() });
    }
  });
  return telemetry;
}

function assertCleanTelemetry(telemetry, stage) {
  const csp = telemetry.consoleErrors.filter((e) => /Content Security Policy|violates/i.test(e.text));
  assert(csp.length === 0, `CSP violations during ${stage}`, csp);
  assert(telemetry.pageErrors.length === 0, `Uncaught page errors during ${stage}`, telemetry.pageErrors);
  assert(telemetry.consoleErrors.length === 0, `Console errors during ${stage}`, telemetry.consoleErrors);
  const localFailed = telemetry.failedRequests.filter((r) => !r.external);
  assert(localFailed.length === 0, `Failed same-origin requests during ${stage}`, localFailed);
  const badMedia = telemetry.badResponses.filter((r) => r.url.includes('/hls/') || r.url.includes('/__fixtures/'));
  assert(badMedia.length === 0, `Failed media requests (HTTP >= 400) during ${stage}`, badMedia);
}

async function readVideoState(page) {
  return page.evaluate(() => {
    const video = document.querySelector('#playerVideo');
    if (!video) return null;
    const tracks = Array.from(video.textTracks || []).map((track) => ({
      kind: track.kind,
      label: track.label,
      language: track.language,
      mode: track.mode,
      cues: track.cues ? track.cues.length : 0,
      firstCue: track.cues && track.cues.length > 0 ? String(track.cues[0].text || '').trim() : '',
    }));
    const errorEl = document.querySelector('#playerError');
    return {
      currentTime: video.currentTime,
      paused: video.paused,
      ended: video.ended,
      readyState: video.readyState,
      muted: video.muted,
      volume: video.volume,
      controls: video.controls,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      currentSrc: video.currentSrc,
      srcAttr: video.getAttribute('src'),
      audioDecoded: typeof video.webkitAudioDecodedByteCount === 'number' ? video.webkitAudioDecodedByteCount : null,
      videoDecoded: typeof video.webkitVideoDecodedByteCount === 'number' ? video.webkitVideoDecodedByteCount : null,
      error: video.error ? { code: video.error.code, message: video.error.message } : null,
      errorVisible: Boolean(errorEl && !errorEl.hidden),
      errorText: errorEl ? String(errorEl.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 300) : '',
      tracks,
      playerModalVisible: Boolean(document.querySelector('#playerModal') && !document.querySelector('#playerModal').hidden),
      cspViolations: Array.isArray(window.__cspViolations) ? window.__cspViolations : [],
    };
  });
}

async function screenshot(page, name) {
  await fsp.mkdir(OUT_DIR, { recursive: true });
  const filePath = path.join(OUT_DIR, name);
  await page.screenshot({ path: filePath, fullPage: false });
  summary.screenshots.push(filePath);
  return filePath;
}

async function waitForPlayback(page, { label = 'HLS playback', minTime = 0.4, timeout = 30000 } = {}) {
  const first = await waitForValue(
    () => readVideoState(page),
    (state) =>
      state &&
      !state.paused &&
      state.currentTime >= minTime &&
      state.readyState >= 2 &&
      state.videoWidth > 0 &&
      (state.audioDecoded === null || state.audioDecoded > 0),
    { timeout, label },
  );
  const t0 = first.currentTime;
  const audio0 = first.audioDecoded;
  const second = await waitForValue(
    () => readVideoState(page),
    (state) => state && state.currentTime >= t0 + 0.3 && (audio0 === null || state.audioDecoded > audio0),
    { timeout: 15000, label: `${label} advancing with audio` },
  );
  assert(!second.error, `${label}: video element reported an error`, second.error);
  assert(!second.errorVisible, `${label}: #playerError is visible`, second.errorText);
  return second;
}

/**
 * Locate player overlay menu buttons. The player renders controls inside
 * #playerModal; each menu trigger carries data-player-menu="audio|subtitles|quality"
 * (falling back to visible button text matching the menu name).
 */
async function clickPlayerMenuButton(page, kind) {
  const patterns = {
    audio: /audio|track/i,
    subtitles: /subtitle|caption|\bcc\b/i,
    quality: /quality|resolution/i,
  };
  const clicked = await page.evaluate(({ menuKind, patternSource }) => {
    const modal = document.querySelector('#playerModal');
    if (!modal) return { ok: false, reason: 'no player modal' };
    const re = new RegExp(patternSource, 'i');
    const isVisible = (el) => {
      if (!el || el.hidden) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const candidates = Array.from(
      modal.querySelectorAll(
        `[data-player-menu="${menuKind}"], [data-player-${menuKind}], [data-menu="${menuKind}"], [data-player-btn="${menuKind}"]`,
      ),
    ).filter(isVisible);
    let target = candidates[0] || null;
    if (!target) {
      target =
        Array.from(modal.querySelectorAll('button')).find(
          (btn) => isVisible(btn) && re.test(btn.textContent || '') && !btn.closest('[role="menu"]'),
        ) || null;
    }
    if (!target) {
      return {
        ok: false,
        reason: `no ${menuKind} button`,
        buttons: Array.from(modal.querySelectorAll('button'))
          .filter(isVisible)
          .map((b) => ({
            text: (b.textContent || '').trim().slice(0, 40),
            dataset: { ...b.dataset },
            aria: b.getAttribute('aria-label'),
          })),
      };
    }
    target.click();
    return { ok: true, text: (target.textContent || '').trim(), dataset: { ...target.dataset } };
  }, { menuKind: kind, patternSource: patterns[kind].source });
  assert(clicked.ok, `Could not find the ${kind} menu button in the player`, clicked);
  return clicked;
}

async function readMenuItems(page) {
  return page.evaluate(() => {
    const modal = document.querySelector('#playerModal');
    if (!modal) return [];
    const isVisible = (el) => {
      if (!el || el.hidden) return false;
      if (el.closest('[hidden]')) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const selector = [
      '[role="menuitemradio"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[data-player-menu-item]',
      '[data-menu-item]',
      '[data-track-index]',
      '[data-audio-track]',
      '[data-subtitle-track]',
      '[data-quality-level]',
    ].join(',');
    const seen = new Set();
    const items = [];
    for (const el of modal.querySelectorAll(selector)) {
      if (seen.has(el) || !isVisible(el)) continue;
      // Skip containers that only wrap real items.
      if (el.querySelector('[role="menuitemradio"], [data-player-menu-item], [data-track-index]')) continue;
      seen.add(el);
      const dataset = {};
      for (const [key, value] of Object.entries(el.dataset || {})) {
        if (/menu|track|level|quality|index|audio|subtitle|checked|action/.test(key)) dataset[key] = value;
      }
      items.push({
        text: (el.textContent || '').trim().replace(/\s+/g, ' '),
        ariaChecked: el.getAttribute('aria-checked'),
        ariaSelected: el.getAttribute('aria-selected'),
        ariaLabel: el.getAttribute('aria-label'),
        className: typeof el.className === 'string' ? el.className : '',
        tag: el.tagName.toLowerCase(),
        dataset,
        disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      });
    }
    return items;
  });
}

function isChecked(item) {
  return (
    item.ariaChecked === 'true' ||
    item.ariaSelected === 'true' ||
    /\bis-(active|selected|checked)\b/.test(item.className) ||
    item.dataset?.checked === 'true'
  );
}

async function clickMenuItem(page, index) {
  const clicked = await page.evaluate((targetIndex) => {
    const modal = document.querySelector('#playerModal');
    if (!modal) return { ok: false, reason: 'no modal' };
    const isVisible = (el) => {
      if (!el || el.hidden) return false;
      if (el.closest('[hidden]')) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const selector = [
      '[role="menuitemradio"]',
      '[role="menuitem"]',
      '[role="option"]',
      '[data-player-menu-item]',
      '[data-menu-item]',
      '[data-track-index]',
      '[data-audio-track]',
      '[data-subtitle-track]',
      '[data-quality-level]',
    ].join(',');
    const seen = new Set();
    const items = [];
    for (const el of modal.querySelectorAll(selector)) {
      if (seen.has(el) || !isVisible(el)) continue;
      if (el.querySelector('[role="menuitemradio"], [data-player-menu-item], [data-track-index]')) continue;
      seen.add(el);
      items.push(el);
    }
    const target = items[targetIndex];
    if (!target) return { ok: false, reason: `no item at index ${targetIndex}`, count: items.length };
    target.click();
    return { ok: true, text: (target.textContent || '').trim().replace(/\s+/g, ' ') };
  }, index);
  assert(clicked.ok, `Could not click menu item ${index}`, clicked);
  return clicked;
}

async function closeOpenMenus(page) {
  const closed = await page.evaluate(() => {
    const modal = document.querySelector('#playerModal');
    if (!modal) return 0;
    const isOpen = (el) => !el.hidden && !el.closest('[hidden]');
    const openPops = Array.from(modal.querySelectorAll('.fp-menu-pop')).filter(isOpen);
    if (openPops.length > 0) {
      for (const pop of openPops) {
        const btn = pop.closest('.fp-menu')?.querySelector('.fp-menu-btn');
        if (btn) btn.click();
        else pop.hidden = true;
      }
      return openPops.length;
    }
    // Generic fallback for other player skins: click any expanded menu trigger.
    const expanded = Array.from(modal.querySelectorAll('button[aria-expanded="true"]')).filter(
      (btn) => isOpen(btn) && btn.getBoundingClientRect().width > 0,
    );
    for (const btn of expanded) btn.click();
    return expanded.length;
  });
  // With no menu open, Escape would close the modal and clicking the video
  // would toggle playback in a custom player, so leave the player untouched.
  if (closed === 0) return;
  await sleep(150);
}

async function runHlsScenario(page, telemetry, ctx) {
  const { mode } = ctx;

  await runCheck('app boots in open mode and renders catalog', async () => {
    await page.goto(`${ctx.base}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-meta-id]', { timeout: 20000 });
    const session = await page.evaluate(async () => {
      const res = await fetch('/api/auth/session');
      return res.json();
    });
    assert(session.authRequired === false, 'expected authRequired=false in open mode', session);
    return `catalog card rendered; authRequired=${session.authRequired}`;
  });

  await runCheck('detail modal lists the HLS stream with a Play HLS action', async () => {
    await page.click(`[data-meta-id="${ctx.titleId}"]`);
    await page.waitForSelector('#detailModal:not([hidden])', { timeout: 10000 });
    await page.waitForSelector('#streamsList .stream-card', { timeout: 15000 });
    const hlsCard = page.locator('#streamsList .stream-card', { has: page.locator('[data-stream-play-hls]') }).first();
    await hlsCard.waitFor({ state: 'visible', timeout: 10000 });
    const text = (await hlsCard.innerText()).replace(/\s+/g, ' ').slice(0, 160);
    return text;
  });

  await runCheck('clicking Play HLS opens the player modal and starts playback', async () => {
    const playBtn = page.locator('#streamsList .stream-card [data-stream-play-hls]').first();
    await playBtn.click();
    await page.waitForSelector('#playerModal:not([hidden])', { timeout: 10000 });
    const state = await waitForPlayback(page, { label: 'HLS playback' });
    return {
      mode,
      currentTime: Number(state.currentTime.toFixed(2)),
      resolution: `${state.videoWidth}x${state.videoHeight}`,
      audioDecodedBytes: state.audioDecoded,
      videoDecodedBytes: state.videoDecoded,
      currentSrcPrefix: state.currentSrc.slice(0, 40),
    };
  });

  await runCheck('HLS video advances and decodes audio', async () => {
    const before = await readVideoState(page);
    await sleep(1200);
    const after = await readVideoState(page);
    assert(after.currentTime > before.currentTime + 0.25, 'currentTime did not advance', { before: before.currentTime, after: after.currentTime });
    assert(after.audioDecoded > 0, 'no audio bytes decoded (webkitAudioDecodedByteCount === 0)', after.audioDecoded);
    if (before.audioDecoded !== null) {
      assert(after.audioDecoded >= before.audioDecoded, 'audio decoded bytes went backwards', { before: before.audioDecoded, after: after.audioDecoded });
    }
    assert(after.videoDecoded === null || after.videoDecoded > 0, 'no video bytes decoded', after.videoDecoded);
    return { currentTime: Number(after.currentTime.toFixed(2)), audioDecodedBytes: after.audioDecoded, videoDecodedBytes: after.videoDecoded };
  });

  await runCheck('player uses hls.js (MSE blob source), not the silent native path', async () => {
    const state = await readVideoState(page);
    assert(state.currentSrc.startsWith('blob:'), `expected MSE blob: currentSrc, got ${state.currentSrc}`, state.currentSrc);
    return state.currentSrc.slice(0, 32);
  });

  await screenshot(page, '01-hls-playing.png');

  await runCheck('audio menu lists >= 2 tracks and switching changes the active track', async () => {
    const button = await clickPlayerMenuButton(page, 'audio');
    await sleep(250);
    let items = await readMenuItems(page);
    assert(items.length >= 2, `audio menu listed ${items.length} items`, { items, button });
    const initial = items.map((item) => ({ text: item.text, checked: isChecked(item) }));
    await screenshot(page, '02-audio-menu.png');
    const targetIndex = items.findIndex((item) => !isChecked(item));
    assert(targetIndex >= 0, 'no unchecked audio track to switch to', initial);
    const target = items[targetIndex];
    const mediaBefore = telemetry.mediaRequests.length;
    await clickMenuItem(page, targetIndex);
    await sleep(400);
    await clickPlayerMenuButton(page, 'audio');
    await sleep(200);
    items = await readMenuItems(page);
    const switched = items.find((item) => item.text === target.text) || items[targetIndex];
    assert(isChecked(switched), `audio item "${target.text}" not marked checked after switch`, items);
    const state = await waitForValue(
      () => readVideoState(page),
      (s) => s && !s.paused && s.audioDecoded > 0,
      { timeout: 10000, label: 'playback continuing after audio switch' },
    );
    const t0 = state.currentTime;
    const audio0 = state.audioDecoded;
    const after = await waitForValue(
      () => readVideoState(page),
      (s) => s && s.currentTime > t0 + 0.25 && s.audioDecoded >= audio0,
      { timeout: 12000, label: 'audio after switch advancing' },
    );
    await screenshot(page, '03-audio-switched.png');
    const newRequests = telemetry.mediaRequests.slice(mediaBefore);
    if (mode === 'fixture') {
      const switchedLang = /hindi/i.test(target.text) ? 'audio_hi' : 'audio_en';
      const sawTrack = newRequests.some((r) => r.url.includes(switchedLang));
      assert(sawTrack, `expected media requests for ${switchedLang} after switching to "${target.text}"`, newRequests.map((r) => r.url.slice(-60)));
      return { tracks: items.map((i) => i.text), switchedTo: target.text, newMediaRequests: newRequests.length };
    }
    assert(newRequests.length > 0, 'no media requests observed after audio switch', newRequests.length);
    return { tracks: items.map((i) => i.text), switchedTo: target.text, currentTime: Number(after.currentTime.toFixed(2)), newMediaRequests: newRequests.length };
  });

  await runCheck('subtitle menu lists tracks; enabling shows cues; Off hides them', async () => {
    await closeOpenMenus(page);
    const button = await clickPlayerMenuButton(page, 'subtitles');
    await sleep(250);
    let items = await readMenuItems(page);
    assert(items.length >= 2, `subtitle menu listed ${items.length} items (expected Off + tracks)`, { items, button });
    const offIndex = items.findIndex((item) => /^off$/i.test(item.text.trim()));
    assert(offIndex >= 0, 'subtitle menu has no Off entry', items.map((i) => i.text));
    const trackIndexes = items.map((item, i) => ({ item, i })).filter(({ i }) => i !== offIndex);
    await screenshot(page, '04-subtitles-menu.png');
    // Pick a track that is not currently checked; otherwise pick the first track.
    const pick = trackIndexes.find(({ item }) => !isChecked(item)) || trackIndexes[0];
    await clickMenuItem(page, pick.i);
    const cues = await waitForValue(
      () => readVideoState(page),
      (state) => state && state.tracks.some((t) => t.mode === 'showing' && t.cues > 0),
      { timeout: 15000, label: 'subtitle cues' },
    );
    const showing = cues.tracks.filter((t) => t.mode === 'showing' && t.cues > 0);
    assert(showing.length > 0, 'no showing subtitle track with cues', cues.tracks);
    await sleep(600);
    await screenshot(page, '05-subtitles-cues.png');

    await closeOpenMenus(page);
    await clickPlayerMenuButton(page, 'subtitles');
    await sleep(250);
    items = await readMenuItems(page);
    const offNow = items.findIndex((item) => /^off$/i.test(item.text.trim()));
    assert(offNow >= 0, 'subtitle menu lost its Off entry', items.map((i) => i.text));
    await clickMenuItem(page, offNow);
    const offState = await waitForValue(
      () => readVideoState(page),
      (state) => state && !state.tracks.some((t) => t.mode === 'showing'),
      { timeout: 10000, label: 'subtitles off' },
    );
    assert(!offState.tracks.some((t) => t.mode === 'showing'), 'a subtitle track is still showing after selecting Off', offState.tracks);

    await closeOpenMenus(page);
    await clickPlayerMenuButton(page, 'subtitles');
    await sleep(250);
    items = await readMenuItems(page);
    const onAgain = items.findIndex((item) => /^off$/i.test(item.text.trim()) === false);
    await clickMenuItem(page, onAgain);
    await waitForValue(
      () => readVideoState(page),
      (state) => state && state.tracks.some((t) => t.mode === 'showing' && t.cues > 0),
      { timeout: 10000, label: 'subtitles re-enabled' },
    );
    await closeOpenMenus(page);
    return { tracks: items.map((i) => i.text), shownTrack: showing[0].label || showing[0].language, cues: showing[0].cues, firstCue: showing[0].firstCue };
  });

  await runCheck('quality menu lists levels and switching changes the active level', async () => {
    const button = await clickPlayerMenuButton(page, 'quality');
    await sleep(250);
    let items = await readMenuItems(page);
    assert(items.length >= 2, `quality menu listed ${items.length} items`, { items, button });
    const autoIndex = items.findIndex((item) => /auto/i.test(item.text));
    await screenshot(page, '06-quality-menu.png');
    const pickIndex = items.findIndex((item, i) => i !== autoIndex && !isChecked(item));
    assert(pickIndex >= 0, 'no selectable non-auto quality level', items.map((i) => i.text));
    const target = items[pickIndex];
    const mediaBefore = telemetry.mediaRequests.length;
    await clickMenuItem(page, pickIndex);
    await sleep(500);
    await clickPlayerMenuButton(page, 'quality');
    await sleep(200);
    items = await readMenuItems(page);
    const switched = items.find((item) => item.text === target.text) || items[pickIndex];
    assert(isChecked(switched), `quality item "${target.text}" not marked checked after switch`, items);
    const state = await waitForValue(
      () => readVideoState(page),
      (s) => s && !s.paused && s.currentTime > 0.1,
      { timeout: 10000, label: 'playback after quality switch' },
    );
    const t0 = state.currentTime;
    await waitForValue(
      () => readVideoState(page),
      (s) => s && s.currentTime > t0 + 0.25,
      { timeout: 12000, label: 'playback advancing after quality switch' },
    );
    await screenshot(page, '07-quality-switched.png');
    const newRequests = telemetry.mediaRequests.slice(mediaBefore);
    if (mode === 'fixture') {
      const height = /360p/.test(target.text) ? '360' : /720p/.test(target.text) ? '720' : '';
      if (height) {
        const sawLevel = newRequests.some((r) => r.url.includes(`video_${height}_`));
        assert(sawLevel, `expected media requests for video_${height}_* after switching to "${target.text}"`, newRequests.map((r) => r.url.slice(-60)));
      }
    }
    // Return to Auto so ABR is restored.
    await closeOpenMenus(page);
    await clickPlayerMenuButton(page, 'quality');
    await sleep(200);
    items = await readMenuItems(page);
    const autoNow = items.findIndex((item) => /auto/i.test(item.text));
    if (autoNow >= 0) await clickMenuItem(page, autoNow);
    await closeOpenMenus(page);
    return { levels: items.map((i) => i.text), switchedTo: target.text };
  });

  await runCheck('controls work: custom play/pause, seek bar, volume, fullscreen/PiP buttons', async () => {
    const state = await readVideoState(page);
    assert(state.controls === false, 'native video controls should be replaced by the custom player UI');
    const ui = await page.evaluate(() => {
      const modal = document.querySelector('#playerModal');
      const root = modal?.querySelector('.fp-root');
      if (!root) return { ok: false, reason: 'missing .fp-root' };
      const visible = (el) => {
        if (!el || el.hidden) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      return {
        ok: true,
        playBtn: visible(root.querySelector('.fp-play-btn')),
        progress: visible(root.querySelector('.fp-progress[role="slider"]')),
        volume: Boolean(root.querySelector('.fp-volume-slider')),
        muteBtn: visible(root.querySelector('.fp-mute-btn')),
        fsBtn: visible(root.querySelector('.fp-fs-btn')),
        speedMenu: visible(root.querySelector('[data-fp-menu="speed"] .fp-menu-btn')),
        buttons: Array.from(root.querySelectorAll('button')).map((btn) =>
          (btn.getAttribute('aria-label') || btn.title || btn.dataset?.playerAction || btn.textContent || '').trim(),
        ),
      };
    });
    assert(ui.ok && ui.playBtn && ui.progress && ui.volume && ui.muteBtn && ui.fsBtn && ui.speedMenu, 'custom player controls missing', ui);
    assert(ui.buttons.some((label) => /fullscreen/i.test(label)), 'no fullscreen control exposed', ui.buttons);
    assert(ui.buttons.some((label) => /mute|unmute/i.test(label)), 'no mute control exposed', ui.buttons);

    // Keep short fixtures (and streams near the end) in a playable window.
    await page.evaluate(async () => {
      const video = document.querySelector('#playerVideo');
      if (!video) return;
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      if (video.ended || (duration > 0 && duration - video.currentTime < 4)) {
        video.currentTime = Math.min(1, duration * 0.2);
        await video.play().catch(() => {});
      }
    });

    // Pause / resume via the custom play button.
    await page.evaluate(() => document.querySelector('#playerModal .fp-play-btn')?.click());
    const pausedState = await waitForValue(
      () => readVideoState(page),
      (s) => s && s.paused,
      { timeout: 6000, label: 'pause via custom play button' },
    );
    await page.evaluate(() => document.querySelector('#playerModal .fp-play-btn')?.click());
    await waitForValue(
      () => readVideoState(page),
      (s) => s && !s.paused,
      { timeout: 10000, label: 'resume via custom play button' },
    );

    // Mute / unmute via the custom mute button.
    await page.evaluate(() => document.querySelector('#playerModal .fp-mute-btn')?.click());
    await waitForValue(
      () => page.evaluate(() => Boolean(document.querySelector('#playerVideo')?.muted)),
      (muted) => muted === true,
      { timeout: 4000, label: 'mute via custom button' },
    );
    await page.evaluate(() => document.querySelector('#playerModal .fp-mute-btn')?.click());
    await waitForValue(
      () => page.evaluate(() => Boolean(document.querySelector('#playerVideo')?.muted)),
      (muted) => muted === false,
      { timeout: 4000, label: 'unmute via custom button' },
    );

    // Seek via the custom progress slider (pointer click at 45%).
    const seeked = await page.evaluate(async () => {
      const video = document.querySelector('#playerVideo');
      const progress = document.querySelector('#playerModal .fp-progress');
      if (!video || !progress) return null;
      const rect = progress.getBoundingClientRect();
      const opts = {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width * 0.45,
        clientY: rect.top + rect.height / 2,
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
      };
      progress.dispatchEvent(new PointerEvent('pointerdown', opts));
      progress.dispatchEvent(new PointerEvent('pointerup', opts));
      await new Promise((resolve) => {
        const done = () => {
          video.removeEventListener('seeked', done);
          resolve();
        };
        video.addEventListener('seeked', done);
        setTimeout(done, 4000);
      });
      const duration = Number.isFinite(video.duration) ? video.duration : 0;
      return { duration, currentTime: video.currentTime, ratio: duration > 0 ? video.currentTime / duration : 0 };
    });
    assert(seeked && seeked.duration > 0 && seeked.ratio > 0.3 && seeked.ratio < 0.65, 'custom seek bar did not seek', seeked);
    const resumed = await waitForValue(
      () => readVideoState(page),
      (s) => s && !s.paused && s.currentTime > seeked.currentTime - 0.5,
      { timeout: 12000, label: 'playback after seek' },
    );
    assert(resumed.audioDecoded > 0, 'audio stopped decoding after seek', resumed.audioDecoded);

    const overlay = ui.buttons.filter((label) => /fullscreen|picture-in-picture|pip|mute|volume/i.test(label));
    return { seeked, pausedAt: Number(pausedState.currentTime.toFixed(2)), overlayControls: overlay };
  });

  await runCheck('closing the modal destroys the player and stops media requests', async () => {
    const requestsBeforeClose = telemetry.mediaRequests.length;
    await page.click('#playerModal [data-close-modal="playerModal"]');
    await page.waitForSelector('#playerModal[hidden]', { state: 'hidden', timeout: 5000 });
    await sleep(300);
    const state = await readVideoState(page);
    assert(state.paused, 'video is still playing after closing the modal');
    assert(!state.srcAttr, `video still has a src attribute after close: ${state.srcAttr}`);
    assert(state.readyState === 0, `video still has loaded media after close (readyState ${state.readyState})`);
    const playerRootState = await page.evaluate(
      () => document.querySelector('#playerModal .fp-root')?.dataset.state || null,
    );
    assert(playerRootState === 'idle', `player root is not idle after close: ${playerRootState}`);
    const requestsAtClose = telemetry.mediaRequests.length;
    await sleep(1800);
    const lateRequests = telemetry.mediaRequests.slice(requestsAtClose);
    assert(lateRequests.length === 0, 'media requests continued after closing the modal', lateRequests.map((r) => r.url.slice(-60)));
    const playerState = await page.evaluate(() => {
      const candidates = [window.__freakymagnetsPlayer, window.__player, window.freakymagnetsPlayer, window.player];
      for (const candidate of candidates) {
        if (candidate && typeof candidate === 'object') {
          return {
            found: true,
            hlsActive: Boolean(candidate.hls || candidate.playerHls),
            keys: Object.keys(candidate).slice(0, 20),
          };
        }
      }
      return { found: false };
    });
    if (playerState.found) {
      assert(!playerState.hlsActive, 'player handle still holds an active hls instance after close', playerState);
    }
    return { requestsBeforeClose, requestsAtClose, lateRequests: lateRequests.length, playerState };
  });

  await runCheck('no console errors, page errors or CSP violations during HLS playback', async () => {
    assertCleanTelemetry(telemetry, 'HLS playback');
    const violations = await page.evaluate(() => (Array.isArray(window.__cspViolations) ? window.__cspViolations : []));
    assert(violations.length === 0, 'securitypolicyviolation events fired', violations);
    return { consoleErrors: 0, pageErrors: 0, cspViolations: 0 };
  });
}

async function runDirectScenario(page, telemetry, ctx) {
  // The detail modal stays open behind the player modal; close it so the
  // catalog card is clickable again.
  await page.evaluate(() => {
    const detail = document.querySelector('#detailModal');
    if (detail && !detail.hidden) {
      detail.querySelector('[data-close-modal="detailModal"]')?.click();
    }
  });
  await page.waitForSelector('#detailModal[hidden]', { state: 'hidden', timeout: 5000 }).catch(() => {});
  await sleep(200);

  await runCheck('direct MP4 stream plays with audio and without HLS menus', async () => {
    await page.click(`[data-meta-id="${ctx.titleId}"]`);
    await page.waitForSelector('#detailModal:not([hidden])', { timeout: 10000 });
    const playDirect = page.locator('#streamsList [data-stream-play="verify-direct-job"]').first();
    await playDirect.waitFor({ state: 'visible', timeout: 15000 });
    await playDirect.click();
    await page.waitForSelector('#playerModal:not([hidden])', { timeout: 10000 });
    const state = await waitForPlayback(page, { label: 'direct MP4 playback' });
    assert(state.currentSrc.includes('/__fixtures/direct.mp4'), `unexpected direct source ${state.currentSrc}`, state.currentSrc);
    const t0 = state.currentTime;
    const audio0 = state.audioDecoded;
    const after = await waitForValue(
      () => readVideoState(page),
      (s) => s && s.currentTime > t0 + 0.3 && (audio0 === null || s.audioDecoded >= audio0) && s.audioDecoded > 0,
      { timeout: 12000, label: 'direct MP4 advancing with audio' },
    );
    const customUi = await page.evaluate(() => {
      const modal = document.querySelector('#playerModal');
      const root = modal?.querySelector('.fp-root');
      return {
        root: Boolean(root),
        playBtn: Boolean(root?.querySelector('.fp-play-btn')),
        progress: Boolean(root?.querySelector('.fp-progress')),
        videoControls: document.querySelector('#playerVideo')?.controls,
      };
    });
    assert(
      customUi.root && customUi.playBtn && customUi.progress && customUi.videoControls === false,
      'direct MP4 lost the custom player controls',
      customUi,
    );
    const menus = await page.evaluate(() => {
      const modal = document.querySelector('#playerModal');
      if (!modal) return [];
      return Array.from(
        modal.querySelectorAll('[data-player-menu], [data-player-audio], [data-player-subtitles], [data-player-quality]'),
      )
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && !el.hidden && !el.closest('[hidden]');
        })
        .map((el) => (el.textContent || '').trim());
    });
    assert(menus.length === 0, 'HLS track menus are visible during direct MP4 playback', menus);
    await screenshot(page, '08-direct-mp4.png');
    return { currentTime: Number(after.currentTime.toFixed(2)), audioDecodedBytes: after.audioDecoded, resolution: `${after.videoWidth}x${after.videoHeight}` };
  });

  await runCheck('closing the direct player clears the video', async () => {
    await page.click('#playerModal [data-close-modal="playerModal"]');
    await page.waitForSelector('#playerModal[hidden]', { state: 'hidden', timeout: 5000 });
    await sleep(300);
    const state = await readVideoState(page);
    assert(state.paused, 'direct video still playing after close');
    assert(!state.srcAttr, `direct video still has a src attribute after close: ${state.srcAttr}`);
    assert(state.readyState === 0, `direct video still has loaded media after close (readyState ${state.readyState})`);
    return 'cleared';
  });

  await runCheck('no console errors, page errors or CSP violations during direct playback', async () => {
    assertCleanTelemetry(telemetry, 'direct MP4 playback');
    return { consoleErrors: 0, pageErrors: 0, cspViolations: 0 };
  });
}

async function main() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright is not installed. Run: npm i -D playwright && npx playwright install chromium');
  }

  const server = await startAppServer();
  summary.baseUrl = server.base;
  let browser = null;
  let exitCode = 0;
  try {
    log(`App server (open mode) listening on ${server.base} (cache: ${server.cacheDir})`);
    const resolved = await resolveStreams(server.base);
    summary.mode = resolved.mode;
    summary.titleId = resolved.titleId;
    summary.fixture = resolved.mode === 'fixture' ? { stream: fixtureStream() } : null;
    if (resolved.live) {
      log(
        `Live stream: ${resolved.live.stream.providerId} "${resolved.live.stream.name}" — ` +
          `${resolved.live.audioRenditions} audio, ${resolved.live.subtitleRenditions} subtitle renditions, ` +
          `${resolved.live.levels} variants, audio codec injected: ${resolved.live.audioCodecInjected}`,
      );
      await runCheck('server proxy master lists audio/subtitle renditions and injects audio codec', async () => {
        assert(
          resolved.live.audioRenditions >= 2,
          `expected >= 2 audio renditions, got ${resolved.live.audioRenditions}`,
        );
        assert(
          resolved.live.subtitleRenditions >= 1,
          `expected >= 1 subtitle rendition, got ${resolved.live.subtitleRenditions}`,
        );
        assert(resolved.live.audioCodecInjected, 'rewritten master CODECS lack an audio codec');
        return {
          audioRenditions: resolved.live.audioRenditions,
          subtitleRenditions: resolved.live.subtitleRenditions,
          variants: resolved.live.levels,
        };
      });
    } else {
      log(`Using hermetic fixture stream from ${path.relative(REPO_ROOT, FIXTURE_DIR)}`);
    }

    browser = await chromium.launch({
      headless: !HEADED,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations.push({
          directive: event.violatedDirective,
          effectiveDirective: event.effectiveDirective,
          blockedURI: event.blockedURI,
          sourceFile: event.sourceFile,
          lineNumber: event.lineNumber,
        });
      });
    });
    const page = await context.newPage();
    const telemetry = attachTelemetry(page, server.base);
    await installRoutes(page, {
      base: server.base,
      streams: resolved.hlsStreams,
      titleId: resolved.titleId,
    });

    const ctx = {
      base: server.base,
      titleId: resolved.titleId,
      mode: resolved.mode,
      streams: resolved.hlsStreams,
    };

    try {
      await runHlsScenario(page, telemetry, ctx);
      await runDirectScenario(page, telemetry, ctx);
    } catch (err) {
      summary.error = err?.message || String(err);
      try {
        await screenshot(page, '99-failure.png');
      } catch {
        // ignore screenshot failure
      }
      try {
        const state = await readVideoState(page);
        summary.failureState = state;
        summary.consoleErrors = telemetry.consoleErrors.slice(0, 10);
        summary.pageErrors = telemetry.pageErrors.slice(0, 5);
        summary.failedRequests = telemetry.failedRequests.slice(0, 10);
        summary.badResponses = telemetry.badResponses.slice(0, 10);
      } catch {
        // ignore
      }
      exitCode = 1;
    }
  } catch (err) {
    summary.error = err?.message || String(err);
    log(`ERROR ${summary.error}`);
    exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (!KEEP) {
      await server.stop();
      await fsp.rm(server.cacheDir, { recursive: true, force: true }).catch(() => {});
    } else {
      log(`Keeping app server running on ${server.base} (cache: ${server.cacheDir})`);
    }
  }

  summary.finishedAt = new Date().toISOString();
  const passed = summary.checks.filter((c) => c.ok).length;
  const failed = summary.checks.filter((c) => !c.ok).length;
  log(`\n${failed === 0 && exitCode === 0 ? 'VERIFY PASSED' : 'VERIFY FAILED'} — ${passed} passed, ${failed} failed, mode=${summary.mode}`);
  if (summary.screenshots.length > 0) log(`Screenshots: ${OUT_DIR}`);
  if (args.report) {
    await fsp.writeFile(args.report, JSON.stringify(summary, null, 2));
    log(`Report: ${args.report}`);
  }
  if (exitCode !== 0) {
    if (summary.error) log(`Failure: ${summary.error}`);
    if (summary.consoleErrors?.length) log(`Console errors: ${safeJson(summary.consoleErrors)}`);
    if (summary.pageErrors?.length) log(`Page errors: ${safeJson(summary.pageErrors)}`);
    if (summary.failedRequests?.length) log(`Failed requests: ${safeJson(summary.failedRequests)}`);
    if (summary.failureState) log(`Video state at failure: ${safeJson(summary.failureState)}`);
  }
  process.exitCode = exitCode;
}

main().catch((err) => {
  console.error(err?.stack || err);
  process.exitCode = 1;
});
