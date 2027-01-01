import { parseStreamEntry, sortStreams } from './torrent-parser.js';

const CATALOG_TTL_MS = 5 * 60 * 1000;
const META_TTL_MS = 10 * 60 * 1000;
const STREAMS_TTL_MS = 2 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;

const ALLOWED_TYPES = new Set(['movie', 'series']);
const SAFE_CATALOG_ID_RE = /^[a-zA-Z0-9._-]+$/;
const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9:._-]+$/;

class TtlCache {
  constructor(maxEntries = 500) {
    this.map = new Map();
    this.maxEntries = maxEntries;
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.map.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value, ttlMs) {
    if (this.map.size >= this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  clear() {
    this.map.clear();
  }
}

export class UpstreamValidationError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'UpstreamValidationError';
    this.statusCode = statusCode;
  }
}

function mapUpstreamHttpStatus(status) {
  if (status === 404) return 404;
  if (status === 429) return 503;
  return 502;
}

export class UpstreamClient {
  constructor({
    cinemetaBaseUrl,
    torrentioBaseUrl,
    torrentioConfig = '',
    cometBaseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  }) {
    this.cinemetaBaseUrl = String(cinemetaBaseUrl || '').replace(/\/+$/, '');
    this.torrentioBaseUrl = String(torrentioBaseUrl || '').replace(/\/+$/, '');
    this.torrentioConfig = String(torrentioConfig || '').trim().replace(/^\/+|\/+$/g, '');
    this.cometBaseUrl = String(cometBaseUrl || '').replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;

    this.catalogCache = new TtlCache(300);
    this.metaCache = new TtlCache(400);
    this.streamsCache = new TtlCache(400);
  }

  _validateType(type) {
    const normalized = String(type || '').trim().toLowerCase();
    if (!ALLOWED_TYPES.has(normalized)) {
      throw new UpstreamValidationError('Invalid media type: must be "movie" or "series"', 400);
    }
    return normalized;
  }

