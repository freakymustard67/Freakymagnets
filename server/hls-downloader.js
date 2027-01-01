import fs from 'node:fs';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { isSafeHttpUrl } from './torrent-parser.js';
import { DEFAULT_HDPLAY4U_USER_AGENT } from './hdplay4u.js';

const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_SEGMENT_RETRIES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_PLAYLIST_FETCH_MS = 5 * 60_000;

/**
 * Resolve an executable `ffmpeg` path from explicit config/env or `PATH`.
 * Returns null when `ffmpeg` is not installed.
 */
export function detectFfmpegPath(explicitPath = '') {
  const candidate = String(explicitPath || process.env.FFMPEG_PATH || '').trim();
  if (candidate) {
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore', timeout: 3000 });
      return candidate;
    } catch {
      return null;
    }
  }
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000 });
    return 'ffmpeg';
  } catch {
    return null;
  }
}

function parseAttrList(raw) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = re.exec(String(raw || ''))) !== null) {
    attrs[match[1]] = match[3] !== undefined ? match[3] : match[2];
  }
  return attrs;
}

function resolveSafeUrl(raw, baseUrl) {
  try {
    const resolved = new URL(raw, baseUrl).href;
    return isSafeHttpUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Parse an HLS master or media playlist into structured variants, audio
 * tracks, segments, and total duration.
 */
export function parseM3u8(text, baseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const variants = [];
  const audioTracks = [];
  const segments = [];
  let totalDurationSec = 0;
  let isMaster = false;
  let pendingStreamInf = null;
  let pendingDuration = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      isMaster = true;
      pendingStreamInf = parseAttrList(line.slice('#EXT-X-STREAM-INF:'.length));
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseAttrList(line.slice('#EXT-X-MEDIA:'.length));
      if (attrs.TYPE === 'AUDIO') {
        isMaster = true;
        const url = attrs.URI ? resolveSafeUrl(attrs.URI, baseUrl) : null;
        if (url) {
          audioTracks.push({
            url,
            groupId: attrs['GROUP-ID'] || '',
            name: attrs.NAME || '',
            language: attrs.LANGUAGE || '',
            channels: attrs.CHANNELS || '',
            isDefault: attrs.DEFAULT === 'YES',
          });
        }
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const val = Number.parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
      pendingDuration = Number.isFinite(val) && val > 0 ? val : 0;
      continue;
    }
    if (line.startsWith('#')) continue;

    const url = resolveSafeUrl(line, baseUrl);
    if (!url) {
      pendingStreamInf = null;
      pendingDuration = 0;
      continue;
    }

    if (pendingStreamInf) {
      const bw = Number.parseInt(pendingStreamInf.BANDWIDTH || '0', 10) || 0;
      const resMatch = /^(\d+)x(\d+)$/.exec(pendingStreamInf.RESOLUTION || '');
      const width = resMatch ? Number.parseInt(resMatch[1], 10) : 0;
      const height = resMatch ? Number.parseInt(resMatch[2], 10) : 0;
      variants.push({
        url,
        bandwidth: bw,
        width,
        height,
        codecs: pendingStreamInf.CODECS || '',
        audioGroup: pendingStreamInf.AUDIO || '',
        stableId: pendingStreamInf['STABLE-VARIANT-ID'] || '',
      });
      pendingStreamInf = null;
    } else {
      segments.push({ url, durationSec: pendingDuration });
      totalDurationSec += pendingDuration;
      pendingDuration = 0;
    }
  }

  return { isMaster, variants, audioTracks, segments, totalDurationSec };
}

/**
 * Pick the best video variant (highest height, then highest bandwidth).
 */
export function selectBestVariant(variants) {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  return [...variants].sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  })[0];
}

function selectAudioTracks(audioTracks, audioGroup = '') {
  if (!Array.isArray(audioTracks) || audioTracks.length === 0) return [];
  const matching = audioGroup
    ? audioTracks.filter((t) => !t.groupId || t.groupId === audioGroup)
    : audioTracks;
  const list = matching.length > 0 ? matching : audioTracks;
  // Keep default track first, then remaining tracks preserving playlist order
  return [...list].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}

function isAntiHotlinkRedirect(fromUrl, toUrl) {
  try {
    const toHost = new URL(toUrl).hostname.toLowerCase();
    const fromHost = new URL(fromUrl).hostname.toLowerCase();
    return toHost !== fromHost && (toHost === 'google.com' || toHost === 'www.google.com');
  } catch {
    return false;
  }
}

