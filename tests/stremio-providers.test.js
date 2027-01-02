import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { buildProviders, mergeProviderStreams, providerStreamUrl } from '../server/providers.js';
import {
  directJobIdFor,
  isDirectJobId,
  isSafeHttpUrl,
  isValidJobId,
  parseStreamEntry,
  sortStreams,
  streamCategory,
  streamScore,
  streamSourceTier,
} from '../server/torrent-parser.js';
import { UpstreamClient } from '../server/upstream.js';
import { createHlsSigner } from '../server/hls-proxy.js';
import { createApp } from '../server/index.js';
import { loadConfig } from '../server/config.js';

const HDHUB_CONFIG = 'eyJ0b3Jib3giOiJ1bnNldCIsInF1YWxpdGllcyI6IjIxNjBwLDEwODBwLDcyMHAiLCJzb3J0IjoiZGVzYyJ9';
const HDHUB_BASE = `https://hdhub.test/${HDHUB_CONFIG}`;
const DESIFLIX_BASE = 'https://desiflix.test';
const TORRENTIO_HASH = '1111111111111111111111111111111111111111';
const COMET_HASH = '2222222222222222222222222222222222222222';

function makeTempDir(prefix = 'fm-stremio-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeProviderFetch(requestedUrls, { failing = new Set() } = {}) {
  return async (url) => {
    requestedUrls.push(String(url));
    const target = String(url);

    if (failing.has('torrentio') && target.startsWith('https://torrentio.test/')) {
      throw new Error('torrentio timeout');
    }
    if (failing.has('comet') && target.startsWith('https://comet.test/')) {
      return jsonResponse({ error: 'down' }, 503);
    }
    if (failing.has('hdhub') && target.startsWith(`${HDHUB_BASE}/`)) {
      return jsonResponse({ error: 'down' }, 500);
    }
    if (failing.has('desiflix') && target.startsWith(`${DESIFLIX_BASE}/`)) {
      return jsonResponse({ error: 'down' }, 502);
    }

    if (target === 'https://torrentio.test/sort=seeders/stream/movie/tt0133093.json') {
      return jsonResponse({
        streams: [
          {
            name: 'Torrentio\n4K',
            title: 'Dune.2160p.mkv\n👤 145 💾 18.4 GB ⚙️ 1337x',
            infoHash: TORRENTIO_HASH,
            fileIdx: 0,
          },
        ],
      });
    }
    if (target === 'https://comet.test/stream/movie/tt0133093.json') {
      return jsonResponse({
        streams: [
          {
            name: 'Comet\n1080p',
            description: 'Dune.1080p.mkv\n👤 300 💾 2.1 GB',
            infoHash: COMET_HASH,
          },
          {
            name: 'Comet\n4K duplicate',
            description: 'Dune.2160p.mkv',
            infoHash: TORRENTIO_HASH,
            fileIdx: 0,
          },
        ],
      });
    }
    if (target === `${HDHUB_BASE}/stream/movie/tt0133093.json`) {
      return jsonResponse({
        streams: [
          {
            name: 'HDHub\n1080p',
            title: 'Dune.2024.1080p.HDHub.mkv\n💾 2.4 GB',
            url: 'https://cdn.hdhub.test/files/dune-1080p.mkv',
            behaviorHints: { videoSize: 2_400_000_000, filename: 'Dune.2024.1080p.HDHub.mkv' },
          },
        ],
      });
    }
    if (target === `${DESIFLIX_BASE}/stream/movie/tt0133093.json`) {
      return jsonResponse({
        streams: [
          {
            name: 'DesiFlix\n720p',
            description: 'Dune.2024.720p.DesiFlix.mp4',
            url: 'https://cdn.desiflix.test/stream/dune-720p.mp4',
          },
        ],
      });
    }
    return jsonResponse({ error: 'not found' }, 404);
  };
}