  async _fetchJson(url, timeoutMs = this.timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Freakymagnets/1.0',
        },
      });
      if (!res.ok) {
        const err = new Error(`Upstream HTTP ${res.status} for ${url}`);
        err.name = 'UpstreamHttpError';
        err.status = res.status;
        err.upstreamStatus = res.status;
        err.statusCode = mapUpstreamHttpStatus(res.status);
        err.publicMessage = `Upstream returned HTTP ${res.status}`;
        throw err;
      }
      return await res.json();
    } catch (err) {
      if (err?.statusCode) throw err;
      if (controller.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
        const timeoutErr = new Error(`Upstream request timed out after ${timeoutMs}ms for ${url}`);
        timeoutErr.name = 'UpstreamTimeoutError';
        timeoutErr.statusCode = 504;
        timeoutErr.publicMessage = 'Upstream request timed out';
        throw timeoutErr;
      }
      const networkErr = new Error(`Upstream request failed for ${url}: ${err?.message || err}`);
      networkErr.name = 'UpstreamNetworkError';
      networkErr.statusCode = 502;
      networkErr.publicMessage = 'Upstream request failed';
      networkErr.cause = err;
      throw networkErr;
    } finally {
      clearTimeout(timer);
    }
  }

  _normalizeMetaSummary(item, fallbackType) {
    if (!item || typeof item !== 'object') return null;
    const rawYear = item.year ?? item.releaseInfo ?? '';
    return {
      id: String(item.id || item.imdb_id || ''),
      imdbId: String(item.imdb_id || item.id || ''),
      type: String(item.type || fallbackType || 'movie'),
      name: String(item.name || 'Untitled'),
      poster: String(item.poster || ''),
      background: String(item.background || ''),
      logo: String(item.logo || ''),
      year: rawYear ? String(rawYear) : '',
      releaseInfo: item.releaseInfo ? String(item.releaseInfo) : '',
      imdbRating: item.imdbRating ? String(item.imdbRating) : '',
      genres: Array.isArray(item.genres) ? item.genres.map(String) : (Array.isArray(item.genre) ? item.genre.map(String) : []),
      description: String(item.description || ''),
      runtime: String(item.runtime || ''),
    };
  }

  _normalizeVideo(video, idx) {
    if (!video || typeof video !== 'object') return null;
    const season = Number.isFinite(Number(video.season)) ? Number(video.season) : 0;
    const episode = Number.isFinite(Number(video.episode ?? video.number))
      ? Number(video.episode ?? video.number)
      : idx + 1;
    return {
      id: String(video.id || ''),
      title: String(video.title || video.name || `Episode ${episode}`),
      season,
      episode,
      overview: String(video.overview || video.description || ''),
      released: String(video.released || video.firstAired || ''),
      thumbnail: String(video.thumbnail || ''),
    };
  }

  /**
   * Fetch catalog from Cinemeta using extra segment syntax:
   * /catalog/{type}/{catalogId}/{extra}.json
   */
  async fetchCatalog({ type, catalogId = 'top', search = '', genre = '', skip = 0 } = {}) {
    const validType = this._validateType(type);
    const validCatalogId = String(catalogId || 'top').trim();
    if (!SAFE_CATALOG_ID_RE.test(validCatalogId)) {
      throw new UpstreamValidationError('Invalid catalogId', 400);
    }

    const extras = [];
    const trimmedSearch = String(search || '').trim();
    const trimmedGenre = String(genre || '').trim();
    const skipNum = Number.parseInt(String(skip ?? 0), 10);

    if (trimmedSearch) {
      extras.push(`search=${encodeURIComponent(trimmedSearch)}`);
    }
    if (trimmedGenre) {
      extras.push(`genre=${encodeURIComponent(trimmedGenre)}`);
    }
    if (Number.isFinite(skipNum) && skipNum > 0) {
      extras.push(`skip=${skipNum}`);
    }

    const extraPath = extras.length > 0 ? `/${extras.join('&')}` : '';
    const url = `${this.cinemetaBaseUrl}/catalog/${validType}/${encodeURIComponent(validCatalogId)}${extraPath}.json`;

    const cached = this.catalogCache.get(url);
    if (cached) return cached;

    const data = await this._fetchJson(url);
    const rawMetas = Array.isArray(data?.metas) ? data.metas : [];
    const metas = rawMetas
      .map((item) => this._normalizeMetaSummary(item, validType))
      .filter((m) => m && m.id);

    const hasMore = typeof data?.hasMore === 'boolean'
      ? data.hasMore
      : (rawMetas.length >= 20 && !trimmedSearch);

    const result = {
      type: validType,
      catalogId: validCatalogId,
      metas,
      hasMore,
      skip: Number.isFinite(skipNum) && skipNum > 0 ? skipNum : 0,
    };

    this.catalogCache.set(url, result, CATALOG_TTL_MS);
    return result;
  }

  /**
   * Fetch full item metadata from Cinemeta /meta/{type}/{id}.json
   */
  async fetchMeta({ type, id } = {}) {
    const validType = this._validateType(type);
    const validId = String(id || '').trim();
    if (!validId || !SAFE_MEDIA_ID_RE.test(validId)) {
      throw new UpstreamValidationError('Invalid media id', 400);
    }

    const url = `${this.cinemetaBaseUrl}/meta/${validType}/${encodeURIComponent(validId)}.json`;
    const cached = this.metaCache.get(url);
    if (cached) return cached;

    const data = await this._fetchJson(url);
    const raw = data?.meta;
    if (!raw || typeof raw !== 'object') {
      throw new UpstreamValidationError('Metadata not found', 404);
    }

    const summary = this._normalizeMetaSummary(raw, validType);
    const videos = Array.isArray(raw.videos)
      ? raw.videos
        .map((v, i) => this._normalizeVideo(v, i))
        .filter((v) => v && v.id)
        .sort((a, b) => {
          if (a.season !== b.season) return a.season - b.season;
          return a.episode - b.episode;
        })
      : [];

    const result = {
      meta: {
        ...summary,
        cast: Array.isArray(raw.cast) ? raw.cast.map(String) : [],
        director: Array.isArray(raw.director) ? raw.director.map(String) : [],
        writer: Array.isArray(raw.writer) ? raw.writer.map(String) : [],
        country: String(raw.country || ''),
        awards: String(raw.awards || ''),
        videos,
      },
    };

    this.metaCache.set(url, result, META_TTL_MS);
    return result;
  }

  /**
   * Fetch streams from Torrentio first, automatically falling back to Comet
   * if Torrentio fails (network error, timeout, 429, 5xx) or returns empty on error.
   */
  async fetchStreams({ type, id } = {}) {
    const validType = this._validateType(type);
    const validId = String(id || '').trim();
    if (!validId || !SAFE_MEDIA_ID_RE.test(validId)) {
      throw new UpstreamValidationError('Invalid media id', 400);
    }

    const cacheKey = `${validType}:${validId}`;
    const cached = this.streamsCache.get(cacheKey);
    if (cached) return cached;

    const torrentioPrefix = this.torrentioConfig ? `/${this.torrentioConfig}` : '';
    const torrentioUrl = `${this.torrentioBaseUrl}${torrentioPrefix}/stream/${validType}/${encodeURIComponent(validId)}.json`;
    const cometUrl = `${this.cometBaseUrl}/stream/${validType}/${encodeURIComponent(validId)}.json`;

    let source = 'torrentio';
    let warning = null;
    let streams = [];
    let torrentioError = null;

    try {
      const data = await this._fetchJson(torrentioUrl, this.timeoutMs);
      const rawStreams = Array.isArray(data?.streams) ? data.streams : [];
      streams = sortStreams(
        rawStreams.map((item) => parseStreamEntry(item)).filter(Boolean),
      );
    } catch (err) {
      torrentioError = err;
    }

    if (torrentioError || streams.length === 0) {
      try {
        const fallbackData = await this._fetchJson(cometUrl, this.timeoutMs);
        const rawFallback = Array.isArray(fallbackData?.streams) ? fallbackData.streams : [];
        const parsedFallback = sortStreams(
          rawFallback.map((item) => parseStreamEntry(item)).filter(Boolean),
        );

        if (torrentioError) {
          source = 'comet';
          const reason = torrentioError.status
            ? `HTTP ${torrentioError.status}`
            : (torrentioError.publicMessage || torrentioError.message);
          warning = `Torrentio unavailable (${reason}); showing Comet results.`;
          streams = parsedFallback;
        } else if (parsedFallback.length > 0) {
          source = 'comet';
          warning = 'Torrentio returned no streams; showing Comet fallback results.';
          streams = parsedFallback;
        }
      } catch (cometErr) {
        if (torrentioError) {
          const combined = new Error(`Both Torrentio and Comet failed: ${torrentioError.message}; ${cometErr.message}`);
          combined.name = 'UpstreamProviderError';
          combined.statusCode = 502;
          combined.publicMessage = 'Both Torrentio and Comet failed';
          combined.detail = {
            providers: [
              {
                provider: 'torrentio',
                status: Number.isInteger(torrentioError.upstreamStatus) ? torrentioError.upstreamStatus : null,
                statusCode: Number.isInteger(torrentioError.statusCode) ? torrentioError.statusCode : 502,
                message: torrentioError.publicMessage || torrentioError.message,
              },
              {
                provider: 'comet',
                status: Number.isInteger(cometErr.upstreamStatus) ? cometErr.upstreamStatus : null,
                statusCode: Number.isInteger(cometErr.statusCode) ? cometErr.statusCode : 502,
                message: cometErr.publicMessage || cometErr.message,
              },
            ],
          };
          throw combined;
        }
        // Torrentio succeeded with empty list; ignore Comet failure
      }
    }

    const result = {
      type: validType,
      id: validId,
      source,
      warning,
      count: streams.length,
      streams,
    };

    this.streamsCache.set(cacheKey, result, STREAMS_TTL_MS);
    return result;
  }
}

export default UpstreamClient;
