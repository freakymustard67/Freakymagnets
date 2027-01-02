import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DEFAULT_DESIFLIX_BASE_URL, DEFAULT_HDHUB_BASE_URL } from './providers.js';
import { DEFAULT_HDPLAY4U_BASE_URL, DEFAULT_HDPLAY4U_SALT } from './hdplay4u.js';
import { DEFAULT_SESSION_TTL_HOURS } from './session.js';

export const GiB = 1024 ** 3;
export const MiB = 1024 ** 2;
export const GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES = 2_000_000_000;
export const GITHUB_OFFLOAD_MAX_CHUNK_BYTES = 2147483648 - 1024;
export const GITHUB_OFFLOAD_DEFAULT_API_URL = 'https://api.github.com';
export const GITHUB_OFFLOAD_DEFAULT_UPLOADS_URL = 'https://uploads.github.com';

const MIN_CAP_BYTES = 2 * GiB;
const MAX_AUTO_CAP_BYTES = 50 * GiB;
const AUTO_HEADROOM_BYTES = 12 * GiB;
const HARD_HEADROOM_BYTES = 4 * GiB;
const DEFAULT_MIN_FREE_BYTES = 5 * GiB;

/**
 * Load .env file if present using Node's built-in loader (Node >= 20.12 / 24).
 */
export function loadDotEnv(envPath = path.resolve(process.cwd(), '.env')) {
  try {
    if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
      process.loadEnvFile(envPath);
    }
  } catch {
    // Ignore missing or unreadable .env files
  }
}

function findExistingAncestor(targetPath) {
  let current = path.resolve(targetPath);
  while (true) {
    try {
      if (fs.existsSync(current)) return current;
    } catch {
      // continue walking upward
    }
    const parent = path.dirname(current);
    if (parent === current) return path.sep;
    current = parent;
  }
}

/**
 * Detect free & total disk bytes for the filesystem backing `dirPath`.
 * Prefers `fs.statfsSync`, falling back to `df -Pk`.
 */
export function detectDiskStats(dirPath) {
  const probePath = findExistingAncestor(dirPath);

  if (typeof fs.statfsSync === 'function') {
    try {
      const stats = fs.statfsSync(probePath);
      const blockSize = Number(stats.bsize) || Number(stats.frsize) || 4096;
      const totalDiskBytes = Math.max(0, Math.floor(Number(stats.blocks) * blockSize));
      const freeDiskBytes = Math.max(0, Math.floor(Number(stats.bavail ?? stats.bfree) * blockSize));
      if (totalDiskBytes > 0) {
        return { freeDiskBytes, totalDiskBytes, source: 'statfs' };
      }
    } catch {
      // fall through to df
    }
  }

  try {
    const out = execFileSync('df', ['-Pk', probePath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    const lines = out.trim().split('\n');
    if (lines.length >= 2) {
      const parts = lines[lines.length - 1].trim().split(/\s+/);
      const totalKb = Number(parts[1]);
      const availKb = Number(parts[3]);
      if (Number.isFinite(totalKb) && Number.isFinite(availKb) && totalKb > 0) {
        return {
          totalDiskBytes: Math.floor(totalKb * 1024),
          freeDiskBytes: Math.max(0, Math.floor(availKb * 1024)),
          source: 'df',
        };
      }
    }
  } catch {
    // ignore df failure
  }

  return {
    freeDiskBytes: 20 * GiB,
    totalDiskBytes: 50 * GiB,
    source: 'fallback',
  };
}

/**
 * Measure actual allocated bytes inside `dirPath` (ignores symlinks,
 * `cache-meta.json`, and `*.tmp` files). Clamps `stat.blocks * 512` to `<= stat.size`
 * so sparse pre-allocated torrent files are never overcounted.
 */
export function measureAllocatedDirBytes(dirPath, { ignoreMeta = true } = {}) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const dirent of entries) {
    if (dirent.isSymbolicLink()) continue;
    const name = dirent.name;
    if (ignoreMeta && (name === 'cache-meta.json' || name.endsWith('.tmp'))) {
      continue;
    }
    const fullPath = path.join(dirPath, name);
    if (dirent.isDirectory()) {
      total += measureAllocatedDirBytes(fullPath, { ignoreMeta: false });
    } else if (dirent.isFile()) {
      try {
        const st = fs.statSync(fullPath);
        if (Number.isFinite(st.blocks) && st.blocks >= 0 && st.size > 0) {
          total += st.blocks > 0 ? Math.min(st.size, st.blocks * 512) : 0;
        } else {
          total += st.size;
        }
      } catch {
        // file may have been removed concurrently
      }
    }
  }
  return total;
}