describe('providers registry', () => {
  it('builds ordered providers with config-scoped base URLs', () => {
    const providers = buildProviders({
      torrentioBaseUrl: 'https://torrentio.strem.fun/',
      torrentioConfig: '/sort=seeders/',
      cometBaseUrl: 'https://comet.elfhosted.com/',
      hdhubBaseUrl: `${HDHUB_BASE}/`,
      desiflixBaseUrl: `${DESIFLIX_BASE}/`,
    });
    assert.deepEqual(providers.map((p) => p.id), ['torrentio', 'comet', 'hdhub', 'desiflix']);
    assert.equal(providers[0].baseUrl, 'https://torrentio.strem.fun/sort=seeders');
    assert.equal(providers[2].baseUrl, HDHUB_BASE);
    assert.equal(providers[3].label, 'DesiFlix');
    assert.equal(
      providerStreamUrl(providers[2], 'series', 'tt123:1:2'),
      `${HDHUB_BASE}/stream/series/tt123%3A1%3A2.json`,
    );
    assert.equal(
      providerStreamUrl(providers[3], 'movie', 'tmdb:603'),
      `${DESIFLIX_BASE}/stream/movie/tmdb%3A603.json`,
    );
  });

  it('merges and dedupes torrent and direct streams', () => {
    const a = parseStreamEntry({ infoHash: TORRENTIO_HASH, fileIdx: 0, name: 'A', title: 'A.mkv' }, { providerId: 'torrentio', providerLabel: 'Torrentio' });
    const dup = parseStreamEntry({ infoHash: TORRENTIO_HASH, fileIdx: 0, name: 'B', title: 'B.mkv' }, { providerId: 'comet', providerLabel: 'Comet' });
    const directA = parseStreamEntry({ url: 'https://cdn.example.com/a.mkv', name: 'C' }, { providerId: 'hdhub', providerLabel: 'HDHub' });
    const directDup = parseStreamEntry({ url: 'https://cdn.example.com/a.mkv', name: 'D' }, { providerId: 'desiflix', providerLabel: 'DesiFlix' });
    const merged = mergeProviderStreams([
      { provider: { id: 'torrentio' }, streams: [a, directA] },
      { provider: { id: 'comet' }, streams: [dup, directDup] },
    ]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].providerLabel, 'Torrentio');
    assert.equal(merged[1].providerLabel, 'HDHub');
  });

  it('loads HDHub/DesiFlix defaults from env config', () => {
    const cfg = loadConfig({
      CACHE_DIR: path.join(os.tmpdir(), 'fm-config-check'),
    }, { skipDotEnv: true });
    assert.ok(cfg.hdhubBaseUrl.startsWith('https://hdhub.thevolecitor.qzz.io/'));
    assert.ok(cfg.hdhubBaseUrl.endsWith(`/${HDHUB_CONFIG}`));
    assert.equal(cfg.desiflixBaseUrl, 'https://manifest.desitvhub.eu.org');

    const custom = loadConfig({
      CACHE_DIR: path.join(os.tmpdir(), 'fm-config-check'),
      HDHUB_BASE_URL: 'https://hdhub.example.com/cfg',
      DESIFLIX_BASE_URL: 'https://desi.example.com/',
    }, { skipDotEnv: true });
    assert.equal(custom.hdhubBaseUrl, 'https://hdhub.example.com/cfg');
    assert.equal(custom.desiflixBaseUrl, 'https://desi.example.com');
  });
});

