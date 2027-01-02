import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { isLoopbackHost, loadConfig, normalizePublicBaseUrl } from './config.js';
import { DiskCacheManager } from './cache.js';
import { UpstreamClient, UpstreamValidationError } from './upstream.js';
import { LeecherManager } from './leecher.js';
import { registerStremioRoutes } from './stremio.js';
import { createHlsSigner, registerHlsProxyRoutes } from './hls-proxy.js';
import { SseHub } from './sse.js';
import { OffloadManager } from './github-offload.js';
import { PoolManager } from './pool.js';
import { createRateLimitMiddleware, rateLimitKey } from './ratelimit.js';
import { createSessionManager, sanitizeNextPath, timingSafeEqualStrings } from './session.js';
import { isValidJobId } from './torrent-parser.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const SSE_INTERVAL_MS = 1500;
const SSE_HEARTBEAT_MS = 15_000;

function firstHeader(value) {
  let raw = value;
  if (Array.isArray(raw)) raw = raw[0];
  return String(raw || '').split(',')[0].trim();
}

export function sanitizeHostHeader(value) {
  const raw = firstHeader(value);
  if (!raw) return '';
  const ipv6 = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(raw);
  if (ipv6) {
    if (!ipv6[1]) return '';
    if (ipv6[2] !== undefined && Number(ipv6[2]) > 65535) return '';
    return raw.toLowerCase();
  }
  const hostPort = /^([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(raw);
  if (!hostPort) return '';
  if (hostPort[1].length > 253 || hostPort[1].includes('..')) return '';
  if (hostPort[1].split('.').some((label) => !label || label.startsWith('-') || label.endsWith('-'))) return '';
  if (hostPort[2] !== undefined && Number(hostPort[2]) > 65535) return '';
  return raw.toLowerCase();
}

export function sanitizeProto(value) {
  const raw = firstHeader(value).toLowerCase();
  return raw === 'http' || raw === 'https' ? raw : '';
}

export function resolveRequestProto(req) {
  if (req.socket?.encrypted) return 'https';
  const remote = req.socket?.remoteAddress || '';
  if (isLoopbackHost(remote)) {
    const forwarded = sanitizeProto(req.headers?.['x-forwarded-proto']);
    if (forwarded) return forwarded;
  }
  return 'http';
}

/**
 * Build the public base URL used in generated media links.
 * PUBLIC_BASE_URL wins when configured; otherwise forwarded headers are only
 * trusted from a loopback reverse proxy, and host/proto values are validated
 * (plus optional ALLOWED_HOSTS restriction) before being reflected.
 */
function stripHostPort(host) {
  return String(host || '').replace(/:\d+$/, '');
}

function hostMatchesAllowlist(host, allowedHosts) {
  const allow = Array.isArray(allowedHosts) ? allowedHosts : [];
  if (allow.length === 0) return true;
  return allow.some((entry) => {
    const normalized = sanitizeHostHeader(entry);
    if (!normalized) return false;
    return normalized === host || stripHostPort(normalized) === stripHostPort(host);
  });
}

export function derivePublicBaseUrl(req, configuredBaseUrl, { allowedHosts = [] } = {}) {
  const configured = normalizePublicBaseUrl(configuredBaseUrl);
  if (configured) return configured;

  const remote = req.socket?.remoteAddress || '';
  const fromLoopback = isLoopbackHost(remote);
  const proto = resolveRequestProto(req);
  const allow = Array.isArray(allowedHosts) ? allowedHosts : [];
  const candidates = [];
  if (fromLoopback) candidates.push(req.headers?.['x-forwarded-host']);
  candidates.push(req.headers?.host);

  for (const candidate of candidates) {
    const host = sanitizeHostHeader(candidate);
    if (!host) continue;
    if (!hostMatchesAllowlist(host, allow)) continue;
    return `${proto}://${host}`;
  }
  if (allow.length > 0) {
    const fallbackHost = sanitizeHostHeader(allow[0]) || 'localhost';
    return `${proto}://${fallbackHost}`;
  }
  return `${proto}://localhost`;
}

const FALLBACK_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Freakymagnets</title>
</head>
<body>
<main>
<h1>Sign in</h1>
<p>The login page assets (public/login.html) are not installed on this server yet.</p>
</main>
</body>
</html>
`;

function isQueryTokenAllowed(req) {
  const method = String(req.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
  // SSE clients (EventSource) cannot set headers; keep ?token= for GET /api/events.
  // /dl/* is public and no longer needs a query token.
  return fullPath === '/api/events';
}

function isMutatingMethod(req) {
  const method = String(req.method || '').toUpperCase();
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

function isPublicApiPath(fullPath) {
  return fullPath === '/api/health'
    || fullPath === '/api/auth'
    || fullPath.startsWith('/api/auth/');
}

function createAuthMiddleware({ accessToken, sessionManager, isSameOrigin }) {
  if (!accessToken) {
    return (_req, _res, next) => next();
  }
  return (req, res, next) => {
    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    if (isPublicApiPath(fullPath)) {
      next();
      return;
    }

    const authHeader = String(req.headers.authorization || '');
    let bearer = '';
    if (/^Bearer\s+/i.test(authHeader)) {
      bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    }
    const bearerValid = Boolean(bearer) && timingSafeEqualStrings(bearer, accessToken);

    let authMethod = '';
    if (bearerValid) {
      authMethod = 'bearer';
    } else if (sessionManager.verifyRequest(req)) {
      authMethod = 'session';
    } else if (isQueryTokenAllowed(req) && typeof req.query?.token === 'string') {
      const queryToken = req.query.token.trim();
      if (queryToken && timingSafeEqualStrings(queryToken, accessToken)) {
        authMethod = 'query';
      }
    }

    if (!authMethod) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="freakymagnets"');
      res.status(401).json({ error: 'Unauthorized: valid access token required' });
      return;
    }

    if (authMethod === 'session' && isMutatingMethod(req) && !isSameOrigin(req)) {
      res.status(403).json({ error: 'Cross-origin request rejected' });
      return;
    }
    next();
  };
}

function isSameOriginRequest(req, config) {
  const allowedOrigins = new Set();
  const addOrigin = (value) => {
    try {
      const url = new URL(String(value));
      if (url.protocol === 'http:' || url.protocol === 'https:') allowedOrigins.add(url.origin);
    } catch {
      // ignore invalid URLs
    }
  };
  addOrigin(derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] }));
  const host = sanitizeHostHeader(req.headers.host);
  if (host) {
    allowedOrigins.add(`http://${host}`);
    allowedOrigins.add(`https://${host}`);
  }
  const check = (value) => {
    if (!value) return true;
    const raw = String(value).trim();
    if (!raw || raw === 'null') return false;
    try {
      return allowedOrigins.has(new URL(raw).origin);
    } catch {
      return false;
    }
  };
  return check(req.headers.origin) && check(req.headers.referer);
}

