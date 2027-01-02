import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { isSafeHttpUrl } from './torrent-parser.js';
import { DEFAULT_HDPLAY4U_USER_AGENT } from './hdplay4u.js';

const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024; // 4 MiB
const MAX_REDIRECTS = 5;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 45_000;
const MAX_PLAYLIST_FETCH_MS = 5 * 60_000;
const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function hmacKeyFromSecret(secret) {
  if (secret && String(secret).trim()) {
    return crypto.createHash('sha256').update(`hls-proxy:${String(secret).trim()}`).digest();
  }
  return crypto.randomBytes(32);
}

/**
 * Create a stateless HMAC-SHA256 signer/verifier for HLS proxy URLs.
 * Every signed token authorizes only a single safe public http(s) URL
 * (plus optional Referer/Origin headers), preventing open-proxy / SSRF abuse.
 */
export function createHlsSigner(secret = '', { ttlMs = DEFAULT_TOKEN_TTL_MS } = {}) {
  const key = hmacKeyFromSecret(secret);

  const signPayload = (encoded) => crypto.createHmac('sha256', key).update(encoded).digest('base64url');

  return {
    sign({ url, referer = '', origin = '' }) {
      if (!isSafeHttpUrl(url)) {
        throw new Error('Refusing to sign unsafe HLS URL');
      }
      const exp = ttlMs > 0 ? Date.now() + ttlMs : 0;
      const body = { u: url };
      if (referer) body.r = referer;
      if (origin) body.o = origin;
      if (exp > 0) body.e = exp;
      const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
      return `${encoded}.${signPayload(encoded)}`;
    },

    verify(token) {
      if (typeof token !== 'string' || !token) return null;
      const dot = token.indexOf('.');
      if (dot <= 0 || dot === token.length - 1) return null;
      const encoded = token.slice(0, dot);
      const sig = token.slice(dot + 1);
      const expected = signPayload(encoded);
      const sigBuf = Buffer.from(sig, 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return null;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      } catch {
        return null;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.u !== 'string') return null;
      if (parsed.e && Number(parsed.e) > 0 && Date.now() > Number(parsed.e)) return null;
      if (!isSafeHttpUrl(parsed.u)) return null;
      return {
        url: parsed.u,
        referer: typeof parsed.r === 'string' ? parsed.r : '',
        origin: typeof parsed.o === 'string' ? parsed.o : '',
      };
    },
  };
}

function makeProxyHref(targetUrl, baseUrl, { signer, proxyPath, referer, origin }) {
  let resolved;
  try {
    resolved = new URL(targetUrl, baseUrl).href;
  } catch {
    return null;
  }
  if (!isSafeHttpUrl(resolved)) return null;
  const token = signer.sign({ url: resolved, referer, origin });
  return `${proxyPath}?t=${encodeURIComponent(token)}`;
}

/**
 * Rewrite all URI references inside an HLS playlist (`.m3u8`) so every
 * child playlist, audio track, subtitle, key, init map, and media segment
 * routes back through the signed proxy endpoint.
 */
const AUDIO_CODEC_RE = /^(?:mp4a|ac-3|ec-3|ac-4|opus|vorbis|flac|alac|mp3|dts[cehl]?|mha[12]|mhm1|ulaw|alaw)\b/i;
const SNIFF_BYTES = 16;

function ensureStreamInfAudioCodec(line) {
  if (!/^#EXT-X-STREAM-INF:/i.test(line)) return line;
  if (!/\bAUDIO="[^"]*"/.test(line)) return line;
  const match = /\bCODECS="([^"]*)"/.exec(line);
  if (!match) return line;
  const codecs = match[1].split(',').map((c) => c.trim()).filter(Boolean);
  if (codecs.some((c) => AUDIO_CODEC_RE.test(c))) return line;
  const updated = `${match[1]},mp4a.40.2`;
  return line.replace(match[0], `CODECS="${updated}"`);
}

export function rewriteM3u8(text, baseUrl, {
  signer,
  proxyPath = '/hls/proxy',
  referer = '',
  origin = '',
} = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      const withCodec = trimmed.startsWith('#EXT-X-STREAM-INF') ? ensureStreamInfAudioCodec(line) : line;
      return withCodec.replace(/URI="([^"]+)"/g, (full, rawUri) => {
        const next = makeProxyHref(rawUri, baseUrl, { signer, proxyPath, referer, origin });
        return next ? `URI="${next}"` : full;
      });
    }
    const next = makeProxyHref(trimmed, baseUrl, { signer, proxyPath, referer, origin });
    return next || line;
  });
  return rewritten.join('\n');
}