describe('torrent-parser direct streams', () => {
  it('normalizes url-only streams with deterministic direct job IDs', () => {
    const parsed = parseStreamEntry({
      name: 'HDHub\n1080p',
      title: 'Dune.2024.1080p.HDHub.mkv\n💾 2.4 GB',
      url: 'https://cdn.example.com/files/Dune%202024.mkv?token=abc',
      behaviorHints: { filename: 'Dune.2024.1080p.HDHub.mkv' },
    }, { providerId: 'hdhub', providerLabel: 'HDHub' });

    assert.equal(parsed.kind, 'direct');
    assert.equal(parsed.infoHash, null);
    assert.equal(parsed.url, 'https://cdn.example.com/files/Dune%202024.mkv?token=abc');
    assert.equal(parsed.providerLabel, 'HDHub');
    assert.equal(parsed.quality, '1080p');
    assert.equal(parsed.filename, 'Dune.2024.1080p.HDHub.mkv');
    assert.equal(parsed.jobId, directJobIdFor(parsed.url));
    assert.ok(isDirectJobId(parsed.jobId));
    assert.ok(isValidJobId(parsed.jobId));
    assert.equal(parsed.magnet, '');

    const noFilename = parseStreamEntry({ url: 'https://cdn.example.com/a/b/episode-1.mp4' });
    assert.equal(noFilename.filename, 'episode-1.mp4');
    assert.equal(noFilename.kind, 'direct');
  });

  it('rejects non-http and private/loopback direct URLs', () => {
    assert.equal(isSafeHttpUrl('https://cdn.example.com/a.mkv'), true);
    assert.equal(isSafeHttpUrl('http://cdn.example.com/a.mkv'), true);
    assert.equal(isSafeHttpUrl('file:///etc/passwd'), false);
    assert.equal(isSafeHttpUrl('ftp://example.com/a.mkv'), false);
    assert.equal(isSafeHttpUrl('http://127.0.0.1/a.mkv'), false);
    assert.equal(isSafeHttpUrl('http://localhost:8080/a.mkv'), false);
    assert.equal(isSafeHttpUrl('http://192.168.1.5/a.mkv'), false);
    assert.equal(isSafeHttpUrl('http://169.254.169.254/latest/meta-data'), false);
    assert.equal(isSafeHttpUrl('http://[fc00::1]/a.mkv'), false);
    assert.equal(isSafeHttpUrl('http://[::1]/a.mkv'), false);
    assert.equal(isSafeHttpUrl('https://fcbarcelona.com/a.mkv'), true);
    assert.equal(isSafeHttpUrl('https://fdic.gov/a.mkv'), true);
    assert.equal(parseStreamEntry({ url: 'http://127.0.0.1/a.mkv' }), null);
    assert.equal(parseStreamEntry({ name: 'no hash no url' }), null);
  });

  it('sorts mixed torrent and direct streams by quality', () => {
    const direct4k = parseStreamEntry({ url: 'https://cdn.example.com/4k.mkv', title: 'Movie 2160p' });
    const torrent1080 = parseStreamEntry({ infoHash: TORRENTIO_HASH, title: 'Movie 1080p', name: 'Torrentio' });
    const sorted = sortStreams([torrent1080, direct4k]);
    assert.equal(sorted[0].quality, '4K');
    assert.equal(sorted[0].kind, 'direct');
  });

  it('classifies source tier and category across providers', () => {
    const cam = parseStreamEntry({
      infoHash: TORRENTIO_HASH,
      title: 'Movie.2026.1080p.CAMRip.x264\n👤 3972 💾 5.13 GB ⚙️ ThePirateBay',
      name: 'Torrentio\n1080p',
    });
    assert.equal(cam.sourceTier, 'cam');
    assert.equal(cam.category, 'torrent');
    assert.equal(streamSourceTier('Movie 2160p.V5.CAM.HYBRID.mkv'), 'cam');
    assert.equal(streamSourceTier('Movie.2024.2160p.WEB-DL.DV.HDR10.HEVC'), 'web');
    assert.equal(streamSourceTier('Movie.2024.1080p.BluRay.x264'), 'bluray');
    assert.equal(streamSourceTier('Movie.2024.2160p.UHD.BluRay.REMUX.HEVC'), 'remux');
    assert.equal(streamSourceTier('Movie.2024.720p.HDTV.x264'), 'hdtv');

    const direct = parseStreamEntry({ url: 'https://cdn.example.com/movie.mp4', title: 'Movie 1080p WEB-DL' });
    assert.equal(direct.category, 'direct');
    assert.equal(direct.sourceTier, 'web');
    assert.equal(streamCategory({ kind: 'hls', providerId: 'hdplay4u' }), 'hls');
    assert.equal(streamCategory({ providerId: 'hdplay4u' }), 'hls');
    assert.equal(streamCategory({ kind: 'direct' }), 'direct');
    assert.equal(streamCategory({ infoHash: TORRENTIO_HASH }), 'torrent');
  });

  it('ranks proper WEB releases above high-seed CAM copies', () => {
    const cam1080 = parseStreamEntry({
      infoHash: 'a'.repeat(40),
      title: 'Movie.2026.camrip.1080p.mp4\n👤 3972 💾 5.13 GB ⚙️ ThePirateBay',
      name: 'Torrentio\n1080p',
    });
    const web4k = parseStreamEntry({
      infoHash: 'b'.repeat(40),
      title: 'Movie.2026.2160p.WEB-DL.DV.HDR10.HEVC\n👤 111 💾 9.55 GB ⚙️ EXT\n🇬🇧 🇪🇸',
      name: 'Torrentio\n4k DV | HDR10',
    });
    const cam4k = parseStreamEntry({
      infoHash: 'c'.repeat(40),
      title: 'Movie.2026.2160p.V5.CAM.HYBRID.mkv\n👤 104 💾 9.36 GB ⚙️ EXT',
      name: 'Torrentio\n4k',
    });
    const web720 = parseStreamEntry({
      infoHash: 'd'.repeat(40),
      title: 'Movie.2024.720p.WEB-DL.x264\n👤 50 💾 1.2 GB',
      name: 'Torrentio\n720p',
    });

    assert.ok(streamScore(web4k) > streamScore(cam1080));
    assert.ok(streamScore(web720) > streamScore(cam4k));
    assert.ok(streamScore(web720) > streamScore(cam1080));

    const sorted = sortStreams([cam1080, cam4k, web720, web4k]);
    assert.equal(sorted[0], web4k);
    assert.equal(sorted[1], web720);
    assert.equal(sorted[2].sourceTier, 'cam');
    assert.equal(sorted[3].sourceTier, 'cam');
  });
});

