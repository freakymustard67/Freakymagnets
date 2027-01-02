import { hlsJobIdFor, parseStreamEntry, sortStreams } from './torrent-parser.js';
import { buildProviders, mergeProviderStreams, providerStreamUrl } from './providers.js';
import { DEFAULT_HDPLAY4U_SALT, fetchHdplay4uStreams } from './hdplay4u.js';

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

function upgradeDirectHlsStream(stream, signer) {
  if (!signer || stream.kind !== 'direct' || !stream.url) return stream;
  let pathname;
  try {
    pathname = new URL(stream.url).pathname;
  } catch {
    return stream;
  }
  if (!/\.m3u8$/i.test(pathname)) return stream;
  let proxyUrl;
  try {
    const token = signer.sign({ url: stream.url });
    proxyUrl = `/hls/master.m3u8?t=${encodeURIComponent(token)}`;
  } catch {
    return stream;
  }
  return {
    ...stream,
    kind: 'hls',
    category: 'hls',
    isHls: true,
    format: 'hls',
    sourceUrl: stream.url,
    proxyUrl,
    url: proxyUrl,
    jobId: hlsJobIdFor(stream.url),
    sizeLabel: stream.sizeLabel || 'HLS',
  };
}

export class UpstreamClient {
  constructor({
    cinemetaBaseUrl,
    torrentioBaseUrl,
    torrentioConfig = '',
    cometBaseUrl,
    hdhubBaseUrl = '',
    desiflixBaseUrl = '',
    hdplay4uBaseUrl = '',
    hdplay4uSalt = DEFAULT_HDPLAY4U_SALT,
    hlsSigner = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
  }) {
    this.cinemetaBaseUrl = String(cinemetaBaseUrl || '').replace(/\/+$/, '');
    this.torrentioBaseUrl = String(torrentioBaseUrl || '').replace(/\/+$/, '');
    this.torrentioConfig = String(torrentioConfig || '').trim().replace(/^\/+|\/+$/g, '');
    this.cometBaseUrl = String(cometBaseUrl || '').replace(/\/+$/, '');
    this.hdhubBaseUrl = String(hdhubBaseUrl || '').replace(/\/+$/, '');
    this.desiflixBaseUrl = String(desiflixBaseUrl || '').replace(/\/+$/, '');
    this.hdplay4uBaseUrl = String(hdplay4uBaseUrl || '').replace(/\/+$/, '');
    this.hdplay4uSalt = String(hdplay4uSalt || '').trim() || DEFAULT_HDPLAY4U_SALT;
    this.hlsSigner = hlsSigner;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.providers = buildProviders({
      torrentioBaseUrl: this.torrentioBaseUrl,
      torrentioConfig: this.torrentioConfig,
      cometBaseUrl: this.cometBaseUrl,
      hdhubBaseUrl: this.hdhubBaseUrl,
      desiflixBaseUrl: this.desiflixBaseUrl,
      hdplay4uBaseUrl: this.hdplay4uBaseUrl,
    });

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
   * Fetch streams from all configured providers in parallel (Torrentio, Comet,
   * HDHub, DesiFlix), tolerate individual provider failures, and merge/dedupe
   * the normalized results.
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

    const providers = this.providers || [];
    if (providers.length === 0) {
      throw new UpstreamValidationError('No stream providers configured', 502);
    }

    const settled = await Promise.allSettled(providers.map(async (provider) => {
      if (provider.kind === 'hdplay4u') {
        const streams = await fetchHdplay4uStreams({
          type: validType,
          id: validId,
          baseUrl: provider.baseUrl,
          salt: this.hdplay4uSalt,
          timeoutMs: this.timeoutMs,
          fetchImpl: this.fetchImpl,
          signer: this.hlsSigner,
        });
        return { provider, streams };
      }
      const url = providerStreamUrl(provider, validType, validId);
      const data = await this._fetchJson(url, this.timeoutMs);
      const rawStreams = Array.isArray(data?.streams) ? data.streams : [];
      const streams = rawStreams
        .map((item) => parseStreamEntry(item, {
          providerId: provider.id,
          providerLabel: provider.label,
        }))
        .filter(Boolean)
        .map((stream) => upgradeDirectHlsStream(stream, this.hlsSigner));
      return { provider, streams };
    }));

    const providerResults = [];
    const successfulEntries = [];
    const failures = [];

    settled.forEach((outcome, index) => {
      const provider = providers[index];
      if (outcome.status === 'fulfilled') {
        const { streams } = outcome.value;
        providerResults.push({
          provider: provider.id,
          id: provider.id,
          label: provider.label,
          ok: true,
          count: streams.length,
          error: null,
        });
        successfulEntries.push({ provider, streams });
      } else {
        const error = outcome.reason || new Error('Unknown error');
        const status = Number.isInteger(error.upstreamStatus) ? error.upstreamStatus : null;
        const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 502;
        const message = error.publicMessage || error.message || 'request failed';
        const reason = status ? `HTTP ${status}` : message;
        providerResults.push({
          provider: provider.id,
          id: provider.id,
          label: provider.label,
          ok: false,
          count: 0,
          error: reason,
          status,
          statusCode,
          message,
        });
        failures.push({ provider, error, reason, status, statusCode, message });
      }
    });

    if (successfulEntries.length === 0) {
      const ids = failures.map((f) => f.provider.id);
      const onlyTorrentioAndComet = ids.length === 2 && ids.includes('torrentio') && ids.includes('comet');
      const combined = new Error(
        `All stream providers failed: ${failures.map((f) => `${f.provider.label} (${f.reason})`).join('; ')}`,
      );
      combined.name = 'UpstreamProviderError';
      combined.statusCode = 502;
      combined.publicMessage = onlyTorrentioAndComet
        ? 'Both Torrentio and Comet failed'
        : 'All stream providers failed';
      combined.detail = {
        providers: failures.map((f) => ({
          provider: f.provider.id,
          status: f.status,
          statusCode: f.statusCode,
          message: f.message,
        })),
      };
      throw combined;
    }

    const streams = sortStreams(mergeProviderStreams(successfulEntries));
    const contributing = successfulEntries.filter((entry) => entry.streams.length > 0);

    let source;
    if (contributing.length === 1) source = contributing[0].provider.id;
    else if (contributing.length > 1) source = 'merged';
    else source = successfulEntries.length === 1 ? successfulEntries[0].provider.id : 'merged';

    let warning = null;
    if (failures.length > 0) {
      const failedText = failures.map((f) => `${f.provider.label} unavailable (${f.reason})`).join('; ');
      const okLabels = contributing.map((entry) => entry.provider.label);
      warning = `${failedText}; showing results from ${okLabels.length > 0 ? okLabels.join(', ') : 'remaining providers'}.`;
    }

    const result = {
      type: validType,
      id: validId,
      source,
      warning,
      providers: providerResults,
      count: streams.length,
      streams,
    };

    this.streamsCache.set(cacheKey, result, STREAMS_TTL_MS);
    return result;
  }
}

export default UpstreamClient;
