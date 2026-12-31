import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { computeCacheCap, GiB } from '../server/config.js';
import {
  base32ToHex,
  buildMagnet,
  isValidJobId,
  jobIdFor,
  mimeTypeForFilename,
  normalizeInfoHash,
  parseMagnet,
  parseStreamEntry,
  safeFilename,
  sortStreams,
} from '../server/torrent-parser.js';
import { DiskCacheManager, isPathInside } from '../server/cache.js';
import { UpstreamClient } from '../server/upstream.js';
import { createApp } from '../server/index.js';

function makeTempDir(prefix = 'fm-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedFile(filePath, sizeBytes, contentByte = 65) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(sizeBytes, contentByte);
  fs.writeFileSync(filePath, buf);
}

describe('config.computeCacheCap', () => {
  it('computes auto cap with 12 GiB headroom bounded to [2 GiB, 50 GiB]', () => {
    const low = computeCacheCap({ freeDiskBytes: 8 * GiB, totalDiskBytes: 40 * GiB });
    assert.equal(low.capBytes, 2 * GiB);
    assert.equal(low.minFreeDiskBytes, 4 * GiB); // min(5 GiB, 10% of 40 GiB)

    const mid = computeCacheCap({ freeDiskBytes: 30 * GiB, totalDiskBytes: 100 * GiB });
    assert.equal(mid.capBytes, 18 * GiB);
    assert.equal(mid.minFreeDiskBytes, 5 * GiB);

    const high = computeCacheCap({ freeDiskBytes: 200 * GiB, totalDiskBytes: 500 * GiB });
    assert.equal(high.capBytes, 50 * GiB);
  });

  it('clamps explicit CACHE_CAP_GB to free - 4 GiB unless force=true', () => {
    const clamped = computeCacheCap({
      freeDiskBytes: 20 * GiB,
      totalDiskBytes: 100 * GiB,
      envCapGb: 40,
      force: false,
    });
    assert.equal(clamped.clamped, true);
    assert.equal(clamped.targetCapBytes, 40 * GiB);
    assert.equal(clamped.capBytes, 16 * GiB);

    const forced = computeCacheCap({
      freeDiskBytes: 20 * GiB,
      totalDiskBytes: 100 * GiB,
      envCapGb: 40,
      force: true,
    });
    assert.equal(forced.clamped, false);
    assert.equal(forced.capBytes, 40 * GiB);
  });

  it('adds existingCacheBytes back when computing cap on restart', () => {
    const restarted = computeCacheCap({
      freeDiskBytes: 28 * GiB,
      totalDiskBytes: 64 * GiB,
      existingCacheBytes: 32 * GiB,
    });
    assert.equal(restarted.capBytes, 48 * GiB);
    assert.equal(restarted.freeDiskBytes, 28 * GiB);

    const clampedOnRestart = computeCacheCap({
      freeDiskBytes: 10 * GiB,
      totalDiskBytes: 64 * GiB,
      existingCacheBytes: 30 * GiB,
      envCapGb: 40,
      force: false,
    });
    assert.equal(clampedOnRestart.clamped, true);
    assert.equal(clampedOnRestart.capBytes, 36 * GiB);
  });
});