/**
 * Create the Express app and backing managers.
 * Accepts optional overrides for testing.
 */
export function createApp({
  config = loadConfig(),
  publicDir = DEFAULT_PUBLIC_DIR,
  fetchImpl = globalThis.fetch,
  webTorrentFactory = null,
  maintenanceIntervalMs = 30_000,
  logger = console,
} = {}) {
  const cache = new DiskCacheManager({
    cacheDir: config.cacheDir,
    capBytes: config.cacheCapBytes,
    targetCapBytes: config.targetCapBytes,
    minFreeDiskBytes: config.minFreeDiskBytes,
    envCapBytes: config.cacheCapExplicit ? config.targetCapBytes : undefined,
    forceCap: config.cacheCapForced,
    autoEvict: Boolean(config.cacheAutoEvict),
    maintenanceIntervalMs,
  }).init();

  const hlsSigner = createHlsSigner(config.accessToken || '');

  const upstream = new UpstreamClient({
    cinemetaBaseUrl: config.cinemetaBaseUrl,
    torrentioBaseUrl: config.torrentioBaseUrl,
    torrentioConfig: config.torrentioConfig,
    cometBaseUrl: config.cometBaseUrl,
    hdhubBaseUrl: config.hdhubBaseUrl,
    desiflixBaseUrl: config.desiflixBaseUrl,
    hdplay4uBaseUrl: config.hdplay4uBaseUrl,
    hdplay4uSalt: config.hdplay4uSalt,
    hlsSigner,
    fetchImpl,
  });

  const leecher = new LeecherManager({
    cache,
    maxConns: config.maxConns,
    downloadLimit: config.downloadLimit,
    uploadLimit: config.uploadLimit,
    metadataTimeoutMs: config.metadataTimeoutMs,
    stallTimeoutMs: config.stallTimeoutMs ?? 120_000,
    maxConcurrentJobs: config.maxConcurrentJobs ?? 4,
    maxJobBytes: config.maxJobBytes ?? 0,
    trackerAllowlist: config.trackerAllowlist ?? [],
    maxConcurrentStreams: config.maxConcurrentStreams ?? 16,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs ?? 120_000,
    webTorrentFactory,
    fetchImpl,
    ffmpegPath: config.ffmpegPath || '',
  }).init();

  const offload = new OffloadManager({
    cache,
    leecher,
    config,
    logger,
  }).init();

  const pool = new PoolManager({
    cache,
    leecher,
    localLabel: process.env.POOL_LOCAL_LABEL || 'titanium (primary)',
    logger,
  }).init();

  const sseHub = new SseHub({
    buildSnapshot: (baseUrl) => JSON.stringify({
      jobs: leecher.listJobs(baseUrl),
      cache: cache.getStats({ includeEntries: true }),
      pool: pool.getSummary(),
    }),
    intervalMs: config.sseIntervalMs ?? SSE_INTERVAL_MS,
    heartbeatMs: SSE_HEARTBEAT_MS,
    maxClients: config.maxSseClients ?? 16,
  });

  const healthLimiter = createRateLimitMiddleware({
    max: config.rateLimitHealthPerMin ?? 240,
    message: 'Too many health check requests',
  });
  const apiLimiter = createRateLimitMiddleware({
    max: config.rateLimitApiPerMin ?? 240,
    message: 'Too many API requests',
  });
  const leechLimiter = createRateLimitMiddleware({
    max: config.rateLimitLeechPerMin ?? 30,
    message: 'Too many leech requests',
  });
  const dlLimiter = createRateLimitMiddleware({
    max: config.rateLimitDlPerMin ?? 600,
    message: 'Too many download requests',
  });
  const sseLimiter = createRateLimitMiddleware({
    max: config.rateLimitSsePerMin ?? 30,
    message: 'Too many event stream connections',
  });

  const maxStreamsPerIp = config.maxStreamsPerIp ?? 4;
  const activeStreamsByIp = new Map();
  const streamConcurrencyMiddleware = (req, res, next) => {
    if (req.method === 'HEAD' || !(maxStreamsPerIp > 0)) {
      next();
      return;
    }
    const key = rateLimitKey(req);
    const active = activeStreamsByIp.get(key) || 0;
    if (active >= maxStreamsPerIp) {
      res.setHeader('Retry-After', '2');
      res.status(429).json({
        error: `Too many concurrent streams from this client (max ${maxStreamsPerIp})`,
        code: 'STREAM_LIMIT_IP',
      });
      return;
    }
    activeStreamsByIp.set(key, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const nextCount = (activeStreamsByIp.get(key) || 1) - 1;
      if (nextCount <= 0) activeStreamsByIp.delete(key);
      else activeStreamsByIp.set(key, nextCount);
    };
    res.on('finish', release);
    res.on('close', release);
    res.on('error', release);
    next();
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  // Security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' https: data:; media-src 'self' https://*.mustard.loc.cc blob: data:; worker-src 'self' blob:; child-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    );
    if (resolveRequestProto(req) === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  // Strict JSON body limit
  app.use(express.json({ limit: '64kb' }));

  const authEnabled = Boolean(config.accessToken);
  const sessionManager = createSessionManager({
    accessToken: config.accessToken || '',
    sessionSecret: config.sessionSecret || '',
    ttlHours: config.sessionTtlHours,
  });
  const loginLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    max: config.rateLimitLoginPerMin ?? 5,
    message: 'Too many login attempts',
  });
  const isSecureRequest = (req) => resolveRequestProto(req) === 'https';

  const hasValidBearer = (req) => {
    if (!authEnabled) return false;
    const authHeader = String(req.headers.authorization || '');
    if (!/^Bearer\s+/i.test(authHeader)) return false;
    const provided = authHeader.replace(/^Bearer\s+/i, '').trim();
    return Boolean(provided) && timingSafeEqualStrings(provided, config.accessToken);
  };
  const isRequestAuthenticated = (req) => {
    if (!authEnabled) return true;
    if (hasValidBearer(req)) return true;
    return Boolean(sessionManager.verifyRequest(req));
  };
  const loginRedirectFor = (req) => `/login?next=${encodeURIComponent(sanitizeNextPath(req.originalUrl, '/'))}`;

  // Public auth endpoints (registered before the /api auth guard)
  app.get('/api/auth/session', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ authenticated: isRequestAuthenticated(req), authRequired: authEnabled });
  });

  app.post('/api/auth/login', loginLimiter, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!authEnabled) {
      res.json({ ok: true, authRequired: false });
      return;
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const provided = typeof body.token === 'string' ? body.token.trim() : '';
    if (!provided || !timingSafeEqualStrings(provided, config.accessToken)) {
      res.status(401).json({ error: 'Invalid access token' });
      return;
    }
    const remember = body.remember === true || body.remember === 'true' || body.remember === 1 || body.remember === '1';
    const sessionToken = sessionManager.createToken({ remember });
    res.setHeader('Set-Cookie', sessionManager.serializeCookie(sessionToken, {
      remember,
      secure: isSecureRequest(req),
    }));
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Set-Cookie', sessionManager.clearCookie({ secure: isSecureRequest(req) }));
    res.json({ ok: true });
  });

  // Cheap public liveness check (exempt from ACCESS_TOKEN; no disk/cache walk)
  app.get('/api/health', healthLimiter, (_req, res) => {
    res.json({
      ok: true,
      authRequired: authEnabled,
      uptimeSeconds: Math.floor(process.uptime()),
      jobsCount: leecher.jobs.size,
      poolMaintenancePaused: pool.isBusy(),
    });
  });

  app.use('/api', apiLimiter);
  app.use('/dl', dlLimiter);

  // Protect /api/* (except /api/health and /api/auth/*) when ACCESS_TOKEN is configured.
  // /dl/*, /hls/* and /stremio/* stay public or keep their own token models.
  const requireAuth = createAuthMiddleware({
    accessToken: config.accessToken || '',
    sessionManager,
    isSameOrigin: (req) => isSameOriginRequest(req, config),
  });
  app.use('/api', requireAuth);

  // Discovery endpoints
  app.get('/api/catalog/:type/:catalogId', async (req, res, next) => {
    try {
      const result = await upstream.fetchCatalog({
        type: req.params.type,
        catalogId: req.params.catalogId,
        search: req.query.search,
        genre: req.query.genre,
        skip: req.query.skip,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/meta/:type/:id', async (req, res, next) => {
    try {
      const result = await upstream.fetchMeta({
        type: req.params.type,
        id: req.params.id,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/streams/:type/:id', async (req, res, next) => {
    try {
      const result = await upstream.fetchStreams({
        type: req.params.type,
        id: req.params.id,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Leech / Job endpoints
  app.post('/api/leech', leechLimiter, async (req, res, next) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Request body must be a JSON object' });
        return;
      }
      if (!body.magnet && !body.infoHash && !body.url && !body.hlsToken) {
        res.status(400).json({ error: 'Provide "magnet", "infoHash", or "url"' });
        return;
      }

      const baseUrl = derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] });
      let resolved;
      if (body.hlsToken || body.kind === 'hls' || body.isHls) {
        let hlsInput = { ...body };
        let tokenToVerify = typeof body.hlsToken === 'string' ? body.hlsToken.trim() : '';
        if (!tokenToVerify && typeof body.url === 'string') {
          try {
            const parsed = new URL(body.url, baseUrl);
            if (parsed.pathname.startsWith('/hls/')) {
              tokenToVerify = parsed.searchParams.get('t') || '';
            }
          } catch {
            // fall through to URL validation
          }
        }
        if (tokenToVerify) {
          const verified = hlsSigner.verify(tokenToVerify);
          if (!verified) {
            res.status(400).json({ error: 'Invalid or expired HLS stream token' });
            return;
          }
          hlsInput = {
            ...hlsInput,
            url: verified.url,
            headers: {
              ...(verified.referer ? { Referer: verified.referer } : {}),
              ...(verified.origin ? { Origin: verified.origin } : {}),
            },
          };
        }
        resolved = await leecher.startHlsJob(hlsInput, baseUrl);
      } else if (body.url) {
        // Auto-detect our own signed /hls/master.m3u8?t=... URL or direct .m3u8 URL pasted into the modal
        let signedEntry = null;
        try {
          const parsed = new URL(String(body.url).trim(), baseUrl);
          if (parsed.pathname.startsWith('/hls/')) {
            const tok = parsed.searchParams.get('t') || '';
            signedEntry = hlsSigner.verify(tok);
            if (!signedEntry) {
              res.status(400).json({ error: 'Invalid or expired HLS stream token' });
              return;
            }
          }
        } catch {
          // handled by startDirectJob
        }
        if (signedEntry) {
          resolved = await leecher.startHlsJob({
            ...body,
            url: signedEntry.url,
            headers: {
              ...(signedEntry.referer ? { Referer: signedEntry.referer } : {}),
              ...(signedEntry.origin ? { Origin: signedEntry.origin } : {}),
            },
          }, baseUrl);
        } else if (/\.m3u8(?:$|[?#])/i.test(String(body.url).trim())) {
          resolved = await leecher.startHlsJob(body, baseUrl);
        } else {
          resolved = await leecher.startDirectJob(body, baseUrl);
        }
      } else {
        resolved = await leecher.startJob(body, baseUrl);
      }
      const { job, reused } = resolved;
      res.status(reused ? 200 : 202).json({ job, reused });
    } catch (err) {
      if (
        err.statusCode === 400 ||
        err.message?.includes('Invalid magnet') ||
        err.message?.includes('Invalid infoHash') ||
        err.message?.includes('Invalid URL') ||
        err.message?.includes('Invalid fileIdx') ||
        err.message?.includes('required')
      ) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  app.get('/api/jobs', (req, res) => {
    const baseUrl = derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] });
    res.json({
      jobs: leecher.listJobs(baseUrl),
      cache: cache.getStats({ includeEntries: true }),
      pool: pool.getSummary(),
    });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const id = req.params.id;
    if (!isValidJobId(id)) {
      res.status(400).json({ error: 'Invalid job ID' });
      return;
    }
    const baseUrl = derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] });
    const job = leecher.getJob(id, baseUrl);
    if (!job) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }
    res.json({ job });
  });

  app.delete('/api/jobs/:id', async (req, res, next) => {
    try {
      const id = req.params.id;
      if (!isValidJobId(id)) {
        res.status(400).json({ error: 'Invalid job ID' });
        return;
      }
      const cacheEntry = cache.getEntry(id);
      const record = cacheEntry?.offload || null;
      leecher.removeJob(id);
      if (record?.releaseTag) {
        await offload.deleteRemoteRelease(record);
      }
      if (cacheEntry?.storageNode?.nodeId || cacheEntry?.storageParts?.length) {
        await pool.deleteEntryFromPool(cacheEntry, id);
      }
      res.json({
        ok: true,
        cache: cache.getStats(),
      });
    } catch (err) {
      next(err);
    }
  });

  // SSE live updates (shared snapshot timer, capped clients, backpressure-aware)
  app.get('/api/events', sseLimiter, (req, res) => {
    if (sseHub.isFull()) {
      res.setHeader('Retry-After', '5');
      res.status(503).json({ error: 'Too many concurrent event stream clients', code: 'SSE_LIMIT' });
      return;
    }
    const baseUrl = derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] });
    sseHub.addClient(req, res, baseUrl);
  });

  // Cache endpoints
  app.get('/api/cache', (_req, res) => {
    res.json(cache.getStats({ includeEntries: true }));
  });

  app.delete('/api/cache/:id', async (req, res, next) => {
    try {
      const id = req.params.id;
      if (!isValidJobId(id)) {
        res.status(400).json({ error: 'Invalid cache ID' });
        return;
      }
      const cacheEntry = cache.getEntry(id);
      const record = cacheEntry?.offload || null;
      leecher.removeJob(id);
      if (record?.releaseTag) {
        await offload.deleteRemoteRelease(record);
      }
      if (cacheEntry?.storageNode?.nodeId || cacheEntry?.storageParts?.length) {
        await pool.deleteEntryFromPool(cacheEntry, id);
      }
      res.json({
        ok: true,
        cache: cache.getStats({ includeEntries: true }),
      });
    } catch (err) {
      next(err);
    }
  });

  const purgeOriginGuard = (req, res, next) => {
    if (!isSameOriginRequest(req, config)) {
      res.status(403).json({ error: 'Cross-origin request rejected' });
      return;
    }
    next();
  };

  const sendOffloadError = (res, next, err) => {
    if (err && Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500) {
      const body = { error: err.message };
      if (err.code) body.code = err.code;
      res.status(err.statusCode).json(body);
      return;
    }
    next(err);
  };

  // GitHub offload endpoints (encrypted chunked upload/restore via private repo Releases)
  app.get('/api/github/status', (_req, res) => {
    res.json(offload.getStatus());
  });

  app.post('/api/github/offload', purgeOriginGuard, (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const record = offload.requestOffload(id);
      res.status(202).json({ ok: true, offload: record });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/github/offload-all', purgeOriginGuard, (_req, res, next) => {
    try {
      const queued = offload.requestOffloadAll();
      res.status(202).json({ ok: true, queued });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/github/restore', purgeOriginGuard, (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const record = offload.requestRestore(id);
      res.status(202).json({ ok: true, offload: record });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  // Storage Pool endpoints (multi-box quota management & lossless file placement)
  app.get('/api/pool', async (req, res, next) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const status = refresh ? await pool.probeAll({ force: true }) : pool.getStatus();
      res.json(status);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/pool/probe', purgeOriginGuard, async (_req, res, next) => {
    try {
      res.json(await pool.probeAll({ force: true }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/pool/nodes', purgeOriginGuard, async (req, res, next) => {
    try {
      const node = await pool.addNode(req.body && typeof req.body === 'object' ? req.body : {});
      res.status(201).json({ ok: true, node, pool: pool.getStatus() });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.patch('/api/pool/nodes/:id', purgeOriginGuard, async (req, res, next) => {
    try {
      const node = await pool.updateNode(req.params.id, req.body && typeof req.body === 'object' ? req.body : {});
      res.json({ ok: true, node, pool: pool.getStatus(), cache: cache.getStats({ includeEntries: true }) });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.delete('/api/pool/nodes/:id', purgeOriginGuard, (req, res, next) => {
    try {
      const force = req.query.force === '1' || req.query.force === 'true';
      const result = pool.deleteNode(req.params.id, { force });
      res.json({ ...result, pool: pool.getStatus() });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/nodes/:id/probe', purgeOriginGuard, async (req, res, next) => {
    try {
      const node = await pool.probeNode(req.params.id, { force: true });
      res.json({ ok: true, node, pool: pool.getStatus() });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/bulk-quota', purgeOriginGuard, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const status = await pool.setBulkQuota({
        quotaGb: body.quotaGb,
        quotaBytes: body.quotaBytes,
        includeLocal: Boolean(body.includeLocal),
      });
      res.json({ ok: true, pool: status, cache: cache.getStats({ includeEntries: true }) });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/move', purgeOriginGuard, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const nodeId = typeof body.nodeId === 'string' && body.nodeId.trim() ? body.nodeId.trim() : null;
      const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds : null;
      const result = await pool.moveEntryToNode(id, nodeId, { targetNodeIds: nodeIds });
      res.json({ ...result, pool: pool.getStatus(), cache: cache.getStats({ includeEntries: true }) });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/pull', purgeOriginGuard, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const result = await pool.pullEntryToLocal(id);
      res.json({ ...result, pool: pool.getStatus(), cache: cache.getStats({ includeEntries: true }) });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/move-all', purgeOriginGuard, (_req, res, next) => {
    try {
      const { queued, status } = pool.moveAllLocalToPool();
      res.status(202).json({ ok: true, queued, pool: status });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/pool/settings', purgeOriginGuard, (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      if (body.autoPool !== undefined) pool.setAutoPool(Boolean(body.autoPool));
      if (Array.isArray(body.preferredNodeIds)) pool.setPreferredNodes(body.preferredNodeIds);
      res.json({ ok: true, pool: pool.getStatus() });
    } catch (err) {
      sendOffloadError(res, next, err);
    }
  });

  app.post('/api/cache/purge', purgeOriginGuard, (_req, res) => {
    const result = cache.purge({ protectedIds: leecher.getProtectedIds() });
    for (const id of result.removed) {
      leecher.jobs.delete(id);
    }
    res.json({
      ok: true,
      removed: result.removed,
      freedBytes: result.freedBytes,
      cache: result.stats ?? cache.getStats({ includeEntries: true }),
    });
  });

  // Direct HTTP streaming & downloads
  const handleStream = (req, res, next) => {
    const download = req.query.download === '1' || req.query.download === 'true';
    leecher.streamJob(req.params.id, req, res, { download }).catch(next);
  };

  app.route('/dl/:id').get(streamConcurrencyMiddleware, handleStream).head(handleStream);
  app.route('/dl/:id/:filename').get(streamConcurrencyMiddleware, handleStream).head(handleStream);

  // Signed HLS proxy for referer-gated / disguised-MIME streams (e.g. HDPlay4u)
  registerHlsProxyRoutes(app, {
    signer: hlsSigner,
    fetchImpl,
    dlLimiter,
  });

  // Stremio addon protocol (manifest, stream, catalog, meta, play)
  registerStremioRoutes(app, {
    config,
    upstream,
    leecher,
    deriveBaseUrl: (req) => derivePublicBaseUrl(req, config.publicBaseUrl, { allowedHosts: config.allowedHosts ?? [] }),
    apiLimiter,
    dlLimiter,
    streamConcurrencyMiddleware,
  });

  // Unknown API / DL routes return JSON 404 (never SPA index.html)
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });
  app.use('/dl', (_req, res) => {
    res.status(404).json({ error: 'Download endpoint not found' });
  });

  // Login page (public; redirects to the app when already authenticated)
  app.get(['/login', '/login/'], (req, res) => {
    if (isRequestAuthenticated(req)) {
      res.redirect(302, '/');
      return;
    }
    const loginPath = path.join(publicDir, 'login.html');
    if (fs.existsSync(loginPath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(loginPath, { dotfiles: "allow" });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(FALLBACK_LOGIN_HTML);
  });

  // Main app page guard: unauthenticated visitors are sent to /login?next=...
  const mainPageGuard = (req, res, next) => {
    if (authEnabled && !isRequestAuthenticated(req)) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, loginRedirectFor(req));
      return;
    }
    next();
  };
  const sendMainPage = (_req, res) => {
    const indexPath = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(indexPath, { dotfiles: "allow" });
      return;
    }
    res.status(404).json({ error: 'Not found' });
  };
  app.get(['/', '/index.html'], mainPageGuard, sendMainPage);

  // Static frontend assets (revalidate so deploys never pair new HTML with stale JS/CSS).
  // Served without auth so login.html/login.css/login.js load before sign-in.
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, {
      index: false,
      dotfiles: 'ignore',
      maxAge: 0,
      setHeaders: (res, filePath) => {
        if (/\.(?:html|js|mjs|css)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
      },
    }));
  }

  // SPA fallback (HTML shell is guarded when auth is enabled)
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    if (authEnabled && !isRequestAuthenticated(req)) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, loginRedirectFor(req));
      return;
    }
    const indexPath = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(indexPath, { dotfiles: "allow" });
      return;
    }
    res.status(404).json({ error: 'Not found' });
  });

  // Global error handler (never leak stack traces)
  app.use((err, _req, res, _next) => {
    if (res.headersSent) {
      console.error('[server] error after headers sent:', err?.message || err);
      if (!res.writableEnded) res.end();
      return;
    }
    if (err instanceof UpstreamValidationError) {
      res.status(err.statusCode || 400).json({ error: err.message });
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON payload' });
      return;
    }
    if (err?.type === 'entity.too.large') {
      res.status(413).json({ error: 'Payload too large (max 64kb)' });
      return;
    }
    const statusCode = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
    if (statusCode >= 500) {
      console.error('[server] error:', err?.message || err);
    }
    if (statusCode === 429) {
      res.setHeader('Retry-After', String(err?.retryAfterSeconds || 5));
    }
    const body = {
      error: statusCode >= 500 ? 'Internal server error' : (err?.message || 'Request failed'),
    };
    if (typeof err?.publicMessage === 'string' && err.publicMessage) {
      body.error = err.publicMessage;
    }
    if (err?.detail && typeof err.detail === 'object') {
      body.detail = err.detail;
    }
    res.status(statusCode).json(body);
  });

  return { app, cache, upstream, leecher, config, sseHub, offload, pool };
}