async function fetchWithSafeRedirects(targetUrl, { headers, signal, fetchImpl }) {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isSafeHttpUrl(currentUrl)) {
      throw new Error('Blocked redirect to unsafe URL');
    }
    const res = await fetchImpl(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location');
      if (!location) return { res, finalUrl: currentUrl };
      const nextUrl = new URL(location, currentUrl).href;
      if (isAntiHotlinkRedirect(currentUrl, nextUrl)) {
        throw new Error('Upstream rejected request with anti-hotlink redirect');
      }
      await res.body?.cancel?.().catch(() => {});
      currentUrl = nextUrl;
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  throw new Error('Too many redirects from upstream HLS server');
}

function buildUpstreamHeaders(headers = {}) {
  const out = {
    'User-Agent': DEFAULT_HDPLAY4U_USER_AGENT,
    Accept: '*/*',
  };
  if (headers.Referer || headers.referer) out.Referer = headers.Referer || headers.referer;
  if (headers.Origin || headers.origin) out.Origin = headers.Origin || headers.origin;
  return out;
}

async function fetchPlaylistText(url, { headers, signal, fetchImpl }) {
  const { res, finalUrl } = await fetchWithSafeRedirects(url, {
    headers: buildUpstreamHeaders(headers),
    signal,
    fetchImpl,
  });
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`HLS playlist HTTP ${res.status}`);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_PLAYLIST_BYTES) {
    throw new Error('HLS playlist exceeded maximum size');
  }
  if (!text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U')) {
    throw new Error('Upstream URL did not return a valid HLS (#EXTM3U) playlist');
  }
  return { text, finalUrl };
}

function rewriteForLocalBridge(text, baseUrl, registerUrl) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (full, rawUri) => {
          const resolved = resolveSafeUrl(rawUri, baseUrl);
          return resolved ? `URI="${registerUrl(resolved)}"` : full;
        });
      }
      const resolved = resolveSafeUrl(trimmed, baseUrl);
      return resolved ? registerUrl(resolved) : line;
    })
    .join('\n');
}

