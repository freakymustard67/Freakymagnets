import crypto from 'node:crypto';
import { isDirectJobId, isValidJobId } from './torrent-parser.js';

const ADDON_ID = 'community.freakymagnets';
const ADDON_VERSION = '1.0.0';

function sha256(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest();
}

function timingSafeEquals(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function stripJsonSuffix(value) {
  return String(value || '').replace(/\.json$/i, '');
}

function encodePayload(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodePayload(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseMediaMeta(type, id) {
  const meta = {
    type,
    imdbId: '',
    season: null,
    episode: null,
  };
  if (type === 'series') {
    const match = /^(tt\d+):(\d+):(\d+)$/.exec(id);
    if (match) {
      meta.imdbId = match[1];
      meta.season = Number.parseInt(match[2], 10);
      meta.episode = Number.parseInt(match[3], 10);
    }
  } else if (/^tt\d+$/.test(id)) {
    meta.imdbId = id;
  }
  return meta;
}

export function buildManifest() {
  return {
    id: ADDON_ID,
    version: ADDON_VERSION,
    name: 'Freakymagnets',
    description: 'Self-hosted torrent and direct-link streaming server. Results are leeched/downloaded into the Freakymagnets cache and served from /dl.',
    resources: ['catalog', 'meta', 'stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [
      {
        type: 'movie',
        id: 'freakymagnets-cache',
        name: 'Freakymagnets Cache',
        extra: [{ name: 'search', isRequired: false }],
      },
      {
        type: 'series',
        id: 'freakymagnets-cache',
        name: 'Freakymagnets Cache',
        extra: [{ name: 'search', isRequired: false }],
      },
    ],
    behaviorHints: { configurable: false },
  };
}

/**
 * Register the Stremio addon protocol routes under /stremio.
 * Supports token-less paths, /stremio/<token>/... paths, ?token= on GET/HEAD,
 * and Bearer auth, matching the server's ACCESS_TOKEN rules.
 */
export function registerStremioRoutes(app, {
  config,
  upstream,
  leecher,
  deriveBaseUrl,
  apiLimiter = null,
  dlLimiter = null,
  streamConcurrencyMiddleware = null,
}) {
  const accessToken = config.accessToken || '';
  const playWaitMs = Number.isFinite(config.stremioPlayWaitMs) ? config.stremioPlayWaitMs : 60_000;

  app.use('/stremio', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const addonAuth = (req, res, next) => {
    if (!accessToken) {
      next();
      return;
    }
    const method = String(req.method || '').toUpperCase();
    const authHeader = String(req.headers.authorization || '');
    let provided = '';
    if (/^Bearer\s+/i.test(authHeader)) {
      provided = authHeader.replace(/^Bearer\s+/i, '').trim();
    } else if (typeof req.params.token === 'string' && req.params.token) {
      provided = req.params.token.trim();
    } else if ((method === 'GET' || method === 'HEAD') && typeof req.query?.token === 'string') {
      provided = req.query.token.trim();
    }
    if (!provided || !timingSafeEquals(provided, accessToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="freakymagnets"');
      res.status(401).json({ error: 'Unauthorized: valid access token required' });
      return;
    }
    next();
  };

  const playToken = (req) => {
    if (!accessToken) return '';
    if (typeof req.params.token === 'string' && req.params.token) return req.params.token;
    if (typeof req.query?.token === 'string' && req.query.token) return req.query.token;
    const authHeader = String(req.headers.authorization || '');
    if (/^Bearer\s+/i.test(authHeader)) return authHeader.replace(/^Bearer\s+/i, '').trim();
    return accessToken;
  };

  const manifestHandler = (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildManifest());
  };

  const streamHandler = async (req, res, next) => {
    try {
      const type = String(req.params.type || '').toLowerCase();
      const id = stripJsonSuffix(req.params.id);
      const result = await upstream.fetchStreams({ type, id });
      const baseUrl = deriveBaseUrl(req);
      const token = playToken(req);
      const tokenPrefix = token ? `/${encodeURIComponent(token)}` : '';
      const meta = parseMediaMeta(type, id);

      const streams = result.streams.map((stream) => {
        const providerLabel = stream.providerLabel || stream.provider || 'Stream';
        const qualityParts = [stream.quality, stream.hdr, stream.codec].filter(Boolean).join(' ');
        const titleLines = [
          stream.kind === 'hls' ? (stream.title || stream.filename) : stream.filename,
          [qualityParts, stream.sizeLabel, stream.seeders > 0 ? `👤 ${stream.seeders}` : ''].filter(Boolean).join(' | '),
          stream.languages?.length ? stream.languages.join(', ') : '',
        ].filter(Boolean);

        // HLS streams (e.g. HDPlay4u) are served directly through the signed HLS proxy
        // with Referer/Origin headers and proper MIME types instead of /stremio/play.
        if (stream.kind === 'hls') {
          const hlsUrl = stream.proxyUrl
            ? `${baseUrl}${stream.proxyUrl}`
            : stream.url;
          return {
            name: `Freakymagnets · ${providerLabel}`,
            description: titleLines.join('\n'),
            url: hlsUrl,
            behaviorHints: {
              filename: stream.filename,
              notWebReady: false,
              bingeGroup: `freakymagnets-hls-${stream.quality || 'auto'}`,
            },
          };
        }

        const payload = stream.kind === 'direct'
          ? {
            k: 'direct',
            u: stream.url,
            fn: stream.filename,
            t: stream.title,
            ty: type,
            imdb: meta.imdbId,
            s: meta.season,
            e: meta.episode,
          }
          : {
            k: 'torrent',
            fn: stream.filename,
            t: stream.title,
            ty: type,
            imdb: meta.imdbId,
            s: meta.season,
            e: meta.episode,
          };
        const params = new URLSearchParams();
        params.set('p', encodePayload(payload));
        const playUrl = `${baseUrl}/stremio${tokenPrefix}/play/${stream.jobId}/${encodeURIComponent(stream.filename)}?${params.toString()}`;

        const behaviorHints = {
          filename: stream.filename,
          notWebReady: false,
          bingeGroup: `freakymagnets-${stream.kind}-${stream.quality || 'auto'}`,
        };
        if (stream.sizeBytes > 0) behaviorHints.videoSize = stream.sizeBytes;

        return {
          name: `Freakymagnets · ${providerLabel}`,
          description: titleLines.join('\n'),
          url: playUrl,
          behaviorHints,
        };
      });

      res.setHeader('Cache-Control', 'no-store');
      res.json({ streams });
    } catch (err) {
      next(err);
    }
  };

  const catalogHandler = (req, res, next) => {
    try {
      const type = String(req.params.type || '').toLowerCase();
      if (type !== 'movie' && type !== 'series') {
        res.status(400).json({ error: 'Invalid media type' });
        return;
      }
      const catalogId = stripJsonSuffix(req.params.id);
      if (catalogId !== 'freakymagnets-cache') {
        res.status(404).json({ metas: [] });
        return;
      }
      const search = String(req.query.search || '').trim().toLowerCase();
      const metas = leecher
        .listJobs('')
        .filter((job) => job.status === 'ready')
        .filter((job) => !job.type || job.type === type)
        .filter((job) => !search || String(job.title || job.filename || '').toLowerCase().includes(search))
        .map((job) => ({
          id: job.imdbId || job.id,
          type: job.type || type,
          name: job.title || job.filename || job.id,
          poster: job.poster || undefined,
          description: job.filename || '',
        }));
      res.setHeader('Cache-Control', 'no-store');
      res.json({ metas });
    } catch (err) {
      next(err);
    }
  };

  const metaHandler = async (req, res, next) => {
    try {
      const type = String(req.params.type || '').toLowerCase();
      const id = stripJsonSuffix(req.params.id);
      const result = await upstream.fetchMeta({ type, id });
      res.setHeader('Cache-Control', 'no-store');
      res.json({ meta: result.meta });
    } catch (err) {
      if (err?.status === 404 || err?.statusCode === 404 || err?.name === 'UpstreamValidationError') {
        res.status(404).json({ meta: null });
        return;
      }
      next(err);
    }
  };

  const playHandler = async (req, res, next) => {
    try {
      const id = req.params.id;
      if (!isValidJobId(id)) {
        res.status(400).json({ error: 'Invalid job ID' });
        return;
      }
      const payload = decodePayload(req.query.p);
      const baseUrl = deriveBaseUrl(req);
      const download = req.query.download === '1' || req.query.download === 'true';
      const common = {
        filename: payload?.fn || req.params.filename || undefined,
        title: payload?.t || payload?.fn || undefined,
        type: payload?.ty || '',
        imdbId: payload?.imdb || '',
        season: payload?.s ?? null,
        episode: payload?.e ?? null,
      };

      if (isDirectJobId(id)) {
        if (!payload?.u) {
          res.status(400).json({ error: 'Missing direct stream payload' });
          return;
        }
        await leecher.startDirectJob({ url: payload.u, ...common }, baseUrl);
        if (playWaitMs > 0) {
          await leecher.waitForJob(id, { timeoutMs: playWaitMs });
        }
        await leecher.streamJob(id, req, res, { download });
        return;
      }

      const dash = id.lastIndexOf('-');
      const infoHash = id.slice(0, dash);
      const idxPart = id.slice(dash + 1);
      const fileIdx = idxPart === 'auto' ? null : Number.parseInt(idxPart, 10);
      await leecher.startJob({ infoHash, fileIdx, ...common }, baseUrl);
      if (playWaitMs > 0) {
        await leecher.waitForJob(id, {
          timeoutMs: playWaitMs,
          until: (job) => job.status !== 'resolving',
        });
      }
      await leecher.streamJob(id, req, res, { download });
    } catch (err) {
      next(err);
    }
  };

  const apiMiddlewares = apiLimiter ? [apiLimiter] : [];
  const playMiddlewares = [
    ...(dlLimiter ? [dlLimiter] : []),
    ...(streamConcurrencyMiddleware ? [streamConcurrencyMiddleware] : []),
  ];

  const routes = [
    ['/stremio/manifest.json', manifestHandler, apiMiddlewares],
    ['/stremio/:token/manifest.json', manifestHandler, apiMiddlewares],
    ['/stremio/stream/:type/:id', streamHandler, apiMiddlewares],
    ['/stremio/:token/stream/:type/:id', streamHandler, apiMiddlewares],
    ['/stremio/catalog/:type/:id', catalogHandler, apiMiddlewares],
    ['/stremio/:token/catalog/:type/:id', catalogHandler, apiMiddlewares],
    ['/stremio/meta/:type/:id', metaHandler, apiMiddlewares],
    ['/stremio/:token/meta/:type/:id', metaHandler, apiMiddlewares],
    ['/stremio/play/:id', playHandler, playMiddlewares],
    ['/stremio/play/:id/:filename', playHandler, playMiddlewares],
    ['/stremio/:token/play/:id', playHandler, playMiddlewares],
    ['/stremio/:token/play/:id/:filename', playHandler, playMiddlewares],
  ];

  for (const [routePath, handler, middlewares] of routes) {
    app.get(routePath, addonAuth, ...middlewares, handler);
  }

  app.use('/stremio', (_req, res) => {
    res.status(404).json({ error: 'Stremio addon endpoint not found' });
  });
}

export default registerStremioRoutes;