/**
 * Pure cache cap computation helper.
 * Adds `existingCacheBytes` back to `freeDiskBytes` so restarting with an already
 * populated cache does NOT shrink the cap and immediately evict existing downloads.
 * Auto formula: min(50 GiB, max(2 GiB, (freeDiskBytes + existingCacheBytes) - 12 GiB)).
 * Explicit override is clamped to <= max(2 GiB, effectiveFree - 4 GiB) unless force=true.
 */
export function computeCacheCap({
  freeDiskBytes,
  totalDiskBytes,
  existingCacheBytes = 0,
  envCapBytes,
  envCapGb,
  force = false,
  envMinFreeBytes,
}) {
  const safeFree = Number.isFinite(freeDiskBytes) && freeDiskBytes >= 0 ? Math.floor(freeDiskBytes) : 0;
  const safeExisting = Number.isFinite(existingCacheBytes) && existingCacheBytes >= 0
    ? Math.floor(existingCacheBytes)
    : 0;
  const effectiveFree = safeFree + safeExisting;
  const safeTotal = Number.isFinite(totalDiskBytes) && totalDiskBytes >= 0 ? Math.floor(totalDiskBytes) : 0;

  const autoCapBytes = Math.min(
    MAX_AUTO_CAP_BYTES,
    Math.max(MIN_CAP_BYTES, effectiveFree - AUTO_HEADROOM_BYTES),
  );

  let targetCapBytes = autoCapBytes;
  let isExplicit = false;

  if (envCapBytes !== undefined && envCapBytes !== null && envCapBytes !== '') {
    const parsed = Number(envCapBytes);
    if (Number.isFinite(parsed) && parsed > 0) {
      targetCapBytes = Math.floor(parsed);
      isExplicit = true;
    }
  } else if (envCapGb !== undefined && envCapGb !== null && envCapGb !== '') {
    const parsedGb = Number(envCapGb);
    if (Number.isFinite(parsedGb) && parsedGb > 0) {
      targetCapBytes = Math.floor(parsedGb * GiB);
      isExplicit = true;
    }
  }

  let capBytes = targetCapBytes;
  let clamped = false;

  if (isExplicit && !force) {
    const maxSafeBytes = Math.max(MIN_CAP_BYTES, effectiveFree - HARD_HEADROOM_BYTES);
    if (capBytes > maxSafeBytes) {
      capBytes = maxSafeBytes;
      clamped = true;
    }
  }

  const defaultMinFree = safeTotal > 0
    ? Math.min(DEFAULT_MIN_FREE_BYTES, Math.floor(safeTotal * 0.1))
    : DEFAULT_MIN_FREE_BYTES;

  let minFreeDiskBytes = defaultMinFree;
  if (envMinFreeBytes !== undefined && envMinFreeBytes !== null && envMinFreeBytes !== '') {
    const parsed = Number(envMinFreeBytes);
    if (Number.isFinite(parsed) && parsed >= 0) {
      minFreeDiskBytes = Math.floor(parsed);
    }
  }

  return {
    capBytes,
    targetCapBytes,
    autoCapBytes,
    minFreeDiskBytes,
    freeDiskBytes: safeFree,
    totalDiskBytes: safeTotal,
    isExplicit,
    clamped,
    force: Boolean(force),
  };
}

function parseIntOrDefault(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stripTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function clampGithubOffloadChunkBytes(value) {
  const parsed = parseIntOrDefault(value, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
  if (!Number.isFinite(parsed) || parsed <= 0) return GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES;
  return Math.min(parsed, GITHUB_OFFLOAD_MAX_CHUNK_BYTES);
}

export function normalizeGithubOffloadRepo(value) {
  return String(value || '').trim().replace(/^\/+|\/+$/g, '');
}

export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return false;
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (value === '::1') return true;
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) return mapped.startsWith('127.');
  }
  if (net.isIP(value) === 4) return value.startsWith('127.');
  return false;
}