function sniffContentType(buf, upstreamType) {
  if (buf.length >= 7) {
    const head = buf.subarray(0, 16).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return 'application/vnd.apple.mpegurl; charset=utf-8';
    if (head.startsWith('WEBVTT')) return 'text/vtt; charset=utf-8';
  }
  if (buf.length >= 1 && buf[0] === 0x47) {
    // MPEG-TS sync byte (confirm 188-byte stride when buffer allows)
    if (buf.length < 189 || buf[188] === 0x47) return 'video/mp2t';
  }
  if (buf.length >= 8) {
    const box = buf.subarray(4, 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp') return 'video/mp4';
  }
  const clean = String(upstreamType || '').split(';')[0].trim().toLowerCase();
  if (
    clean.startsWith('video/') ||
    clean.startsWith('audio/') ||
    clean === 'application/vnd.apple.mpegurl' ||
    clean === 'application/x-mpegurl' ||
    clean === 'text/vtt'
  ) {
    return upstreamType;
  }
  return 'application/octet-stream';
}

function isLikelyPlaylist(buf) {
  if (buf.length < 7) return false;
  const head = buf.subarray(0, 32).toString('utf8').replace(/^\uFEFF/, '').trimStart();
  return head.startsWith('#EXTM3U');
}

function readAtLeast(reader, minBytes, onChunk) {
  const chunks = [];
  let total = 0;
  let done = false;
  return (async () => {
    while (total < minBytes) {
      const result = await reader.read();
      if (result.done) {
        done = true;
        break;
      }
      const chunk = Buffer.from(result.value);
      chunks.push(chunk);
      total += chunk.length;
      if (onChunk) onChunk();
    }
    return { chunks, total, done };
  })();
}

function isAntiHotlinkRedirect(fromUrl, toUrl) {
  try {
    const toHost = new URL(toUrl).hostname.toLowerCase();
    const fromHost = new URL(fromUrl).hostname.toLowerCase();
    if (toHost !== fromHost && (toHost === 'google.com' || toHost === 'www.google.com')) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

async function fetchWithSafeRedirects(targetUrl, {
  method,
  headers,
  signal,
  fetchImpl,
}) {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isSafeHttpUrl(currentUrl)) {
      const err = new Error('Blocked redirect to unsafe URL');
      err.statusCode = 502;
      throw err;
    }
    const res = await fetchImpl(currentUrl, {
      method,
      headers,
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) return { res, finalUrl: currentUrl };
      const nextUrl = new URL(location, currentUrl).href;
      if (isAntiHotlinkRedirect(currentUrl, nextUrl)) {
        const err = new Error('Upstream rejected request with anti-hotlink redirect');
        err.statusCode = 502;
        throw err;
      }
      await res.body?.cancel?.().catch(() => {});
      currentUrl = nextUrl;
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  const err = new Error('Too many redirects from upstream HLS server');
  err.statusCode = 502;
  throw err;
}

/**
 * Register the signed HLS proxy routes (`/hls/master.m3u8` and `/hls/proxy`).
 */
export function registerHlsProxyRoutes(app, {
  signer,
  fetchImpl = globalThis.fetch,
  dlLimiter = null,
  timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
} = {}) {
  if (!signer) throw new Error('HLS signer is required');

  app.use('/hls', (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, Content-Type');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const handler = async (req, res) => {
    const token = typeof req.query?.t === 'string' ? req.query.t : '';
    const entry = signer.verify(token);
    if (!entry) {
      res.status(403).json({ error: 'Invalid or expired HLS proxy token' });
      return;
    }

    const controller = new AbortController();
    let timer = null;
    const armIdle = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), timeoutMs);
    };
    const clearIdle = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const hardTimer = setTimeout(() => controller.abort(), MAX_PLAYLIST_FETCH_MS);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();
    armIdle();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.on('close', onClose);

    try {
      const upstreamHeaders = {
        'User-Agent': DEFAULT_HDPLAY4U_USER_AGENT,
        Accept: '*/*',
      };
      if (entry.referer) upstreamHeaders.Referer = entry.referer;
      if (entry.origin) upstreamHeaders.Origin = entry.origin;
      if (typeof req.headers.range === 'string' && req.headers.range) {
        upstreamHeaders.Range = req.headers.range;
      }

      const { res: upstreamRes, finalUrl } = await fetchWithSafeRedirects(entry.url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: upstreamHeaders,
        signal: controller.signal,
        fetchImpl,
      });

      if (!upstreamRes.ok) {
        await upstreamRes.body?.cancel?.().catch(() => {});
        res.status(upstreamRes.status === 404 ? 404 : 502).json({
          error: `Upstream HLS returned HTTP ${upstreamRes.status}`,
        });
        return;
      }

      const upstreamType = upstreamRes.headers?.get?.('content-type') || '';

      if (req.method === 'HEAD') {
        clearIdle();
        clearTimeout(hardTimer);
        req.off('close', onClose);
        const contentLength = upstreamRes.headers?.get?.('content-length');
        const acceptRanges = upstreamRes.headers?.get?.('accept-ranges');
        const isManifestPath = req.path.endsWith('/master.m3u8') || /\.m3u8$/i.test(new URL(finalUrl).pathname);
        res.status(upstreamRes.status);
        res.setHeader(
          'Content-Type',
          isManifestPath ? 'application/vnd.apple.mpegurl; charset=utf-8' : sniffContentType(Buffer.alloc(0), upstreamType),
        );
        if (contentLength && !isManifestPath) res.setHeader('Content-Length', contentLength);
        if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }

      if (!upstreamRes.body || typeof upstreamRes.body.getReader !== 'function') {
        const buf = Buffer.from(await upstreamRes.arrayBuffer());
        clearIdle();
        clearTimeout(hardTimer);
        req.off('close', onClose);
        if (isLikelyPlaylist(buf)) {
          const rewritten = rewriteM3u8(buf.toString('utf8'), finalUrl, {
            signer,
            proxyPath: '/hls/proxy',
            referer: entry.referer,
            origin: entry.origin,
          });
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(rewritten);
          return;
        }
        res.status(upstreamRes.status);
        res.setHeader('Content-Type', sniffContentType(buf, upstreamType));
        const contentRange = upstreamRes.headers?.get?.('content-range');
        if (contentRange) res.setHeader('Content-Range', contentRange);
        res.setHeader('Content-Length', String(buf.length));
        res.end(buf);
        return;
      }

      const reader = upstreamRes.body.getReader();
      const initial = await readAtLeast(reader, SNIFF_BYTES, armIdle);
      const { chunks: initialChunks, total: initialLength } = initial;
      const streamDone = initial.done;
      if (initialChunks.length === 0) {
        clearIdle();
        clearTimeout(hardTimer);
        req.off('close', onClose);
        reader.releaseLock();
        res.status(upstreamRes.status);
        res.setHeader('Content-Type', sniffContentType(Buffer.alloc(0), upstreamType));
        res.end();
        return;
      }
      const initialBuf = Buffer.concat(initialChunks, initialLength);

      if (isLikelyPlaylist(initialBuf)) {
        const chunks = [...initialChunks];
        let total = initialLength;
        while (!streamDone && total <= MAX_PLAYLIST_BYTES) {
          const next = await reader.read();
          if (next.done) break;
          armIdle();
          const chunk = Buffer.from(next.value);
          total += chunk.length;
          if (total > MAX_PLAYLIST_BYTES) {
            await reader.cancel().catch(() => {});
            clearIdle();
            clearTimeout(hardTimer);
            req.off('close', onClose);
            res.status(502).json({ error: 'Upstream HLS playlist exceeded maximum size' });
            return;
          }
          chunks.push(chunk);
        }
        reader.releaseLock();
        clearIdle();
        clearTimeout(hardTimer);
        req.off('close', onClose);

        const rewritten = rewriteM3u8(Buffer.concat(chunks, total).toString('utf8'), finalUrl, {
          signer,
          proxyPath: '/hls/proxy',
          referer: entry.referer,
          origin: entry.origin,
        });
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(rewritten);
        return;
      }

      // Binary media segment / subtitle: stream straight through
      clearIdle();
      clearTimeout(hardTimer);
      res.status(upstreamRes.status);
      res.setHeader('Content-Type', sniffContentType(initialBuf, upstreamType));
      const contentLength = upstreamRes.headers?.get?.('content-length');
      const contentRange = upstreamRes.headers?.get?.('content-range');
      const acceptRanges = upstreamRes.headers?.get?.('accept-ranges');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      res.setHeader('Cache-Control', 'private, max-age=300');

      const nodeStream = Readable.from((async function* streamChunks() {
        try {
          for (const chunk of initialChunks) yield chunk;
          if (!streamDone) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              yield Buffer.from(value);
            }
          }
        } finally {
          reader.releaseLock();
          req.off('close', onClose);
        }
      })());

      nodeStream.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
          nodeStream.destroy();
        }
      });
      nodeStream.pipe(res);
    } catch (err) {
      clearIdle();
      clearTimeout(hardTimer);
      req.off('close', onClose);
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
        return;
      }
      if (controller.signal.aborted || err?.name === 'AbortError') {
        res.status(504).json({ error: 'Upstream HLS request timed out' });
        return;
      }
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 502;
      res.status(status).json({ error: err?.message || 'Upstream HLS proxy error' });
    }
  };

  const middlewares = dlLimiter ? [dlLimiter] : [];
  app.route('/hls/master.m3u8').get(...middlewares, handler).head(...middlewares, handler);
  app.route('/hls/proxy').get(...middlewares, handler).head(...middlewares, handler);

  app.use('/hls', (_req, res) => {
    res.status(404).json({ error: 'HLS proxy endpoint not found' });
  });
}

export default {
  createHlsSigner,
  rewriteM3u8,
  registerHlsProxyRoutes,
};