export function applyServerTimeouts(server, config = {}) {
  server.requestTimeout = config.requestTimeoutMs ?? 60_000;
  server.headersTimeout = config.headersTimeoutMs ?? 30_000;
  server.keepAliveTimeout = config.keepAliveTimeoutMs ?? 65_000;
  return server;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

function isBenignPeerCrashError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  if (code === 'UTP_ECONNRESET' || code === 'ECONNRESET' || code === 'EPIPE') return true;
  if (msg.includes('UTP_ECONNRESET')) return true;
  if (msg.includes("Cannot read properties of null (reading '_debugId')") && String(err.stack || '').includes('webtorrent')) {
    return true;
  }
  return false;
}

if (isMainModule()) {
  process.on('uncaughtException', (err) => {
    if (isBenignPeerCrashError(err)) {
      console.warn('[server] suppressed benign peer/webtorrent error:', err?.code || err?.message);
      return;
    }
    console.error('[server] fatal uncaughtException:', err);
    process.exit(1);
  });
  process.on('unhandledRejection', (err) => {
    if (isBenignPeerCrashError(err)) {
      console.warn('[server] suppressed benign peer/webtorrent rejection:', err?.code || err?.message);
      return;
    }
    console.error('[server] unhandledRejection:', err);
  });

  const { app, leecher, config, sseHub, pool } = createApp();
  if (config.accessTokenGenerated) {
    console.warn(
      `[server] HOST=${config.host} is non-loopback and ACCESS_TOKEN was not set; generated an ephemeral token for this run: ${config.accessToken}`,
    );
  }
  const server = app.listen(config.port, config.host, () => {
    const capGb = (config.cacheCapBytes / (1024 ** 3)).toFixed(2);
    console.log(
      `Freakymagnets listening on http://${config.host}:${config.port} ` +
      `(cache: ${config.cacheDir}, cap: ${capGb} GiB, auth: ${config.accessToken ? 'enabled' : 'disabled'})`,
    );
  });
  applyServerTimeouts(server, config);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] received ${signal}, shutting down gracefully...`);
    if (pool?.isBusy?.()) {
      console.log('[server] active pool transfer in progress — waiting for completion before exit...');
      await pool.waitForIdle(120_000);
    }
    sseHub.closeAll();
    server.close();
    try {
      await leecher.shutdown();
    } catch (err) {
      console.error('[server] shutdown error:', err?.message || err);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