export function normalizePublicBaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${pathname}`;
  } catch {
    return '';
  }
}

/**
 * Load application configuration from env with optional overrides.
 */
export function loadConfig(env = process.env, { skipDotEnv = false } = {}) {
  if (!skipDotEnv && env === process.env) {
    loadDotEnv();
  }

  const cacheDir = path.resolve(process.cwd(), env.CACHE_DIR || './data/cache');
  const disk = detectDiskStats(cacheDir);
  const existingCacheBytes = measureAllocatedDirBytes(cacheDir, { ignoreMeta: true });
  const forceCap = env.CACHE_CAP_FORCE === '1' || String(env.CACHE_CAP_FORCE || '').toLowerCase() === 'true';

  const capInfo = computeCacheCap({
    freeDiskBytes: disk.freeDiskBytes,
    totalDiskBytes: disk.totalDiskBytes,
    existingCacheBytes,
    envCapBytes: env.CACHE_CAP_BYTES,
    envCapGb: env.CACHE_CAP_GB,
    force: forceCap,
    envMinFreeBytes: env.MIN_FREE_DISK_BYTES,
  });

  const downloadLimitRaw = parseIntOrDefault(env.WEBTORRENT_DOWNLOAD_LIMIT, -1);
  const uploadLimitRaw = parseIntOrDefault(env.WEBTORRENT_UPLOAD_LIMIT, -1);

  const host = (env.HOST || '127.0.0.1').trim() || '127.0.0.1';
  let accessToken = (env.ACCESS_TOKEN || '').trim();
  let accessTokenGenerated = false;
  if (env.ACCESS_TOKEN !== undefined && String(env.ACCESS_TOKEN).length > 0 && !accessToken) {
    console.warn('[config] ACCESS_TOKEN is blank after trimming; treating as unset');
  }
  if (!isLoopbackHost(host) && !accessToken) {
    accessToken = crypto.randomBytes(24).toString('base64url');
    accessTokenGenerated = true;
  }

  const rawPublicBaseUrl = env.PUBLIC_BASE_URL || '';
  const publicBaseUrl = normalizePublicBaseUrl(rawPublicBaseUrl);
  if (String(rawPublicBaseUrl).trim() && !publicBaseUrl) {
    console.warn('[config] PUBLIC_BASE_URL is invalid (must be an http/https URL without credentials); ignoring');
  }

  const sessionTtlRaw = parseIntOrDefault(env.SESSION_TTL_HOURS, DEFAULT_SESSION_TTL_HOURS);
  const sessionTtlHours = sessionTtlRaw > 0 ? sessionTtlRaw : DEFAULT_SESSION_TTL_HOURS;
  const sessionSecret = String(env.SESSION_SECRET || '').trim();

  return {
    port: parseIntOrDefault(env.PORT, 8080),
    host,
    publicBaseUrl,
    accessToken,
    accessTokenGenerated,
    sessionSecret,
    sessionTtlHours,
    allowedHosts: String(env.ALLOWED_HOSTS || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),

    cacheDir,
    cacheCapBytes: capInfo.capBytes,
    targetCapBytes: capInfo.targetCapBytes,
    autoCapBytes: capInfo.autoCapBytes,
    minFreeDiskBytes: capInfo.minFreeDiskBytes,
    freeDiskBytes: capInfo.freeDiskBytes,
    totalDiskBytes: capInfo.totalDiskBytes,
    cacheCapForced: capInfo.force,
    cacheCapClamped: capInfo.clamped,
    cacheCapExplicit: capInfo.isExplicit,
    cacheAutoEvict: env.CACHE_AUTO_EVICT === '1' || String(env.CACHE_AUTO_EVICT || '').toLowerCase() === 'true',
    diskSource: disk.source,

    githubOffloadToken: String(env.GITHUB_OFFLOAD_TOKEN || '').trim(),
    githubOffloadRepo: normalizeGithubOffloadRepo(env.GITHUB_OFFLOAD_REPO),
    githubOffloadPassphrase: String(env.GITHUB_OFFLOAD_PASSPHRASE || ''),
    githubOffloadChunkBytes: clampGithubOffloadChunkBytes(env.GITHUB_OFFLOAD_CHUNK_BYTES),
    githubOffloadMaxChunkBytes: GITHUB_OFFLOAD_MAX_CHUNK_BYTES,
    githubOffloadApiUrl: stripTrailingSlash(env.GITHUB_OFFLOAD_API_URL || GITHUB_OFFLOAD_DEFAULT_API_URL),
    githubOffloadUploadsUrl: stripTrailingSlash(env.GITHUB_OFFLOAD_UPLOADS_URL || GITHUB_OFFLOAD_DEFAULT_UPLOADS_URL),

    torrentioBaseUrl: stripTrailingSlash(env.TORRENTIO_BASE_URL || 'https://torrentio.strem.fun'),
    torrentioConfig: String(env.TORRENTIO_CONFIG || '').trim().replace(/^\/+|\/+$/g, ''),
    cometBaseUrl: stripTrailingSlash(env.COMET_BASE_URL || 'https://comet.elfhosted.com'),
    hdhubBaseUrl: stripTrailingSlash(env.HDHUB_BASE_URL || DEFAULT_HDHUB_BASE_URL),
    desiflixBaseUrl: stripTrailingSlash(env.DESIFLIX_BASE_URL || DEFAULT_DESIFLIX_BASE_URL),
    hdplay4uBaseUrl: (() => {
      const raw = String(env.HDPLAY4U_BASE_URL ?? '').trim();
      if (env.HDPLAY4U_ENABLED === '0' || String(env.HDPLAY4U_ENABLED || '').toLowerCase() === 'false') return '';
      if (/^(off|none|disabled|false|0)$/i.test(raw)) return '';
      return stripTrailingSlash(raw || DEFAULT_HDPLAY4U_BASE_URL);
    })(),
    hdplay4uSalt: String(env.HDPLAY4U_SALT || '').trim() || DEFAULT_HDPLAY4U_SALT,
    ffmpegPath: String(env.FFMPEG_PATH || '').trim(),
    cinemetaBaseUrl: stripTrailingSlash(env.CINEMETA_BASE_URL || 'https://v3-cinemeta.strem.io'),
    stremioPlayWaitMs: Math.max(0, parseIntOrDefault(env.STREMIO_PLAY_WAIT_MS, 60000)),

    maxConns: Math.max(10, parseIntOrDefault(env.WEBTORRENT_MAX_CONNS, 80)),
    downloadLimit: downloadLimitRaw > 0 ? downloadLimitRaw : -1,
    uploadLimit: uploadLimitRaw > 0 ? uploadLimitRaw : -1,
    metadataTimeoutMs: Math.max(5000, parseIntOrDefault(env.METADATA_TIMEOUT_MS, 90000)),
    stallTimeoutMs: Math.max(5000, parseIntOrDefault(env.STALL_TIMEOUT_MS, 120000)),

    maxConcurrentJobs: Math.min(100, Math.max(1, parseIntOrDefault(env.MAX_CONCURRENT_JOBS, 4))),
    maxJobBytes: Math.max(0, parseIntOrDefault(env.MAX_JOB_BYTES, 0)),
    trackerAllowlist: String(env.TRACKER_ALLOWLIST || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),

    maxSseClients: Math.min(200, Math.max(1, parseIntOrDefault(env.MAX_SSE_CLIENTS, 16))),
    sseIntervalMs: Math.max(200, parseIntOrDefault(env.SSE_INTERVAL_MS, 1500)),
    rateLimitLeechPerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_LEECH_PER_MIN, 30)),
    rateLimitApiPerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_API_PER_MIN, 240)),
    rateLimitDlPerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_DL_PER_MIN, 600)),
    rateLimitSsePerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_SSE_PER_MIN, 30)),
    rateLimitHealthPerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_HEALTH_PER_MIN, 240)),
    rateLimitLoginPerMin: Math.max(0, parseIntOrDefault(env.RATE_LIMIT_LOGIN_PER_MIN, 5)),

    maxConcurrentStreams: Math.min(1000, Math.max(1, parseIntOrDefault(env.MAX_CONCURRENT_STREAMS, 16))),
    maxStreamsPerIp: Math.min(100, Math.max(1, parseIntOrDefault(env.MAX_STREAMS_PER_IP, 4))),
    streamIdleTimeoutMs: (() => {
      const parsed = parseIntOrDefault(env.STREAM_IDLE_TIMEOUT_MS, 120000);
      return parsed <= 0 ? 0 : Math.max(1000, parsed);
    })(),
    requestTimeoutMs: Math.max(1000, parseIntOrDefault(env.REQUEST_TIMEOUT_MS, 60000)),
    headersTimeoutMs: Math.max(1000, parseIntOrDefault(env.HEADERS_TIMEOUT_MS, 30000)),
    keepAliveTimeoutMs: Math.max(1000, parseIntOrDefault(env.KEEPALIVE_TIMEOUT_MS, 65000)),
  };
}

export const config = loadConfig();
export default config;
