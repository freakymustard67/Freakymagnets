import crypto from 'node:crypto';
import { isSafeHttpUrl, safeFilename, streamSourceTier } from './torrent-parser.js';

export const DEFAULT_HDPLAY4U_BASE_URL = 'https://hdplay4u.net';
export const DEFAULT_HDPLAY4U_SALT = 'f7329be5140bfa12d1865b74cb5b39a310bf83344e86a977dce89065d549f926';
export const DEFAULT_HDPLAY4U_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB (pages are typically ~180-220 KiB)
const DEFAULT_MAX_POW_BUDGET = 500_000;
const IMDB_MOVIE_RE = /^(tt\d+)$/;
const IMDB_SERIES_RE = /^(tt\d+):(\d+):(\d+)$/;

function stripTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function originFromUrl(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return DEFAULT_HDPLAY4U_BASE_URL;
  }
}

/**
 * Parse a Stremio media request into an HDPlay4u watch/series URL.
 * Returns null when the ID is not an IMDb ID supported by HDPlay4u.
 */
export function parseImdbRequest(type, id, baseUrl = DEFAULT_HDPLAY4U_BASE_URL) {
  const base = stripTrailingSlash(baseUrl) || DEFAULT_HDPLAY4U_BASE_URL;
  const normalizedType = String(type || '').trim().toLowerCase();
  const normalizedId = String(id || '').trim();

  if (normalizedType === 'movie') {
    const match = IMDB_MOVIE_RE.exec(normalizedId);
    if (!match) return null;
    return {
      type: 'movie',
      imdbId: match[1],
      season: null,
      episode: null,
      pageUrl: `${base}/watch/${match[1]}`,
    };
  }

  if (normalizedType === 'series') {
    const match = IMDB_SERIES_RE.exec(normalizedId);
    if (!match) return null;
    const season = Number.parseInt(match[2], 10);
    const episode = Number.parseInt(match[3], 10);
    if (!Number.isInteger(season) || season < 0 || !Number.isInteger(episode) || episode < 1) {
      return null;
    }
    return {
      type: 'series',
      imdbId: match[1],
      season,
      episode,
      pageUrl: `${base}/series/${match[1]}/s-${pad2(season)}/ep-${pad2(episode)}`,
    };
  }

  return null;
}

/**
 * Extract a balanced JSON object literal starting at the first `{` at or after
 * `startIndex`, skipping braces that appear inside JSON string literals.
 */