function sniffMime(buf) {
  if (buf.length >= 7) {
    const head = buf.subarray(0, 16).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (head.startsWith('#EXTM3U')) return 'application/vnd.apple.mpegurl; charset=utf-8';
    if (head.startsWith('WEBVTT')) return 'text/vtt; charset=utf-8';
  }
  if (buf.length >= 1 && buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) {
    return 'video/mp2t';
  }
  if (buf.length >= 8) {
    const box = buf.subarray(4, 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp') return 'video/mp4';
  }
  return 'application/octet-stream';
}

/**
 * Start a short-lived loopback bridge on `127.0.0.1:0` so `ffmpeg` fetches
 * playlists and segments through `fetchImpl` with Referer/Origin headers,
 * proper MIME types, and anti-hotlink protection.
 */
async function startLoopbackBridge({ headers, fetchImpl, signal, preloadedPlaylists = new Map() }) {
  const urlById = new Map();
  const idByUrl = new Map();
  const playlistCache = new Map(preloadedPlaylists);
  let nextId = 1;

  let baseOrigin = '';
  const registerUrl = (targetUrl) => {
    const existing = idByUrl.get(targetUrl);
    if (existing) return `${baseOrigin}/p/${existing}`;
    const id = String(nextId);
    nextId += 1;
    idByUrl.set(targetUrl, id);
    urlById.set(id, targetUrl);
    return `${baseOrigin}/p/${id}`;
  };

  const server = http.createServer(async (req, res) => {
    const match = /^\/p\/(\d+)$/.exec(req.url || '');
    if (!match) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const targetUrl = urlById.get(match[1]);
    if (!targetUrl) {
      res.writeHead(404);
      res.end('unknown');
      return;
    }

    const cachedPlaylist = playlistCache.get(targetUrl);
    if (cachedPlaylist) {
      const rewritten = rewriteForLocalBridge(cachedPlaylist.text, cachedPlaylist.finalUrl, registerUrl);
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
      res.end(rewritten);
      return;
    }

    const reqController = new AbortController();
    let timer = null;
    const armIdle = (ms = DEFAULT_IDLE_TIMEOUT_MS) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => reqController.abort(), ms);
    };
    const clearIdle = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const hardTimer = setTimeout(() => reqController.abort(), DEFAULT_MAX_PLAYLIST_FETCH_MS);
    if (typeof hardTimer.unref === 'function') hardTimer.unref();
    armIdle();
    const onParentAbort = () => reqController.abort();
    const onClose = () => {
      if (!res.writableEnded) reqController.abort();
    };
    signal?.addEventListener?.('abort', onParentAbort, { once: true });
    req.on('close', onClose);

    try {
      const upstreamHeaders = buildUpstreamHeaders(headers);
      if (req.headers.range) upstreamHeaders.Range = req.headers.range;
      const { res: upRes, finalUrl } = await fetchWithSafeRedirects(targetUrl, {
        headers: upstreamHeaders,
        signal: reqController.signal,
        fetchImpl,
      });
      if (!upRes.ok) {
        await upRes.body?.cancel?.().catch(() => {});
        res.writeHead(upRes.status === 404 ? 404 : 502);
        res.end(`upstream HTTP ${upRes.status}`);
        return;
      }

      if (!upRes.body || typeof upRes.body.getReader !== 'function') {
        const buf = Buffer.from(await upRes.arrayBuffer());
        clearIdle();
        clearTimeout(hardTimer);
        const head = buf.subarray(0, 24).toString('utf8').replace(/^\uFEFF/, '').trimStart();
        if (head.startsWith('#EXTM3U')) {
          const text = buf.toString('utf8');
          playlistCache.set(targetUrl, { text, finalUrl });
          const rewritten = rewriteForLocalBridge(text, finalUrl, registerUrl);
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
          res.end(rewritten);
          return;
        }
        res.writeHead(upRes.status, {
          'Content-Type': sniffMime(buf),
          'Content-Length': String(buf.length),
        });
        res.end(buf);
        return;
      }

      const reader = upRes.body.getReader();
      const first = await reader.read();
      if (first.done) {
        clearIdle();
        clearTimeout(hardTimer);
        res.writeHead(upRes.status);
        res.end();
        return;
      }
      armIdle();
      const firstBuf = Buffer.from(first.value);
      const head = firstBuf.subarray(0, 24).toString('utf8').replace(/^\uFEFF/, '').trimStart();
      if (head.startsWith('#EXTM3U')) {
        const chunks = [firstBuf];
        let total = firstBuf.length;
        while (total <= MAX_PLAYLIST_BYTES) {
          const nxt = await reader.read();
          if (nxt.done) break;
          armIdle();
          const c = Buffer.from(nxt.value);
          total += c.length;
          if (total > MAX_PLAYLIST_BYTES) {
            await reader.cancel().catch(() => {});
            clearIdle();
            clearTimeout(hardTimer);
            res.writeHead(502);
            res.end('playlist too large');
            return;
          }
          chunks.push(c);
        }
        reader.releaseLock();
        clearIdle();
        clearTimeout(hardTimer);
        const text = Buffer.concat(chunks, total).toString('utf8');
        playlistCache.set(targetUrl, { text, finalUrl });
        const rewritten = rewriteForLocalBridge(text, finalUrl, registerUrl);
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8' });
        res.end(rewritten);
        return;
      }

      clearIdle();
      clearTimeout(hardTimer);
      const respHeaders = { 'Content-Type': sniffMime(firstBuf) };
      const cl = upRes.headers?.get?.('content-length');
      const cr = upRes.headers?.get?.('content-range');
      if (cl) respHeaders['Content-Length'] = cl;
      if (cr) respHeaders['Content-Range'] = cr;
      res.writeHead(upRes.status, respHeaders);

      const stream = Readable.from((async function* gen() {
        try {
          yield firstBuf;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            yield Buffer.from(value);
          }
        } finally {
          reader.releaseLock();
        }
      })());
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (err) {
      clearIdle();
      clearTimeout(hardTimer);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end(err?.message || 'bridge error');
      } else {
        res.destroy();
      }
    } finally {
      clearIdle();
      clearTimeout(hardTimer);
      signal?.removeEventListener?.('abort', onParentAbort);
      req.off('close', onClose);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  baseOrigin = `http://127.0.0.1:${addr.port}`;

  return {
    registerUrl,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function buildFfmpegArgs({ videoUrl, audioInputs, outPath }) {
  const args = [
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-progress', 'pipe:1',
    '-nostats',
    '-allowed_extensions', 'ALL',
    '-extension_picky', '0',
    '-i', videoUrl,
  ];
  for (const track of audioInputs) {
    args.push('-allowed_extensions', 'ALL', '-extension_picky', '0', '-i', track.localUrl);
  }
  args.push('-map', '0:v:0');
  if (audioInputs.length > 0) {
    audioInputs.forEach((_, idx) => {
      args.push('-map', `${idx + 1}:a:0?`);
    });
  } else {
    args.push('-map', '0:a?');
  }
  audioInputs.forEach((track, idx) => {
    if (track.language) args.push(`-metadata:s:a:${idx}`, `language=${track.language}`);
    if (track.name) args.push(`-metadata:s:a:${idx}`, `title=${track.name}`);
    args.push(`-disposition:a:${idx}`, idx === 0 ? 'default' : '0');
  });
  args.push('-c', 'copy', '-movflags', '+faststart', '-f', 'mp4', outPath);
  return args;
}

async function fetchSegmentWithRetry(url, { headers, signal, fetchImpl, retries = DEFAULT_SEGMENT_RETRIES }) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const { res } = await fetchWithSafeRedirects(url, {
        headers: buildUpstreamHeaders(headers),
        signal,
        fetchImpl,
      });
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`HLS segment HTTP ${res.status}`);
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastErr = err;
      if (signal?.aborted) throw err;
    }
  }
  throw lastErr || new Error('HLS segment fetch failed');
}