describe('torrent-parser', () => {
  const sampleHash = '0123456789abcdef0123456789abcdef01234567';
  // RFC 4648 base32 encoding of 0x0123456789abcdef0123456789abcdef01234567
  const sampleBase32 = 'AERUKZ4JVPG66AJDIVTYTK6N54ASGRLH';

  it('validates and normalizes hex and base32 infoHashes', () => {
    assert.equal(normalizeInfoHash(sampleHash.toUpperCase()), sampleHash);
    assert.equal(base32ToHex(sampleBase32), sampleHash);
    assert.equal(normalizeInfoHash(sampleBase32), sampleHash);
    assert.throws(() => normalizeInfoHash('not-a-hash'));
    assert.throws(() => normalizeInfoHash('0189'.repeat(8)));
  });

  it('builds and parses magnet URIs safely', () => {
    const magnet = buildMagnet({
      infoHash: sampleHash.toUpperCase(),
      name: 'My Movie [2025] 1080p.mkv',
      trackers: ['udp://custom.tracker:6969/announce', 'javascript:alert(1)'],
    });
    assert.ok(magnet.startsWith(`magnet:?xt=urn:btih:${sampleHash}&dn=`));
    assert.ok(magnet.includes(encodeURIComponent('udp://custom.tracker:6969/announce')));
    assert.ok(!magnet.includes('javascript:'));

    const parsedHex = parseMagnet(magnet);
    assert.equal(parsedHex.infoHash, sampleHash);
    assert.equal(parsedHex.name, 'My Movie [2025] 1080p.mkv');
    assert.ok(parsedHex.trackers.includes('udp://custom.tracker:6969/announce'));

    const parsedB32 = parseMagnet(`magnet:?xt=urn:btih:${sampleBase32}&dn=Base32Test`);
    assert.equal(parsedB32.infoHash, sampleHash);
    assert.equal(parsedB32.name, 'Base32Test');

    assert.throws(() => parseMagnet('https://example.com/not-magnet'));
    assert.throws(() => parseMagnet('magnet:?dn=NoHash'));
  });

  it('generates deterministic safe job IDs, filenames, and mime types', () => {
    assert.equal(jobIdFor(sampleHash.toUpperCase(), 3), `${sampleHash}-3`);
    assert.equal(jobIdFor(sampleHash, null), `${sampleHash}-auto`);
    assert.equal(jobIdFor(sampleHash, -1), `${sampleHash}-auto`);
    assert.equal(isValidJobId(`${sampleHash}-3`), true);
    assert.equal(isValidJobId(`${sampleHash}-auto`), true);
    assert.equal(isValidJobId('../etc/passwd'), false);
    assert.equal(isValidJobId(`${sampleHash}-../x`), false);

    assert.equal(safeFilename('../../evil/path/movie:2025*.mkv'), 'movie 2025 .mkv');
    assert.equal(safeFilename('..\\..\\secret\x00file.mp4'), 'secret file.mp4');
    assert.equal(safeFilename('...'), 'video.mkv');

    assert.equal(mimeTypeForFilename('movie.mkv'), 'video/x-matroska');
    assert.equal(mimeTypeForFilename('clip.mp4'), 'video/mp4');
    assert.equal(mimeTypeForFilename('sub.vtt'), 'text/vtt; charset=utf-8');
    assert.equal(mimeTypeForFilename('blob.bin'), 'application/octet-stream');
  });

  it('parses and sorts Torrentio & Comet streams', () => {
    const torrentioStream = parseStreamEntry({
      name: 'Torrentio\n4k DV | HDR10',
      title: 'Dune.Part.Two.2024.2160p.WEB-DL.DV.HDR10.HEVC\n👤 145 💾 18.4 GB ⚙️ 1337x\n🇬🇧 🇪🇸',
      infoHash: sampleHash,
      fileIdx: 2,
      behaviorHints: { filename: 'Dune.Part.Two.2024.2160p.mkv' },
    });

    assert.equal(torrentioStream.quality, '4K');
    assert.equal(torrentioStream.hdr, 'DV / HDR10');
    assert.equal(torrentioStream.codec, 'HEVC');
    assert.equal(torrentioStream.seeders, 145);
    assert.equal(torrentioStream.provider, '1337x');
    assert.equal(torrentioStream.fileIdx, 2);
    assert.equal(torrentioStream.filename, 'Dune.Part.Two.2024.2160p.mkv');
    assert.ok(torrentioStream.languages.includes('English'));
    assert.ok(torrentioStream.languages.includes('Spanish'));
    assert.ok(torrentioStream.sizeBytes > 18 * GiB);

    const cometStream = parseStreamEntry({
      name: 'Comet\n1080p',
      description: 'Some.Movie.2024.1080p.x264.mkv\n👤 300 💾 2.1 GB',
      infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      behaviorHints: { videoSize: 2_100_000_000 },
    });

    const sorted = sortStreams([cometStream, torrentioStream]);
    assert.equal(sorted[0].quality, '4K');
    assert.equal(sorted[1].quality, '1080p');
  });
});