export function extractJsonObjectAt(text, startIndex) {
  const start = text.indexOf('{', startIndex);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * Parse the `window.__PA_PLAY__ = {...};` JSON payload when present.
 */
export function extractPlayData(html) {
  const idx = html.indexOf('window.__PA_PLAY__');
  if (idx === -1) return null;
  const eqIdx = html.indexOf('=', idx);
  if (eqIdx === -1) return null;
  const jsonText = extractJsonObjectAt(html, eqIdx + 1);
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract the sealed `"k":{...}` object from either `window.__PA_PLAY__` or raw HTML.
 */
export function extractSealObject(html, playData = null) {
  if (playData?.k && typeof playData.k === 'object') {
    return playData.k;
  }
  const idx = html.indexOf('"k":{');
  if (idx === -1) return null;
  const jsonText = extractJsonObjectAt(html, idx + 4);
  if (!jsonText) return null;
  try {
    const parsed = JSON.parse(jsonText);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Proof of work: find integer `n` in `[0, budget)` such that
 * `sha256(s + decimal(n)) == target` (lowercase hex).
 */
export function solvePowNonce(s, target, budget = 150_000, { maxBudget = DEFAULT_MAX_POW_BUDGET } = {}) {
  const salt = String(s || '');
  const expectedHex = String(target || '').trim().toLowerCase();
  if (!salt || !/^[a-f0-9]{64}$/.test(expectedHex)) return null;
  const expected = Buffer.from(expectedHex, 'hex');
  const limit = Math.min(
    Math.max(0, Math.floor(Number(budget) || 0)),
    maxBudget,
  );
  for (let n = 0; n < limit; n += 1) {
    const digest = crypto.createHash('sha256').update(salt + n).digest();
    if (digest.equals(expected)) return n;
  }
  return null;
}

/**
 * Derive the 32-byte decryption key: `sha256(s + ":" + nonce + ":" + salt)`.
 */
export function deriveSealKey(s, nonce, salt = DEFAULT_HDPLAY4U_SALT) {
  return crypto.createHash('sha256').update(`${s}:${nonce}:${salt}`).digest();
}

/**
 * Decrypt the base64 ciphertext by XORing each 32-byte block `i` with
 * `sha256(key || uint32be(i))`.
 */
export function decryptSealPayload(key, b64) {
  const data = Buffer.from(String(b64 || ''), 'base64');
  const out = Buffer.alloc(data.length);
  const blockInput = Buffer.alloc(36);
  key.copy(blockInput, 0);

  for (let offset = 0; offset < data.length; offset += 32) {
    blockInput.writeUInt32BE(Math.floor(offset / 32), 32);
    const keystream = crypto.createHash('sha256').update(blockInput).digest();
    const end = Math.min(32, data.length - offset);
    for (let j = 0; j < end; j += 1) {
      out[offset + j] = data[offset + j] ^ keystream[j];
    }
  }
  return out;
}

/**
 * Parse a sealed patch list `[[["p", ...path], value], ...]` into resolved stream
 * URLs, fallback video_url, and fallback origins (`rv`).
 */
export function extractPatchedUrls(patches) {
  const streamUrls = new Map();
  let itemVideoUrl = '';
  const fallbackOrigins = [];

  if (!Array.isArray(patches)) {
    return { streamUrls, itemVideoUrl, fallbackOrigins };
  }

  for (const entry of patches) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [pathArr, value] = entry;
    if (!Array.isArray(pathArr)) continue;

    const last = pathArr[pathArr.length - 1];
    if (typeof value === 'string' && isSafeHttpUrl(value)) {
      if (pathArr[1] === 'streams' && Number.isInteger(pathArr[2]) && last === 'm3u8_url') {
        streamUrls.set(pathArr[2], value);
      } else if (last === 'video_url' && !itemVideoUrl) {
        itemVideoUrl = value;
      } else if (last === 'm3u8_url' && streamUrls.size === 0 && !itemVideoUrl) {
        itemVideoUrl = value;
      }
    } else if (last === 'rv' && Array.isArray(value)) {
      for (const origin of value) {
        if (typeof origin === 'string' && isSafeHttpUrl(origin)) {
          fallbackOrigins.push(originFromUrl(origin));
        }
      }
    }
  }

  return { streamUrls, itemVideoUrl, fallbackOrigins };
}

/**
 * Unseal an HDPlay4u watch/series HTML page into resolved stream entries.
 */
export function unsealHtml(html, { salt = DEFAULT_HDPLAY4U_SALT, maxPowBudget = DEFAULT_MAX_POW_BUDGET } = {}) {
  const playData = extractPlayData(html);
  const seal = extractSealObject(html, playData);
  if (!seal) {
    return { playData, seal: null, patches: null, streamUrls: new Map(), itemVideoUrl: '', fallbackOrigins: [] };
  }

  const nonce = solvePowNonce(seal.s, seal.c, seal.m, { maxBudget: maxPowBudget });
  if (nonce === null) {
    const err = new Error('HDPlay4u proof-of-work failed');
    err.statusCode = 502;
    err.publicMessage = 'HDPlay4u proof-of-work failed';
    throw err;
  }

  const key = deriveSealKey(seal.s, nonce, salt);
  const plaintext = decryptSealPayload(key, seal.b).toString('utf8');

  let patches;
  try {
    patches = JSON.parse(plaintext);
  } catch {
    const err = new Error('HDPlay4u unseal produced invalid JSON (salt may have rotated)');
    err.statusCode = 502;
    err.publicMessage = 'HDPlay4u unseal failed (salt may have rotated)';
    throw err;
  }

  const { streamUrls, itemVideoUrl, fallbackOrigins } = extractPatchedUrls(patches);
  return { playData, seal, patches, streamUrls, itemVideoUrl, fallbackOrigins };
}

function normalizeQualityLabel(raw) {
  const text = String(raw || '').toLowerCase();
  if (/\b(2160p|4k|uhd)\b/.test(text)) return '4K';
  if (/\b1440p\b/.test(text)) return '1440p';
  if (/\b1080p\b/.test(text)) return '1080p';
  if (/\b720p\b/.test(text)) return '720p';
  if (/\b480p\b/.test(text)) return '480p';
  if (/\b360p\b/.test(text)) return 'SD';
  return '';
}

function qualityScore(label) {
  switch (label) {
    case '4K': return 6;
    case '1440p': return 5;
    case '1080p': return 4;
    case '720p': return 3;
    case '480p': return 2;
    case 'SD': return 1;
    default: return 0;
  }
}

function pickBestQuality(qualities) {
  if (!Array.isArray(qualities) || qualities.length === 0) {
    return { best: 'Unknown', all: [] };
  }
  const labels = [];
  for (const q of qualities) {
    const raw = typeof q === 'string' ? q : (q?.slug || q?.label || (q?.height ? `${q.height}p` : ''));
    const normalized = normalizeQualityLabel(raw);
    if (normalized && !labels.includes(normalized)) labels.push(normalized);
  }
  labels.sort((a, b) => qualityScore(b) - qualityScore(a));
  return { best: labels[0] || 'Unknown', all: labels };
}

function extractLanguages(list) {
  if (!Array.isArray(list)) return [];
  const names = [];
  for (const entry of list) {
    const name = typeof entry === 'string' ? entry.trim() : String(entry?.name || entry?.code || '').trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

function hdplayJobIdFor(sourceUrl) {
  const hash = crypto.createHash('sha1').update(`hls:${sourceUrl}`).digest('hex');
  return `h-${hash}`;
}

function buildStreamObject({
  sourceUrl,
  meta,
  item,
  reqInfo,
  baseUrl,
  fallbackOrigins,
  signer,
}) {
  const origin = originFromUrl(baseUrl);
  const referer = `${origin}/`;
  const { best: quality, all: allQualities } = pickBestQuality(meta?.qualities || item?.qualities);
  const languages = extractLanguages(meta?.languages || item?.languages);
  const printName = String(meta?.print_name || item?.print_name || '').trim();
  const label = String(meta?.label || meta?.version_slug || '').trim();
  const baseTitle = String(item?.title || reqInfo.imdbId).trim();
  const tags = [
    allQualities.length > 1 ? allQualities.join('/') : (quality !== 'Unknown' ? quality : ''),
    printName,
    meta?.has_imax ? 'IMAX' : '',
    label,
    'HLS',
  ].filter(Boolean);

  const displayTitle = tags.length > 0 ? `${baseTitle} (${tags.join(' · ')})` : baseTitle;
  const filename = safeFilename(`${baseTitle}${quality !== 'Unknown' ? ` ${quality}` : ''}.m3u8`, `${reqInfo.imdbId}.m3u8`);
  const signedToken = signer
    ? signer.sign({ url: sourceUrl, referer, origin })
    : '';
  const proxyUrl = signedToken ? `/hls/master.m3u8?t=${encodeURIComponent(signedToken)}` : '';

  return {
    kind: 'hls',
    category: 'hls',
    sourceTier: streamSourceTier(`${printName} ${label} ${filename} ${displayTitle}`),
    isHls: true,
    format: 'hls',
    infoHash: null,
    fileIdx: null,
    url: proxyUrl || sourceUrl,
    proxyUrl,
    sourceUrl,
    headers: { Referer: referer, Origin: origin },
    fallbackOrigins,
    jobId: hdplayJobIdFor(sourceUrl),
    magnet: '',
    quality,
    hdr: '',
    codec: 'H.264',
    seeders: 0,
    sizeBytes: 0,
    sizeLabel: 'HLS',
    provider: 'HDPlay4u',
    providerId: 'hdplay4u',
    providerLabel: 'HDPlay4u',
    languages,
    filename,
    name: `HDPlay4u ${quality !== 'Unknown' ? quality : 'HLS'}`,
    title: displayTitle,
    rawName: `HDPlay4u\n${quality !== 'Unknown' ? quality : 'HLS'}`,
    rawTitle: [displayTitle, languages.length ? languages.join(', ') : '', printName].filter(Boolean).join('\n'),
  };
}

async function readResponseTextBounded(res, maxBytes) {
  const contentLength = Number.parseInt(res.headers?.get?.('content-length') || '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const err = new Error(`HDPlay4u page exceeded max size (${contentLength} > ${maxBytes} bytes)`);
    err.statusCode = 502;
    err.publicMessage = 'Upstream response too large';
    throw err;
  }

  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      const err = new Error(`HDPlay4u page exceeded max size (${maxBytes} bytes)`);
      err.statusCode = 502;
      err.publicMessage = 'Upstream response too large';
      throw err;
    }
    return text;
  }

  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error(`HDPlay4u page exceeded max size (${maxBytes} bytes)`);
        err.statusCode = 502;
        err.publicMessage = 'Upstream response too large';
        throw err;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Fetch and unseal HLS stream(s) from HDPlay4u for an IMDb movie or series episode.
 * Returns an empty array when the ID is non-IMDb or the title is not on HDPlay4u (404).
 */
export async function fetchHdplay4uStreams({
  type,
  id,
  baseUrl = DEFAULT_HDPLAY4U_BASE_URL,
  salt = DEFAULT_HDPLAY4U_SALT,
  timeoutMs = 10_000,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = globalThis.fetch,
  signer = null,
} = {}) {
  const reqInfo = parseImdbRequest(type, id, baseUrl);
  if (!reqInfo) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let html;
  try {
    const res = await fetchImpl(reqInfo.pageUrl, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'User-Agent': DEFAULT_HDPLAY4U_USER_AGENT,
      },
    });
    if (res.status === 404) return [];
    if (!res.ok) {
      const err = new Error(`HDPlay4u HTTP ${res.status} for ${reqInfo.pageUrl}`);
      err.name = 'UpstreamHttpError';
      err.status = res.status;
      err.upstreamStatus = res.status;
      err.statusCode = res.status === 429 ? 503 : 502;
      err.publicMessage = `Upstream returned HTTP ${res.status}`;
      throw err;
    }
    html = await readResponseTextBounded(res, maxResponseBytes);
  } catch (err) {
    if (err?.statusCode) throw err;
    if (controller.signal.aborted || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      const timeoutErr = new Error(`HDPlay4u request timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'UpstreamTimeoutError';
      timeoutErr.statusCode = 504;
      timeoutErr.publicMessage = 'Upstream request timed out';
      throw timeoutErr;
    }
    const netErr = new Error(`HDPlay4u request failed: ${err?.message || err}`);
    netErr.name = 'UpstreamNetworkError';
    netErr.statusCode = 502;
    netErr.publicMessage = 'Upstream request failed';
    netErr.cause = err;
    throw netErr;
  } finally {
    clearTimeout(timer);
  }

  const { playData, streamUrls, itemVideoUrl, fallbackOrigins } = unsealHtml(html, { salt });
  const item = playData?.item || {};
  const metaList = Array.isArray(playData?.streams) ? playData.streams : [];
  const results = [];
  const seenUrls = new Set();

  for (const [idx, url] of streamUrls.entries()) {
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    results.push(buildStreamObject({
      sourceUrl: url,
      meta: metaList[idx] || null,
      item,
      reqInfo,
      baseUrl,
      fallbackOrigins,
      signer,
    }));
  }

  if (results.length === 0 && itemVideoUrl && !seenUrls.has(itemVideoUrl)) {
    results.push(buildStreamObject({
      sourceUrl: itemVideoUrl,
      meta: metaList[0] || null,
      item,
      reqInfo,
      baseUrl,
      fallbackOrigins,
      signer,
    }));
  }

  return results;
}

export default {
  DEFAULT_HDPLAY4U_BASE_URL,
  DEFAULT_HDPLAY4U_SALT,
  parseImdbRequest,
  extractJsonObjectAt,
  extractPlayData,
  extractSealObject,
  solvePowNonce,
  deriveSealKey,
  decryptSealPayload,
  extractPatchedUrls,
  unsealHtml,
  fetchHdplay4uStreams,
};
