import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { isLoopbackHost, loadConfig, normalizePublicBaseUrl } from './config.js';
import { DiskCacheManager } from './cache.js';
import { UpstreamClient, UpstreamValidationError } from './upstream.js';
import { LeecherManager } from './leecher.js';
import { registerStremioRoutes } from './stremio.js';
import { createHlsSigner, registerHlsProxyRoutes } from './hls-proxy.js';
import { SseHub } from './sse.js';
import { createRateLimitMiddleware, rateLimitKey } from './ratelimit.js';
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

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest();
}

function isQueryTokenAllowed(req) {
  const method = String(req.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
  if (fullPath === '/api/events') return true;
  return fullPath === '/dl' || fullPath.startsWith('/dl/');
}

function createAuthMiddleware(accessToken) {
  if (!accessToken) {
    return (_req, _res, next) => next();
  }
  const expectedDigest = sha256(accessToken);
  return (req, res, next) => {
    const authHeader = String(req.headers.authorization || '');
    let provided = '';
    if (/^Bearer\s+/i.test(authHeader)) {
      provided = authHeader.replace(/^Bearer\s+/i, '').trim();
    } else if (isQueryTokenAllowed(req) && typeof req.query?.token === 'string') {
      provided = req.query.token.trim();
    }

    const valid = Boolean(provided) && crypto.timingSafeEqual(sha256(provided), expectedDigest);
    if (!valid) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="freakymagnets"');
      res.status(401).json({ error: 'Unauthorized: valid access token required' });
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

  const sseHub = new SseHub({
    buildSnapshot: (baseUrl) => JSON.stringify({
      jobs: leecher.listJobs(baseUrl),
      cache: cache.getStats({ includeEntries: true }),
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
      "default-src 'self'; img-src 'self' https: data:; media-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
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

  const requireAuth = createAuthMiddleware(config.accessToken);

  // Cheap public liveness check (exempt from ACCESS_TOKEN; no disk/cache walk)
  app.get('/api/health', healthLimiter, (_req, res) => {
    res.json({
      ok: true,
      authRequired: Boolean(config.accessToken),
      uptimeSeconds: Math.floor(process.uptime()),
      jobsCount: leecher.jobs.size,
    });
  });

  app.use('/api', apiLimiter);
  app.use('/dl', dlLimiter);

  // Protect remaining /api/* and /dl/* routes when ACCESS_TOKEN is configured
  app.use('/api', requireAuth);
  app.use('/dl', requireAuth);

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

  app.delete('/api/jobs/:id', (req, res) => {
    const id = req.params.id;
    if (!isValidJobId(id)) {
      res.status(400).json({ error: 'Invalid job ID' });
      return;
    }
    leecher.removeJob(id);
    res.json({
      ok: true,
      cache: cache.getStats(),
    });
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

  app.delete('/api/cache/:id', (req, res) => {
    const id = req.params.id;
    if (!isValidJobId(id)) {
      res.status(400).json({ error: 'Invalid cache ID' });
      return;
    }
    leecher.removeJob(id);
    res.json({
      ok: true,
      cache: cache.getStats({ includeEntries: true }),
    });
  });

  const purgeOriginGuard = (req, res, next) => {
    if (!isSameOriginRequest(req, config)) {
      res.status(403).json({ error: 'Cross-origin request rejected' });
      return;
    }
    next();
  };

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

  // Static frontend assets (revalidate so deploys never pair new HTML with stale JS/CSS)
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, {
      index: 'index.html',
      dotfiles: 'ignore',
      maxAge: 0,
      setHeaders: (res, filePath) => {
        if (/\.(?:html|js|mjs|css)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
      },
    }));
  }

  // SPA fallback
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const indexPath = path.join(publicDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      res.sendFile(indexPath);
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

  return { app, cache, upstream, leecher, config, sseHub };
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

if (isMainModule()) {
  const { app, leecher, config, sseHub } = createApp();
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