describe('UpstreamClient parallel providers', () => {
  it('queries Torrentio, Comet, HDHub and DesiFlix in parallel and merges results', async () => {
    const requestedUrls = [];
    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: 'sort=seeders',
      cometBaseUrl: 'https://comet.test',
      hdhubBaseUrl: HDHUB_BASE,
      desiflixBaseUrl: DESIFLIX_BASE,
      fetchImpl: makeProviderFetch(requestedUrls),
    });

    const result = await client.fetchStreams({ type: 'movie', id: 'tt0133093' });

    assert.ok(requestedUrls.includes('https://torrentio.test/sort=seeders/stream/movie/tt0133093.json'));
    assert.ok(requestedUrls.includes('https://comet.test/stream/movie/tt0133093.json'));
    assert.ok(requestedUrls.includes(`${HDHUB_BASE}/stream/movie/tt0133093.json`));
    assert.ok(requestedUrls.includes(`${DESIFLIX_BASE}/stream/movie/tt0133093.json`));

    assert.equal(result.source, 'merged');
    assert.equal(result.warning, null);
    assert.equal(result.providers.length, 4);
    assert.ok(result.providers.every((p) => p.ok));

    // 4 unique streams: torrentio 4K, comet 1080p, hdhub 1080p url, desiflix 720p url (comet duplicate dropped)
    assert.equal(result.count, 4);
    const byProvider = new Map(result.streams.map((s) => [s.providerLabel, s]));
    assert.equal(byProvider.get('Torrentio').kind, 'torrent');
    assert.equal(byProvider.get('Comet').kind, 'torrent');
    assert.equal(byProvider.get('HDHub').kind, 'direct');
    assert.equal(byProvider.get('HDHub').url, 'https://cdn.hdhub.test/files/dune-1080p.mkv');
    assert.equal(byProvider.get('DesiFlix').kind, 'direct');
    assert.equal(byProvider.get('DesiFlix').url, 'https://cdn.desiflix.test/stream/dune-720p.mp4');
    // Direct 1080p entries sort above torrent 1080p only by size tie-break; 4K first
    assert.equal(result.streams[0].quality, '4K');
  });

  it('signs direct .m3u8 provider streams through the HLS proxy', async () => {
    const signer = createHlsSigner('hdhub-hls');
    const sourceUrl = 'https://cdn.hdhub.test/hls/dune/master.m3u8';
    const directUrl = 'https://cdn.hdhub.test/files/dune-720p.mkv';
    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      hdhubBaseUrl: HDHUB_BASE,
      hlsSigner: signer,
      fetchImpl: async (url) => {
        if (String(url) === `${HDHUB_BASE}/stream/movie/tt0133093.json`) {
          return jsonResponse({
            streams: [
              {
                name: 'HDHub\n1080p',
                title: 'Dune.2024.1080p.HDHub.m3u8',
                url: sourceUrl,
              },
              {
                name: 'HDHub\n720p',
                title: 'Dune.2024.720p.HDHub.mkv',
                url: directUrl,
              },
            ],
          });
        }
        return jsonResponse({ streams: [] });
      },
    });

    const result = await client.fetchStreams({ type: 'movie', id: 'tt0133093' });
    const hdhub = result.streams.filter((s) => s.providerLabel === 'HDHub');
    const hls = hdhub.find((s) => s.kind === 'hls');
    assert.ok(hls, 'm3u8 stream classified as hls');
    assert.equal(hls.category, 'hls');
    assert.equal(hls.sourceUrl, sourceUrl);
    assert.equal(hls.url, hls.proxyUrl);
    assert.ok(hls.proxyUrl.startsWith('/hls/master.m3u8?t='));
    const token = decodeURIComponent(hls.proxyUrl.split('t=')[1]);
    assert.equal(signer.verify(token).url, sourceUrl);

    const direct = hdhub.find((s) => s.kind === 'direct');
    assert.ok(direct, 'non-m3u8 stream stays direct');
    assert.equal(direct.url, directUrl);
  });

  it('tolerates one or more providers failing and warns', async () => {
    const requestedUrls = [];
    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: 'sort=seeders',
      cometBaseUrl: 'https://comet.test',
      hdhubBaseUrl: HDHUB_BASE,
      desiflixBaseUrl: DESIFLIX_BASE,
      fetchImpl: makeProviderFetch(requestedUrls, { failing: new Set(['hdhub', 'comet']) }),
    });

    const result = await client.fetchStreams({ type: 'movie', id: 'tt0133093' });
    assert.equal(result.source, 'merged');
    assert.ok(result.warning.includes('HDHub unavailable (HTTP 500)'));
    assert.ok(result.warning.includes('Comet unavailable (HTTP 503)'));
    const failed = result.providers.filter((p) => !p.ok).map((p) => p.id).sort();
    assert.deepEqual(failed, ['comet', 'hdhub']);
    assert.ok(result.streams.some((s) => s.providerLabel === 'Torrentio'));
    assert.ok(result.streams.some((s) => s.providerLabel === 'DesiFlix'));
  });

  it('throws 502 only when every provider fails', async () => {
    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: 'sort=seeders',
      cometBaseUrl: 'https://comet.test',
      hdhubBaseUrl: HDHUB_BASE,
      desiflixBaseUrl: DESIFLIX_BASE,
      fetchImpl: makeProviderFetch([], { failing: new Set(['torrentio', 'comet', 'hdhub', 'desiflix']) }),
    });
    await assert.rejects(
      () => client.fetchStreams({ type: 'movie', id: 'tt0133093' }),
      (err) => err.statusCode === 502 && /All stream providers failed/.test(err.message),
    );
  });

  it('queries series episode ids with tmdb and tt forms', async () => {
    const requestedUrls = [];
    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      cometBaseUrl: 'https://comet.test',
      hdhubBaseUrl: HDHUB_BASE,
      desiflixBaseUrl: DESIFLIX_BASE,
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return jsonResponse({ streams: [] });
      },
    });
    await client.fetchStreams({ type: 'series', id: 'tt0903747:1:2' });
    assert.ok(requestedUrls.includes('https://torrentio.test/stream/series/tt0903747%3A1%3A2.json'));
    assert.ok(requestedUrls.includes(`${HDHUB_BASE}/stream/series/tt0903747%3A1%3A2.json`));
    assert.ok(requestedUrls.includes(`${DESIFLIX_BASE}/stream/series/tt0903747%3A1%3A2.json`));
  });
});