describe('DiskCacheManager', () => {
  it('enforces LRU eviction order, protects active IDs, and cleans orphans', () => {
    const tmpDir = makeTempDir('fm-cache-');
    try {
      const idOldReady = `${'1'.repeat(40)}-0`;
      const idError = `${'2'.repeat(40)}-0`;
      const idPartial = `${'3'.repeat(40)}-0`;
      const idProtected = `${'4'.repeat(40)}-0`;
      const orphanDir = path.join(tmpDir, 'orphan-directory');
      fs.mkdirSync(orphanDir, { recursive: true });
      writeSizedFile(path.join(orphanDir, 'junk.bin'), 500);

      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 2500,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();

      // Orphan directory must be removed on init
      assert.equal(fs.existsSync(orphanDir), false);

      for (const [id, status, ts, size] of [
        [idOldReady, 'ready', 1000, 1000],
        [idError, 'error', 2000, 1000],
        [idPartial, 'downloading', 500, 1000],
        [idProtected, 'ready', 100, 1000],
      ]) {
        const dir = cache.ensureEntryDir(id);
        writeSizedFile(path.join(dir, 'video.mkv'), size);
        cache.upsertEntry({
          id,
          infoHash: id.slice(0, 40),
          fileIdx: 0,
          relativeFilePath: 'video.mkv',
          filename: 'video.mkv',
          status,
          sizeBytes: size,
          lastAccessedAt: ts,
        });
      }
      cache.saveSync();

      // Ignore cache-meta.json and .tmp files in usage calculation
      fs.writeFileSync(path.join(tmpDir, 'stale.tmp'), Buffer.alloc(5000));
      assert.equal(cache.getUsedBytes(), 4000);

      const res = cache.enforceCap({
        protectedIds: new Set([idProtected]),
        incomingBytes: 0,
      });

      // Evicts oldest ready/error first (idOldReady then idError), keeping idPartial and idProtected
      assert.deepEqual(
        res.evicted.map((e) => e.id),
        [idOldReady, idError],
      );
      assert.equal(cache.getEntry(idOldReady), null);
      assert.equal(cache.getEntry(idError), null);
      assert.ok(cache.getEntry(idPartial));
      assert.ok(cache.getEntry(idProtected));
      assert.equal(cache.getUsedBytes(), 2000);

      // Path safety checks
      assert.equal(isPathInside(tmpDir, path.join(tmpDir, idPartial)), true);
      assert.equal(isPathInside(tmpDir, path.join(tmpDir, '../escape')), false);
      assert.equal(cache.resolveEntryDir('../escape'), null);
      assert.equal(
        cache.resolveEntryFile({ id: idPartial, relativeFilePath: '../../etc/passwd' }),
        null,
      );

      cache.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('UpstreamClient', () => {
  it('uses Cinemeta extra syntax and falls back from Torrentio to Comet', async () => {
    const requestedUrls = [];
    const fakeFetch = async (url) => {
      requestedUrls.push(url);
      if (url.includes('/catalog/movie/top/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            metas: [{ id: 'tt0133093', name: 'The Matrix', type: 'movie', year: '1999' }],
          }),
        };
      }
      if (url.includes('/meta/series/tt0903747.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            meta: {
              id: 'tt0903747',
              name: 'Breaking Bad',
              type: 'series',
              videos: [
                { id: 'tt0903747:2:1', title: 'Seven Thirty-Seven', season: 2, episode: 1 },
                { id: 'tt0903747:1:2', title: "Cat's in the Bag", season: 1, episode: 2 },
                { id: 'tt0903747:1:1', title: 'Pilot', season: 1, episode: 1 },
              ],
            },
          }),
        };
      }
      if (url.startsWith('https://torrentio.test/')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      if (url.startsWith('https://comet.test/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            streams: [
              {
                name: 'Comet\n1080p',
                description: 'Fallback.1080p.mkv\n👤 88 💾 4.2 GB',
                infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: 'sort=seeders',
      cometBaseUrl: 'https://comet.test',
      fetchImpl: fakeFetch,
    });

    const cat = await client.fetchCatalog({ type: 'movie', catalogId: 'top', search: 'matrix', skip: 20 });
    assert.equal(cat.metas.length, 1);
    assert.ok(requestedUrls[0].endsWith('/catalog/movie/top/search=matrix&skip=20.json'));

    const meta = await client.fetchMeta({ type: 'series', id: 'tt0903747' });
    assert.deepEqual(
      meta.meta.videos.map((v) => v.id),
      ['tt0903747:1:1', 'tt0903747:1:2', 'tt0903747:2:1'],
    );

    const streams = await client.fetchStreams({ type: 'movie', id: 'tt0133093' });
    assert.equal(streams.source, 'comet');
    assert.ok(streams.warning && streams.warning.includes('429'));
    assert.equal(streams.streams.length, 1);
    assert.ok(requestedUrls.some((u) => u.startsWith('https://torrentio.test/sort=seeders/stream/movie/tt0133093.json')));
  });
});

describe('HTTP API integration', () => {
  it('enforces auth, validates inputs, deduplicates jobs, and serves Range requests', async () => {
    const tmpDir = makeTempDir('fm-http-');
    const fakeHash = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    const readyId = `${fakeHash}-0`;
    const samplePayload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    // Pre-populate a ready file on disk to test zero-network dedupe & Range streaming
    const entryDir = path.join(tmpDir, readyId);
    fs.mkdirSync(entryDir, { recursive: true });
    fs.writeFileSync(path.join(entryDir, 'sample.mp4'), samplePayload);
    fs.writeFileSync(
      path.join(tmpDir, 'cache-meta.json'),
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: readyId,
            infoHash: fakeHash,
            fileIdx: 0,
            dirName: readyId,
            relativeFilePath: 'sample.mp4',
            filename: 'sample.mp4',
            title: 'Sample Video',
            sizeBytes: samplePayload.length,
            status: 'ready',
            createdAt: Date.now(),
            lastAccessedAt: Date.now(),
          },
        ],
      }),
    );

    let wtAddCalls = 0;
    const fakeFactory = async () => {
      const client = new EventEmitter();
      client.get = async () => null;
      client.add = () => {
        wtAddCalls += 1;
        const torrent = new EventEmitter();
        torrent.files = [];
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

    const { app, leecher } = createApp({
      config: {
        port: 0,
        host: '127.0.0.1',
        publicBaseUrl: '',
        accessToken: 'secret-token',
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
        maxConns: 20,
        downloadLimit: -1,
        uploadLimit: -1,
        metadataTimeoutMs: 10_000,
      },
      publicDir: path.join(tmpDir, 'nonexistent-public'),
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ metas: [] }),
      }),
      webTorrentFactory: fakeFactory,
      maintenanceIntervalMs: 0,
    });

    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    try {
      // Health is public and sets security headers
      const healthRes = await fetch(`${base}/api/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.authRequired, true);

      // Auth required on protected routes
      const unauthRes = await fetch(`${base}/api/jobs`);
      assert.equal(unauthRes.status, 401);

      const authHeaders = { Authorization: 'Bearer secret-token' };

      // Invalid catalog type
      const badType = await fetch(`${base}/api/catalog/anime/top`, { headers: authHeaders });
      assert.equal(badType.status, 400);

      // Unknown API route returns JSON 404
      const missingApi = await fetch(`${base}/api/does-not-exist`, { headers: authHeaders });
      assert.equal(missingApi.status, 404);
      const missingJson = await missingApi.json();
      assert.ok(missingJson.error);

      // Invalid leech payload
      const badLeech = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnet: 'not-a-magnet' }),
      });
      assert.equal(badLeech.status, 400);

      // Deduplicating ready job returns immediately with zero WebTorrent network activity
      const leechRes = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'magnets.example.com',
        },
        body: JSON.stringify({ infoHash: fakeHash, fileIdx: 0 }),
      });
      assert.equal(leechRes.status, 200);
      const leechData = await leechRes.json();
      assert.equal(leechData.reused, true);
      assert.equal(leechData.job.status, 'ready');
      assert.equal(leechData.job.directUrl, `https://magnets.example.com/dl/${readyId}/sample.mp4`);
      assert.equal(leechData.job.downloadUrl, `https://magnets.example.com/dl/${readyId}/sample.mp4?download=1`);
      assert.equal(wtAddCalls, 0);

      // Path traversal rejected on /dl and /api/jobs
      const traversalRes = await fetch(`${base}/dl/..%2Fetc%2Fpasswd?token=secret-token`);
      assert.equal(traversalRes.status, 400);

      // HEAD & Range streaming via ?token= query param
      const headRes = await fetch(`${base}/dl/${readyId}/sample.mp4?token=secret-token`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(headRes.headers.get('content-type'), 'video/mp4');
      assert.equal(Number(headRes.headers.get('content-length')), samplePayload.length);
      assert.ok(headRes.headers.get('content-disposition').startsWith('inline;'));

      const rangeRes = await fetch(`${base}/dl/${readyId}/sample.mp4?token=secret-token`, {
        headers: { Range: 'bytes=0-9' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${samplePayload.length}`);
      assert.equal(await rangeRes.text(), '0123456789');

      const badRangeRes = await fetch(`${base}/dl/${readyId}/sample.mp4?token=secret-token`, {
        headers: { Range: 'bytes=999-1000' },
      });
      assert.equal(badRangeRes.status, 416);

      const dlRes = await fetch(`${base}/dl/${readyId}/sample.mp4?token=secret-token&download=1`);
      assert.equal(dlRes.status, 200);
      assert.ok(dlRes.headers.get('content-disposition').startsWith('attachment;'));
      assert.equal(await dlRes.text(), samplePayload.toString());

      // SSE initial snapshot
      const sseController = new AbortController();
      const sseRes = await fetch(`${base}/api/events?token=secret-token`, { signal: sseController.signal });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));
      const reader = sseRes.body.getReader();
      const { value } = await reader.read();
      const chunk = Buffer.from(value).toString('utf8');
      assert.ok(chunk.includes('event: state'));
      assert.ok(chunk.includes(readyId));
      sseController.abort();

      // Purge cache clears ready file
      const purgeRes = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(purgeRes.status, 200);
      const purgeJson = await purgeRes.json();
      assert.deepEqual(purgeJson.removed, [readyId]);
      assert.equal(fs.existsSync(entryDir), false);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