/**
 * Download an HLS stream to `partPath` (atomic rename handled by caller).
 * - Uses `ffmpeg` (via a local loopback bridge) when available so demuxed
 *   video + multi-language audio remux cleanly into a playable MP4.
 * - Falls back to pure Node.js segment concatenation for single muxed TS
 *   playlists when `ffmpeg` is not installed.
 *
 * Returns `{ bytes, extension, totalDurationSec }`.
 */
export async function downloadHlsStream({
  sourceUrl,
  headers = {},
  partPath,
  signal,
  fetchImpl = globalThis.fetch,
  ffmpegPath = '',
  maxBytes = 0,
  onProgress = null,
}) {
  const { text: rootText, finalUrl: rootUrl } = await fetchPlaylistText(sourceUrl, {
    headers,
    signal,
    fetchImpl,
  });
  const root = parseM3u8(rootText, rootUrl);

  let videoPlaylistUrl = rootUrl;
  let videoParsed = root;
  let audioTracks = [];
  let estimatedBytes = 0;

  const preloadedPlaylists = new Map([[rootUrl, { text: rootText, finalUrl: rootUrl }]]);

  if (root.isMaster) {
    const best = selectBestVariant(root.variants);
    if (!best) throw new Error('HLS master playlist contains no playable variants');
    videoPlaylistUrl = best.url;
    audioTracks = selectAudioTracks(root.audioTracks, best.audioGroup);
    const fetched = await fetchPlaylistText(videoPlaylistUrl, { headers, signal, fetchImpl });
    videoPlaylistUrl = fetched.finalUrl;
    const videoPlaylistText = fetched.text;
    videoParsed = parseM3u8(videoPlaylistText, videoPlaylistUrl);
    preloadedPlaylists.set(best.url, { text: videoPlaylistText, finalUrl: videoPlaylistUrl });
    preloadedPlaylists.set(videoPlaylistUrl, { text: videoPlaylistText, finalUrl: videoPlaylistUrl });
    if (best.bandwidth > 0 && videoParsed.totalDurationSec > 0) {
      estimatedBytes = Math.round((best.bandwidth / 8) * videoParsed.totalDurationSec);
    }
  }

  if (videoParsed.segments.length === 0) {
    throw new Error('HLS video playlist contains no media segments');
  }

  const totalDurationSec = videoParsed.totalDurationSec;
  const resolvedFfmpeg = detectFfmpegPath(ffmpegPath);

  if (resolvedFfmpeg) {
    const bridge = await startLoopbackBridge({ headers, fetchImpl, signal, preloadedPlaylists });
    try {
      const localVideoUrl = bridge.registerUrl(videoPlaylistUrl);
      const audioInputs = audioTracks.map((track) => ({
        ...track,
        localUrl: bridge.registerUrl(track.url),
      }));
      const args = buildFfmpegArgs({
        videoUrl: localVideoUrl,
        audioInputs,
        outPath: partPath,
      });

      const startedAt = Date.now();
      let stderrTail = '';
      let progressBuf = '';
      let lastBytes = 0;
      let limitErr = null;

      await new Promise((resolve, reject) => {
        const child = spawn(resolvedFfmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const killChild = () => {
          if (child.exitCode === null) {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
            const t = setTimeout(() => {
              if (child.exitCode === null) {
                try { child.kill('SIGKILL'); } catch { /* ignore */ }
              }
            }, 3000);
            if (typeof t.unref === 'function') t.unref();
          }
        };
        const onAbort = () => {
          killChild();
          reject(new Error('Download cancelled'));
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });

        child.stdout.on('data', (chunk) => {
          progressBuf += chunk.toString('utf8');
          const lines = progressBuf.split(/\r?\n/);
          progressBuf = lines.pop() || '';
          let outTimeUs = null;
          let totalSize = null;
          for (const line of lines) {
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const k = line.slice(0, eq).trim();
            const v = line.slice(eq + 1).trim();
            if (k === 'out_time_us' || k === 'out_time_ms') {
              const parsed = Number.parseInt(v, 10);
              if (Number.isFinite(parsed) && parsed >= 0) outTimeUs = parsed;
            } else if (k === 'total_size') {
              const parsed = Number.parseInt(v, 10);
              if (Number.isFinite(parsed) && parsed >= 0) totalSize = parsed;
            }
          }
          if (totalSize !== null) {
            lastBytes = totalSize;
            if (maxBytes > 0 && lastBytes > maxBytes) {
              limitErr = new Error(`HLS download exceeded size cap (${lastBytes} > ${maxBytes} bytes)`);
              killChild();
              return;
            }
          }
          if (onProgress && (outTimeUs !== null || totalSize !== null)) {
            const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
            const outTimeSec = outTimeUs !== null ? outTimeUs / 1_000_000 : 0;
            const progress = totalDurationSec > 0
              ? Math.min(0.99, outTimeSec / totalDurationSec)
              : 0;
            const speed = Math.round(lastBytes / elapsedSec);
            const etaSeconds = totalDurationSec > 0 && outTimeSec > 0.5
              ? Math.max(0, Math.round(((totalDurationSec - outTimeSec) / outTimeSec) * elapsedSec))
              : null;
            onProgress({
              progress,
              downloadedBytes: lastBytes,
              totalBytes: estimatedBytes || lastBytes,
              downloadSpeed: speed,
              etaSeconds,
            });
          }
        });

        child.stderr.on('data', (chunk) => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1024);
        });
        child.once('error', (err) => {
          signal?.removeEventListener?.('abort', onAbort);
          reject(err);
        });
        child.once('close', (code) => {
          signal?.removeEventListener?.('abort', onAbort);
          if (limitErr) return reject(limitErr);
          if (signal?.aborted) return reject(new Error('Download cancelled'));
          if (code !== 0) {
            return reject(new Error(`ffmpeg exited with code ${code}${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`));
          }
          return resolve();
        });
      });

      const finalSize = fs.statSync(partPath).size;
      return { bytes: finalSize, extension: '.mp4', totalDurationSec };
    } finally {
      await bridge.close();
    }
  }

  // No ffmpeg available: allow pure-Node segment concatenation only for single muxed TS playlists
  if (audioTracks.length > 0) {
    throw new Error(
      'This HLS stream uses separate audio tracks and requires ffmpeg on the server to remux. Install ffmpeg or use the instant HLS link.',
    );
  }

  const writer = fs.createWriteStream(partPath);
  const startedAt = Date.now();
  let downloaded = 0;
  try {
    for (let i = 0; i < videoParsed.segments.length; i += 1) {
      if (signal?.aborted) throw new Error('Download cancelled');
      const seg = videoParsed.segments[i];
      const buf = await fetchSegmentWithRetry(seg.url, { headers, signal, fetchImpl });
      downloaded += buf.length;
      if (maxBytes > 0 && downloaded > maxBytes) {
        throw new Error(`HLS download exceeded size cap (${downloaded} > ${maxBytes} bytes)`);
      }
      if (!writer.write(buf)) {
        await new Promise((resolve, reject) => {
          writer.once('drain', resolve);
          writer.once('error', reject);
        });
      }
      if (onProgress) {
        const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
        const progress = Math.min(0.99, (i + 1) / videoParsed.segments.length);
        const speed = Math.round(downloaded / elapsedSec);
        const remaining = videoParsed.segments.length - (i + 1);
        const etaSeconds = i > 0 ? Math.max(0, Math.round((elapsedSec / (i + 1)) * remaining)) : null;
        onProgress({
          progress,
          downloadedBytes: downloaded,
          totalBytes: Math.round(downloaded / Math.max(0.01, progress)),
          downloadSpeed: speed,
          etaSeconds,
        });
      }
    }
    await new Promise((resolve, reject) => {
      writer.end((err) => (err ? reject(err) : resolve()));
      writer.once('error', reject);
    });
    return { bytes: downloaded, extension: '.ts', totalDurationSec };
  } catch (err) {
    try { if (!writer.destroyed) writer.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

export default {
  detectFfmpegPath,
  parseM3u8,
  selectBestVariant,
  downloadHlsStream,
};