describe('Stremio addon mode + direct URL intake', () => {
  async function createTestApp({ accessToken = '', fileBytes = null } = {}) {
    const tmpDir = makeTempDir();
    const payload = fileBytes || Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    const providerUrls = [];
    const providerFetch = makeProviderFetch(providerUrls);
    const directFetchUrls = [];

    const fetchImpl = async (url, init) => {
      const target = String(url);
      if (target === 'https://cinemeta.test/meta/movie/tt0133093.json') {
        return jsonResponse({
          meta: { id: 'tt0133093', name: 'The Matrix', type: 'movie', year: '1999', videos: [] },
        });
      }
      if (target === 'https://cdn.hdhub.test/files/dune-1080p.mkv') {
        directFetchUrls.push({ url: target, method: init?.method || 'GET' });
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'video/x-matroska', 'Content-Length': String(payload.length) },
        });
      }
      return providerFetch(url, init);
    };

    let wtAddCalls = 0;
    const fakeFactory = async () => {
      const client = new EventEmitter();
      client.get = async () => null;
      client.add = () => {
        wtAddCalls += 1;
        const torrent = new EventEmitter();
        torrent.files = [];
        torrent.pieces = [];
        torrent.numPeers = 0;
        torrent.downloadSpeed = 0;
        torrent.uploadSpeed = 0;
        torrent.ready = false;
        torrent.done = false;
        torrent.destroy = (_opts, cb) => cb?.();
        return torrent;
      };
      client.destroy = (cb) => {
        if (typeof cb === 'function') cb();
      };
      return client;
    };

    const { app, leecher, cache } = createApp({
      config: {
        port: 0,
        host: '127.0.0.1',
        publicBaseUrl: '',
        accessToken,
        allowedHosts: [],
        cacheDir: tmpDir,
        cacheCapBytes: 10 * 1024 * 1024,
        targetCapBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        cacheCapExplicit: false,
        cacheCapForced: false,
        cinemetaBaseUrl: 'https://cinemeta.test',
        torrentioBaseUrl: 'https://torrentio.test',
        torrentioConfig: 'sort=seeders',
        cometBaseUrl: 'https://comet.test',
        hdhubBaseUrl: HDHUB_BASE,
        desiflixBaseUrl: DESIFLIX_BASE,
        stremioPlayWaitMs: 250,
        maxConns: 20,
        downloadLimit: -1,
        uploadLimit: -1,
        metadataTimeoutMs: 10_000,
        stallTimeoutMs: 120_000,
        maxConcurrentJobs: 20,
        maxJobBytes: 0,
        trackerAllowlist: [],
        maxSseClients: 8,
        sseIntervalMs: 1500,
        rateLimitLeechPerMin: 100,
        rateLimitApiPerMin: 1000,
        rateLimitDlPerMin: 1000,
        rateLimitSsePerMin: 100,
        rateLimitHealthPerMin: 1000,
        maxConcurrentStreams: 16,
        maxStreamsPerIp: 4,
        streamIdleTimeoutMs: 120_000,
      },
      publicDir: path.join(tmpDir, 'nonexistent-public'),
      fetchImpl,
      webTorrentFactory: fakeFactory,
      maintenanceIntervalMs: 0,
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    return {
      base,
      tmpDir,
      payload,
      providerUrls,
      directFetchUrls,
      getWtAddCalls: () => wtAddCalls,
      cache,
      leecher,
      async close() {
        server.close();
        await leecher.shutdown();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  }

  it('serves manifest with CORS and token-scoped paths', async () => {
    const ctx = await createTestApp({ accessToken: 'stremio-secret' });
    try {
      const unauth = await fetch(`${ctx.base}/stremio/manifest.json`);
      assert.equal(unauth.status, 401);

      const wrong = await fetch(`${ctx.base}/stremio/wrong-token/manifest.json`);
      assert.equal(wrong.status, 401);

      const viaPath = await fetch(`${ctx.base}/stremio/stremio-secret/manifest.json`);
      assert.equal(viaPath.status, 200);
      assert.equal(viaPath.headers.get('access-control-allow-origin'), '*');
      const manifest = await viaPath.json();
      assert.equal(manifest.id, 'community.freakymagnets');
      assert.ok(manifest.resources.includes('stream'));
      assert.ok(manifest.types.includes('movie'));
      assert.ok(manifest.types.includes('series'));

      const viaQuery = await fetch(`${ctx.base}/stremio/manifest.json?token=stremio-secret`);
      assert.equal(viaQuery.status, 200);

      const streamUnauth = await fetch(`${ctx.base}/stremio/stream/movie/tt0133093.json`);
      assert.equal(streamUnauth.status, 401);
      const streamAuth = await fetch(`${ctx.base}/stremio/stremio-secret/stream/movie/tt0133093.json`);
      assert.equal(streamAuth.status, 200);
    } finally {
      await ctx.close();
    }
  });

  it('returns merged stream results pointing at /stremio/play URLs and downloads url streams into /dl', async () => {
    const ctx = await createTestApp();
    try {
      const streamRes = await fetch(`${ctx.base}/stremio/stream/movie/tt0133093.json`);
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get('access-control-allow-origin'), '*');
      const { streams } = await streamRes.json();
      assert.equal(streams.length, 4);

      const hdhubStream = streams.find((s) => s.name === 'Freakymagnets · HDHub');
      assert.ok(hdhubStream, 'HDHub stream present');
      assert.ok(hdhubStream.url.includes(`/stremio/play/${directJobIdFor('https://cdn.hdhub.test/files/dune-1080p.mkv')}/`));
      assert.ok(!hdhubStream.url.startsWith('https://cdn.hdhub.test'), 'must not expose the raw scraper link');
      assert.ok(hdhubStream.description.includes('Dune.2024.1080p.HDHub.mkv'));

      const desiflixStream = streams.find((s) => s.name === 'Freakymagnets · DesiFlix');
      assert.ok(desiflixStream);
      assert.ok(desiflixStream.url.includes('/stremio/play/d-'));

      const torrentioStream = streams.find((s) => s.name === 'Freakymagnets · Torrentio');
      assert.ok(torrentioStream.url.includes(`/stremio/play/${TORRENTIO_HASH}-0/`));

      // Play the HDHub direct stream: server downloads the file into cache and serves it
      const playRes = await fetch(hdhubStream.url);
      assert.equal(playRes.status, 200);
      assert.equal(await playRes.text(), ctx.payload.toString());
      assert.equal(ctx.directFetchUrls.length, 1);
      assert.equal(ctx.getWtAddCalls(), 0, 'direct streams must not touch WebTorrent');

      // Range request served from disk cache
      const rangeRes = await fetch(hdhubStream.url, { headers: { Range: 'bytes=0-9' } });
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), '0123456789');
      assert.equal(ctx.directFetchUrls.length, 1, 'cached download must not be fetched twice');

      // Cache entry stores only the URL-derived id + source URL, file exists on disk
      const directId = directJobIdFor('https://cdn.hdhub.test/files/dune-1080p.mkv');
      const entry = ctx.cache.getEntry(directId);
      assert.equal(entry.kind, 'direct');
      assert.equal(entry.sourceUrl, 'https://cdn.hdhub.test/files/dune-1080p.mkv');
      assert.equal(entry.status, 'ready');
      const diskFile = ctx.cache.resolveEntryFile(entry);
      assert.ok(diskFile && fs.existsSync(diskFile));
      assert.equal(fs.statSync(diskFile).size, ctx.payload.length);

      // /dl works for the direct job too
      const dlRes = await fetch(`${ctx.base}/dl/${directId}/Dune.2024.1080p.HDHub.mkv?download=1`);
      assert.equal(dlRes.status, 200);
      assert.ok(dlRes.headers.get('content-disposition').startsWith('attachment;'));
      assert.equal(await dlRes.text(), ctx.payload.toString());

      // Torrent play path stays on WebTorrent
      const torrentRes = await fetch(torrentioStream.url);
      assert.equal(torrentRes.status, 202);
      assert.equal(ctx.getWtAddCalls(), 1);
    } finally {
      await ctx.close();
    }
  });

  it('exposes direct-URL intake through POST /api/leech and rejects unsafe URLs', async () => {
    const ctx = await createTestApp();
    try {
      const bad = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'http://127.0.0.1/secret.mkv' }),
      });
      assert.equal(bad.status, 400);

      const res = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://cdn.hdhub.test/files/dune-1080p.mkv',
          title: 'Dune',
          filename: 'Dune.mkv',
          type: 'movie',
          imdbId: 'tt0133093',
        }),
      });
      assert.ok(res.status === 202 || res.status === 200);
      const { job } = await res.json();
      assert.equal(job.kind, 'direct');
      assert.ok(job.id.startsWith('d-'));
      assert.equal(job.directUrl.includes(`/dl/${job.id}/Dune.mkv`), true);

      const waited = await ctx.leecher.waitForJob(job.id, { timeoutMs: 3000 });
      assert.equal(waited.status, 'ready');
      assert.equal(waited.totalBytes, ctx.payload.length);

      const dl = await fetch(`${ctx.base}${new URL(job.directUrl).pathname}`);
      assert.equal(dl.status, 200);
      assert.equal(await dl.text(), ctx.payload.toString());

      // Catalog lists the cached item
      const catalogRes = await fetch(`${ctx.base}/stremio/catalog/movie/freakymagnets-cache.json`);
      assert.equal(catalogRes.status, 200);
      const { metas } = await catalogRes.json();
      assert.ok(metas.some((m) => m.id === 'tt0133093' && m.name === 'Dune'));
    } finally {
      await ctx.close();
    }
  });

  it('proxies Cinemeta meta and tolerates upstream metadata errors', async () => {
    const ctx = await createTestApp();
    try {
      const res = await fetch(`${ctx.base}/stremio/meta/movie/tt0133093.json`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.meta.name, 'The Matrix');

      // Unknown metadata upstream 404 -> addon returns { meta: null } 404
      const missing = await fetch(`${ctx.base}/stremio/meta/movie/tt0000000.json`);
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).meta, null);
    } finally {
      await ctx.close();
    }
  });

  it('persists direct downloads across restart and fails cleanly on upstream errors', async () => {
    const tmpDir = makeTempDir('fm-direct-restart-');
    const payload = Buffer.from('RESTART-PERSISTED-DIRECT-BYTES');
    const fileUrl = 'https://cdn.hdhub.test/files/dune-1080p.mkv';
    const missingUrl = 'https://cdn.example.com/missing.mkv';
    const directFetch = async (url) => {
      if (String(url) === fileUrl) {
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Type': 'video/x-matroska', 'Content-Length': String(payload.length) },
        });
      }
      return new Response('not found', { status: 404 });
    };
    const makeConfig = () => ({
      port: 0,
      host: '127.0.0.1',
      publicBaseUrl: '',
      accessToken: '',
      allowedHosts: [],
      cacheDir: tmpDir,
      cacheCapBytes: 10 * 1024 * 1024,
      targetCapBytes: 10 * 1024 * 1024,
      minFreeDiskBytes: 0,
      cacheCapExplicit: false,
      cacheCapForced: false,
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: '',
      cometBaseUrl: 'https://comet.test',
      hdhubBaseUrl: HDHUB_BASE,
      desiflixBaseUrl: DESIFLIX_BASE,
      maxConns: 20,
      downloadLimit: -1,
      uploadLimit: -1,
      metadataTimeoutMs: 10_000,
      stallTimeoutMs: 120_000,
      maxConcurrentJobs: 20,
      maxJobBytes: 0,
      trackerAllowlist: [],
      maxSseClients: 8,
      sseIntervalMs: 1500,
      rateLimitLeechPerMin: 100,
      rateLimitApiPerMin: 1000,
      rateLimitDlPerMin: 1000,
      rateLimitSsePerMin: 100,
      rateLimitHealthPerMin: 1000,
      maxConcurrentStreams: 16,
      maxStreamsPerIp: 4,
      streamIdleTimeoutMs: 120_000,
    });
    const directId = directJobIdFor(fileUrl);
    try {
      const first = createApp({
        config: makeConfig(),
        publicDir: path.join(tmpDir, 'no-public'),
        fetchImpl: directFetch,
        maintenanceIntervalMs: 0,
      });
      try {
        const { job } = await first.leecher.startDirectJob({ url: fileUrl, title: 'Dune' }, '');
        assert.equal(job.id, directId);
        const waited = await first.leecher.waitForJob(directId, { timeoutMs: 3000 });
        assert.equal(waited.status, 'ready');

        // Upstream failure -> error job, no leftover .part file, no ready entry
        const missingId = directJobIdFor(missingUrl);
        await first.leecher.startDirectJob({ url: missingUrl }, '');
        const failed = await first.leecher.waitForJob(missingId, { timeoutMs: 3000 });
        assert.equal(failed.status, 'error');
        assert.ok(failed.error.includes('HTTP 404'));
        const failedDir = first.cache.resolveEntryDir(missingId);
        assert.deepEqual(fs.readdirSync(failedDir), [], 'partial download file is cleaned up');
        assert.equal(first.cache.getEntry(missingId).status, 'error');
      } finally {
        await first.leecher.shutdown();
      }

      // Restart against the same cache dir: direct entry restores as a ready job
      const second = createApp({
        config: makeConfig(),
        publicDir: path.join(tmpDir, 'no-public'),
        fetchImpl: directFetch,
        maintenanceIntervalMs: 0,
      });
      try {
        const restored = second.leecher.getJob(directId);
        assert.ok(restored, 'direct job restored after restart');
        assert.equal(restored.kind, 'direct');
        assert.equal(restored.status, 'ready');
        assert.equal(restored.totalBytes, payload.length);
        const entry = second.cache.getEntry(directId);
        assert.equal(entry.kind, 'direct');
        assert.equal(entry.sourceUrl, fileUrl);

        const server = http.createServer(second.app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const base = `http://127.0.0.1:${server.address().port}`;
        try {
          const dl = await fetch(`${base}/dl/${directId}/Dune.mkv`);
          assert.equal(dl.status, 200);
          assert.equal(await dl.text(), payload.toString());
        } finally {
          server.close();
        }
      } finally {
        await second.leecher.shutdown();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
