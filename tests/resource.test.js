import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  buildMagnet,
  isAllowedTrackerUrl,
  isPrivateTrackerHost,
  parseMagnet,
  parseStreamEntry,
} from '../server/torrent-parser.js';
import { loadConfig } from '../server/config.js';
import { DiskCacheManager } from '../server/cache.js';
import { LeecherManager } from '../server/leecher.js';
import { SseHub } from '../server/sse.js';
import { RateLimiter } from '../server/ratelimit.js';
import { applyServerTimeouts, createApp } from '../server/index.js';

function makeTempDir(prefix = 'fm-resource-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedFile(filePath, sizeBytes, contentByte = 65) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, contentByte));
}

function makeAppConfig(cacheDir, overrides = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    publicBaseUrl: '',
    accessToken: '',
    cacheDir,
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
    ...overrides,
  };
}

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeFile({ name, length, filePath = null }) {
  return {
    name,
    path: filePath || name,
    length,
    downloaded: 0,
    progress: 0,
    selected: false,
    selectCalls: 0,
    deselectCalls: 0,
    select() {
      this.selected = true;
      this.selectCalls += 1;
    },
    deselect() {
      this.selected = false;
      this.deselectCalls += 1;
    },
  };
}

function makeFakeTorrent() {
  const torrent = new EventEmitter();
  torrent.files = [];
  torrent.pieces = [];
  torrent.numPeers = 0;
  torrent.downloadSpeed = 0;
  torrent.uploadSpeed = 0;
  torrent.ready = false;
  torrent.done = false;
  torrent.destroyed = false;
  torrent.deselect = () => {};
  torrent.destroy = (_opts, cb) => {
    torrent.destroyed = true;
    if (typeof cb === 'function') cb();
  };
  return torrent;
}

function makeFakeEngine() {
  const state = { clients: [], torrents: [], addCalls: [] };
  const factory = async () => {
    const client = new EventEmitter();
    client.added = [];
    client.destroyed = false;
    client.get = async () => null;
    client.add = (magnet, opts) => {
      const torrent = makeFakeTorrent();
      client.added.push({ magnet, opts, torrent });
      state.addCalls.push({ magnet, opts, client, torrent });
      state.torrents.push(torrent);
      return torrent;
    };
    client.destroy = (cb) => {
      client.destroyed = true;
      if (typeof cb === 'function') cb();
    };
    state.clients.push(client);
    return client;
  };
  return { state, factory };
}

function readyTorrent(torrent, files) {
  torrent.files = files;
  torrent.ready = true;
  torrent.emit('ready');
}

function makeCache(tmpDir, overrides = {}) {
  return new DiskCacheManager({
    cacheDir: tmpDir,
    capBytes: 10 * 1024 * 1024,
    minFreeDiskBytes: 0,
    maintenanceIntervalMs: 0,
    ...overrides,
  }).init();
}

describe('H4 cap refusal and oversize rejection before download', () => {
  it('rejects a file larger than the cache cap without selecting or downloading it', async () => {
    const tmpDir = makeTempDir('fm-h4-cap-');
    try {
      const cache = makeCache(tmpDir, { capBytes: 1000 });
      const engine = makeFakeEngine();
      const leecher = new LeecherManager({
        cache,
        metadataTimeoutMs: 5000,
        stallTimeoutMs: 60_000,
        webTorrentFactory: engine.factory,
      }).init();

      const hash = 'a'.repeat(40);
      const id = `${hash}-0`;
      await leecher.startJob({ infoHash: hash, fileIdx: 0 });
      const job = leecher.jobs.get(id);
      const torrent = engine.state.torrents[0];
      const file = makeFakeFile({ name: 'huge.mkv', length: 5000, filePath: 'huge.mkv' });
      readyTorrent(torrent, [file]);

      assert.equal(job.status, 'error');
      assert.match(job.error, /too large to cache/);
      assert.equal(file.selectCalls, 0);
      assert.equal(file.selected, false);
      assert.equal(torrent.destroyed, true);
      assert.equal(engine.state.clients[0].destroyed, true);
      assert.equal(cache.getEntry(id).status, 'error');
      assert.match(cache.getEntry(id).error, /too large to cache/);
      assert.equal(fs.existsSync(path.join(tmpDir, id, 'huge.mkv')), false);

      await leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces MAX_JOB_BYTES and rejects files that do not fit alongside active reservations', async () => {
    const tmpDir = makeTempDir('fm-h4-reserve-');
    try {
      const cache = makeCache(tmpDir, { capBytes: 1000 });
      const engine = makeFakeEngine();
      const leecher = new LeecherManager({
        cache,
        metadataTimeoutMs: 5000,
        stallTimeoutMs: 60_000,
        maxJobBytes: 800,
        webTorrentFactory: engine.factory,
      }).init();

      // MAX_JOB_BYTES rejection
      const hashTooBig = 'b'.repeat(40);
      await leecher.startJob({ infoHash: hashTooBig, fileIdx: 0 });
      const tooBigJob = leecher.jobs.get(`${hashTooBig}-0`);
      const tooBigFile = makeFakeFile({ name: 'big.mkv', length: 900, filePath: 'big.mkv' });
      readyTorrent(engine.state.torrents[0], [tooBigFile]);
      assert.equal(tooBigJob.status, 'error');
      assert.match(tooBigJob.error, /maximum per-job size/);
      assert.equal(tooBigFile.selectCalls, 0);

      // First job admits 700 bytes and reserves them.
      const hashA = 'c'.repeat(40);
      const idA = `${hashA}-0`;
      await leecher.startJob({ infoHash: hashA, fileIdx: 0 });
      const jobA = leecher.jobs.get(idA);
      const fileA = makeFakeFile({ name: 'a.mkv', length: 700, filePath: 'a.mkv' });
      readyTorrent(engine.state.torrents[1], [fileA]);
      assert.equal(jobA.status, 'downloading');
      assert.equal(fileA.selectCalls, 1);

      // Second job's 700 bytes cannot fit next to A's 700-byte reservation.
      const hashB = 'd'.repeat(40);
      await leecher.startJob({ infoHash: hashB, fileIdx: 0 });
      const jobB = leecher.jobs.get(`${hashB}-0`);
      const fileB = makeFakeFile({ name: 'b.mkv', length: 700, filePath: 'b.mkv' });
      readyTorrent(engine.state.torrents[2], [fileB]);
      assert.equal(jobB.status, 'error');
      assert.match(jobB.error, /does not fit in the cache cap/);
      assert.equal(fileB.selectCalls, 0);
      assert.equal(jobA.status, 'downloading');

      // Once A finishes, its reservation is released and a 300-byte file fits.
      writeSizedFile(path.join(tmpDir, idA, 'a.mkv'), 700);
      fileA.downloaded = 700;
      fileA.progress = 1;
      engine.state.torrents[1].done = true;
      engine.state.torrents[1].emit('done');
      assert.equal(jobA.status, 'ready');
      assert.equal(cache.getUsedBytes(), 700);

      const hashC = 'e'.repeat(40);
      const idC = `${hashC}-0`;
      await leecher.startJob({ infoHash: hashC, fileIdx: 0 });
      const jobC = leecher.jobs.get(idC);
      const fileC = makeFakeFile({ name: 'c.mkv', length: 300, filePath: 'c.mkv' });
      readyTorrent(engine.state.torrents[3], [fileC]);
      assert.equal(jobC.status, 'downloading');
      assert.equal(fileC.selectCalls, 1);

      await leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts unprotected cached entries to make room and refuses when free disk is below the reserve', async () => {
    const tmpDir = makeTempDir('fm-h4-free-');
    try {
      const cache = makeCache(tmpDir, { capBytes: 1000 });
      const oldId = `${'1'.repeat(40)}-0`;
      writeSizedFile(path.join(tmpDir, oldId, 'old.mkv'), 600);
      cache.upsertEntry({
        id: oldId,
        infoHash: '1'.repeat(40),
        fileIdx: 0,
        relativeFilePath: 'old.mkv',
        filename: 'old.mkv',
        status: 'ready',
        sizeBytes: 600,
      });
      const engine = makeFakeEngine();
      const leecher = new LeecherManager({
        cache,
        metadataTimeoutMs: 5000,
        stallTimeoutMs: 60_000,
        webTorrentFactory: engine.factory,
      }).init();

      const hash = '2'.repeat(40);
      const id = `${hash}-0`;
      await leecher.startJob({ infoHash: hash, fileIdx: 0 });
      const job = leecher.jobs.get(id);
      const file = makeFakeFile({ name: 'new.mkv', length: 800, filePath: 'new.mkv' });
      readyTorrent(engine.state.torrents[0], [file]);
      assert.equal(job.status, 'downloading');
      assert.equal(cache.getEntry(oldId), null);
      assert.equal(fs.existsSync(path.join(tmpDir, oldId)), false);
      await leecher.shutdown();

      // Fresh cache with an impossible free-space reserve refuses the job.
      const tmpDir2 = makeTempDir('fm-h4-free2-');
      try {
        const cache2 = makeCache(tmpDir2, { capBytes: 10 * 1024 * 1024, minFreeDiskBytes: 10 ** 18 });
        const engine2 = makeFakeEngine();
        const leecher2 = new LeecherManager({
          cache: cache2,
          metadataTimeoutMs: 5000,
          stallTimeoutMs: 60_000,
          webTorrentFactory: engine2.factory,
        }).init();
        const hash2 = '3'.repeat(40);
        await leecher2.startJob({ infoHash: hash2, fileIdx: 0 });
        const job2 = leecher2.jobs.get(`${hash2}-0`);
        const file2 = makeFakeFile({ name: 'v.mkv', length: 100, filePath: 'v.mkv' });
        readyTorrent(engine2.state.torrents[0], [file2]);
        assert.equal(job2.status, 'error');
        assert.match(job2.error, /Not enough free disk space/);
        assert.equal(file2.selectCalls, 0);
        await leecher2.shutdown();
      } finally {
        fs.rmSync(tmpDir2, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('H6 concurrent job cap and rate limits', () => {
  it('caps concurrent active jobs, allows dedupe, and frees a slot when a job fails', async () => {
    const tmpDir = makeTempDir('fm-h6-jobs-');
    const engine = makeFakeEngine();
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, { maxConcurrentJobs: 2, rateLimitLeechPerMin: 100 }),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const post = (body) => fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      assert.equal((await post({ infoHash: 'a'.repeat(40), fileIdx: 0 })).status, 202);
      assert.equal((await post({ infoHash: 'b'.repeat(40), fileIdx: 0 })).status, 202);
      assert.equal(engine.state.clients.length, 2);

      // Dedupe of an existing active job is not rejected by the cap.
      const dedupe = await post({ infoHash: 'a'.repeat(40), fileIdx: 0 });
      assert.equal(dedupe.status, 200);
      assert.equal((await dedupe.json()).reused, true);

      const limited = await post({ infoHash: 'c'.repeat(40), fileIdx: 0 });
      assert.equal(limited.status, 429);
      assert.ok(limited.headers.get('retry-after'));
      const limitedBody = await limited.json();
      assert.match(limitedBody.error, /Too many concurrent downloads \(max 2\)/);
      assert.equal(engine.state.clients.length, 2);
      assert.equal(leecher.jobs.size, 2);

      // Fail one active job -> its slot frees up.
      engine.state.torrents[0].emit('error', new Error('boom'));
      assert.equal(leecher.jobs.get(`${'a'.repeat(40)}-0`).status, 'error');
      const admitted = await post({ infoHash: 'c'.repeat(40), fileIdx: 0 });
      assert.equal(admitted.status, 202);
      assert.equal(engine.state.clients.length, 3);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces per-IP rate limits per bucket with 429 and Retry-After', async () => {
    const tmpDir = makeTempDir('fm-h6-rate-');
    const engine = makeFakeEngine();
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, {
        maxConcurrentJobs: 20,
        rateLimitLeechPerMin: 2,
        rateLimitApiPerMin: 5,
        rateLimitDlPerMin: 1,
        rateLimitSsePerMin: 100,
        rateLimitHealthPerMin: 100,
      }),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      // Leech bucket: 2 requests allowed, 3rd is 429.
      const postBad = () => fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnet: 'not-a-magnet' }),
      });
      assert.equal((await postBad()).status, 400);
      assert.equal((await postBad()).status, 400);
      const leechLimited = await postBad();
      assert.equal(leechLimited.status, 429);
      assert.ok(Number(leechLimited.headers.get('retry-after')) >= 1);
      assert.equal((await leechLimited.json()).code, 'RATE_LIMITED');
      assert.equal(engine.state.clients.length, 0);

      // Health has its own bucket and stays available.
      for (let i = 0; i < 4; i += 1) {
        const health = await fetch(`${base}/api/health`);
        assert.equal(health.status, 200);
      }

      // API bucket (5/min) already saw the 3 leech requests above; two more pass, third is 429.
      assert.equal((await fetch(`${base}/api/jobs`)).status, 200);
      assert.equal((await fetch(`${base}/api/jobs`)).status, 200);
      assert.equal((await fetch(`${base}/api/jobs`)).status, 429);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('refills tokens over time and tracks keys independently', () => {
    let now = 0;
    const limiter = new RateLimiter({ windowMs: 60_000, max: 2, now: () => now });
    assert.equal(limiter.consume('a').allowed, true);
    assert.equal(limiter.consume('a').allowed, true);
    const denied = limiter.consume('a');
    assert.equal(denied.allowed, false);
    assert.ok(denied.retryAfterSeconds >= 1);
    assert.equal(limiter.consume('b').allowed, true);

    now = 30_000;
    assert.equal(limiter.consume('a').allowed, true);
    assert.equal(limiter.consume('a').allowed, false);
    now = 90_000;
    assert.equal(limiter.consume('a').allowed, true);
    assert.equal(limiter.consume('a').allowed, true);
  });

  it('rate limits /dl requests', async () => {
    const tmpDir = makeTempDir('fm-h6-dl-');
    const readyId = `${'f'.repeat(40)}-0`;
    writeSizedFile(path.join(tmpDir, readyId, 'movie.mp4'), 16);
    fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
      version: 1,
      entries: [{
        id: readyId,
        infoHash: 'f'.repeat(40),
        fileIdx: 0,
        relativeFilePath: 'movie.mp4',
        filename: 'movie.mp4',
        title: 'Movie',
        sizeBytes: 16,
        status: 'ready',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      }],
    }));
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, { rateLimitDlPerMin: 1, rateLimitApiPerMin: 100 }),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const first = await fetch(`${base}/dl/${readyId}/movie.mp4`);
      assert.equal(first.status, 200);
      await first.arrayBuffer();
      const second = await fetch(`${base}/dl/${readyId}/movie.mp4`);
      assert.equal(second.status, 429);
      assert.ok(second.headers.get('retry-after'));
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('H3 cached used-bytes, cheap health, and shared SSE hub', () => {
  it('tracks used bytes incrementally without walking the cache on stats or enforcement', () => {
    const tmpDir = makeTempDir('fm-h3-cache-');
    const originalReaddir = fs.readdirSync;
    try {
      const cache = makeCache(tmpDir, { capBytes: 10_000 });
      const idA = `${'a'.repeat(40)}-0`;
      const idB = `${'b'.repeat(40)}-0`;
      writeSizedFile(path.join(tmpDir, idA, 'a.mkv'), 1200);
      writeSizedFile(path.join(tmpDir, idB, 'b.mkv'), 800);
      cache.upsertEntry({
        id: idA,
        infoHash: 'a'.repeat(40),
        fileIdx: 0,
        relativeFilePath: 'a.mkv',
        filename: 'a.mkv',
        status: 'ready',
        sizeBytes: 1200,
      });
      cache.upsertEntry({
        id: idB,
        infoHash: 'b'.repeat(40),
        fileIdx: 0,
        relativeFilePath: 'b.mkv',
        filename: 'b.mkv',
        status: 'ready',
        sizeBytes: 800,
      });
      assert.equal(cache.getUsedBytes(), 2000);

      // After init, stats/enforcement must not perform synchronous directory walks.
      fs.readdirSync = () => {
        throw new Error('unexpected synchronous cache walk');
      };
      const stats = cache.getStats({ includeEntries: true });
      assert.equal(stats.usedBytes, 2000);
      assert.equal(stats.entries.length, 2);
      assert.equal(stats.items, undefined);
      assert.equal(Object.hasOwn(stats, 'items'), false);
      assert.equal(cache.getUsedBytes(), 2000);
      const capRes = cache.enforceCap({ protectedIds: new Set(), incomingBytes: 0 });
      assert.deepEqual(capRes.evicted, []);
      assert.equal(capRes.usedBytes, 2000);
      fs.readdirSync = originalReaddir;

      // Eviction updates the cached total without a full walk afterwards.
      const evictRes = cache.enforceCap({ protectedIds: new Set(), incomingBytes: 9000 });
      assert.deepEqual(evictRes.evicted.map((e) => e.id), [idA]);
      assert.equal(cache.getUsedBytes(), 800);
      cache.stop();
    } finally {
      fs.readdirSync = originalReaddir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves a cheap public health response without touching cache stats', async () => {
    const tmpDir = makeTempDir('fm-h3-health-');
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    const originalGetStats = cache.getStats.bind(cache);
    try {
      cache.getStats = () => {
        throw new Error('health must not compute cache stats');
      };
      const res = await fetch(`${base}/api/health`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.authRequired, false);
      assert.equal(typeof body.uptimeSeconds, 'number');
      assert.equal(body.cache, undefined);
      assert.equal(body.cacheDir, undefined);
      assert.equal(body.nodeVersion, undefined);
    } finally {
      cache.getStats = originalGetStats;
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('shares one SSE snapshot timer across clients and dedupes cache entries/items', async () => {
    const tmpDir = makeTempDir('fm-h3-sse-');
    const engine = makeFakeEngine();
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir, { sseIntervalMs: 80, maxSseClients: 4, rateLimitSsePerMin: 100 }),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    let listJobsCalls = 0;
    let getStatsCalls = 0;
    const originalListJobs = leecher.listJobs.bind(leecher);
    const originalGetStats = cache.getStats.bind(cache);
    leecher.listJobs = (...args) => {
      listJobsCalls += 1;
      return originalListJobs(...args);
    };
    cache.getStats = (...args) => {
      getStatsCalls += 1;
      return originalGetStats(...args);
    };
    const controllers = [];
    try {
      const chunks = [];
      for (let i = 0; i < 2; i += 1) {
        const controller = new AbortController();
        controllers.push(controller);
        const res = await fetch(`${base}/api/events`, { signal: controller.signal });
        assert.equal(res.status, 200);
        const reader = res.body.getReader();
        const first = await reader.read();
        chunks.push(Buffer.from(first.value).toString('utf8'));
      }
      assert.ok(chunks[0].includes('event: state'));
      const initialJobs = listJobsCalls;
      const initialStats = getStatsCalls;
      assert.equal(initialJobs, 2);
      assert.equal(initialStats, 2);

      const payloadLine = chunks[0].split('\n').find((line) => line.startsWith('data: '));
      const payload = JSON.parse(payloadLine.slice('data: '.length));
      assert.ok(Array.isArray(payload.cache.entries));
      assert.equal(payload.cache.items, undefined);
      assert.equal(Object.hasOwn(payload.cache, 'items'), false);

      await sleep(230);
      const jobsDelta = listJobsCalls - initialJobs;
      const statsDelta = getStatsCalls - initialStats;
      assert.ok(jobsDelta >= 1, 'expected at least one shared snapshot tick');
      assert.ok(jobsDelta <= 4, `expected shared ticks, saw ${jobsDelta} listJobs calls for 2 clients`);
      assert.ok(statsDelta <= 4, `expected shared ticks, saw ${statsDelta} getStats calls for 2 clients`);
      assert.equal(jobsDelta, statsDelta);
    } finally {
      for (const controller of controllers) controller.abort();
      leecher.listJobs = originalListJobs;
      cache.getStats = originalGetStats;
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps concurrent SSE clients and frees slots after disconnect', async () => {
    const tmpDir = makeTempDir('fm-h3-sse-cap-');
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, { maxSseClients: 1, rateLimitSsePerMin: 100, sseIntervalMs: 100 }),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const controller = new AbortController();
      const first = await fetch(`${base}/api/events`, { signal: controller.signal });
      assert.equal(first.status, 200);
      const reader = first.body.getReader();
      await reader.read();

      const second = await fetch(`${base}/api/events`);
      assert.equal(second.status, 503);
      assert.ok(second.headers.get('retry-after'));
      const body = await second.json();
      assert.equal(body.code, 'SSE_LIMIT');

      controller.abort();
      await sleep(60);
      const controller2 = new AbortController();
      const third = await fetch(`${base}/api/events`, { signal: controller2.signal });
      assert.equal(third.status, 200);
      const reader3 = third.body.getReader();
      const chunk = Buffer.from((await reader3.read()).value).toString('utf8');
      assert.ok(chunk.includes('event: state'));
      controller2.abort();
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('drops slow SSE clients on backpressure and builds shared snapshots once per tick', async () => {
    function makeFakeRes({ writeResult = true, writableLength = 0, growOnWrite = 0 } = {}) {
      const res = new EventEmitter();
      res.writableEnded = false;
      res.destroyed = false;
      res.writableLength = writableLength;
      res.headers = {};
      res.setHeader = (name, value) => {
        res.headers[name] = value;
      };
      res.flushHeaders = () => {};
      res.write = () => {
        if (growOnWrite) res.writableLength = growOnWrite;
        return writeResult;
      };
      res.end = () => {
        res.writableEnded = true;
      };
      res.destroy = () => {
        res.destroyed = true;
      };
      return res;
    }

    // Backpressure: first write returns false, next tick drops the client.
    let builds = 0;
    const hub = new SseHub({
      buildSnapshot: () => {
        builds += 1;
        return '{"ok":true}';
      },
      intervalMs: 20,
      heartbeatMs: 5000,
      maxClients: 4,
      maxBufferBytes: 64,
      onError: () => {},
    });
    const slowReq = new EventEmitter();
    const slowRes = makeFakeRes({ writeResult: false });
    assert.equal(hub.addClient(slowReq, slowRes, ''), true);
    assert.equal(hub.clientCount, 1);
    await sleep(70);
    assert.equal(hub.clientCount, 0);
    assert.equal(slowRes.destroyed, true);

    // Oversized buffered response is dropped right after a write.
    const bufferedReq = new EventEmitter();
    const bufferedRes = makeFakeRes({ writeResult: true, writableLength: 0, growOnWrite: 100 });
    const hub2 = new SseHub({
      buildSnapshot: () => '{"ok":true}',
      intervalMs: 20,
      heartbeatMs: 5000,
      maxClients: 4,
      maxBufferBytes: 8,
      onError: () => {},
    });
    hub2.addClient(bufferedReq, bufferedRes, '');
    assert.equal(hub2.clientCount, 0);
    assert.equal(bufferedRes.destroyed, true);

    // Multiple clients sharing a baseUrl get one snapshot build per tick.
    let sharedBuilds = 0;
    const hub3 = new SseHub({
      buildSnapshot: () => {
        sharedBuilds += 1;
        return '{"ok":true}';
      },
      intervalMs: 25,
      heartbeatMs: 5000,
      maxClients: 4,
      maxBufferBytes: 1024,
      onError: () => {},
    });
    const fakeClients = [];
    for (let i = 0; i < 3; i += 1) {
      const req = new EventEmitter();
      const res = makeFakeRes();
      fakeClients.push({ req, res });
      hub3.addClient(req, res, 'https://magnets.example.com');
    }
    assert.equal(sharedBuilds, 3);
    await sleep(80);
    const tickBuilds = sharedBuilds - 3;
    assert.ok(tickBuilds >= 1);
    assert.ok(tickBuilds <= 4, `expected one build per tick, saw ${tickBuilds}`);
    assert.equal(hub3.clientCount, 3);
    hub3.closeAll();
    assert.equal(hub3.clientCount, 0);
    assert.equal(fakeClients[0].res.writableEnded, true);
    hub.closeAll();
    hub2.closeAll();
  });
});

describe('M14 stream concurrency limits, idle timeout, and server timeouts', () => {
  it('caps global concurrent streams with 503 and frees the slot when a stream ends', async () => {
    const tmpDir = makeTempDir('fm-m14-global-');
    const readyId = `${'a'.repeat(40)}-0`;
    writeSizedFile(path.join(tmpDir, readyId, 'movie.mp4'), 16);
    fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
      version: 1,
      entries: [{
        id: readyId,
        infoHash: 'a'.repeat(40),
        fileIdx: 0,
        relativeFilePath: 'movie.mp4',
        filename: 'movie.mp4',
        title: 'Movie',
        sizeBytes: 16,
        status: 'ready',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      }],
    }));
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, {
        maxConcurrentStreams: 1,
        maxStreamsPerIp: 10,
        rateLimitDlPerMin: 100,
      }),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      leecher._incrementStream(readyId);
      const limited = await fetch(`${base}/dl/${readyId}/movie.mp4`);
      assert.equal(limited.status, 503);
      assert.ok(limited.headers.get('retry-after'));
      assert.equal((await limited.json()).code, 'STREAM_LIMIT');

      leecher._decrementStream(readyId);
      const ok = await fetch(`${base}/dl/${readyId}/movie.mp4`);
      assert.equal(ok.status, 200);
      assert.equal((await ok.arrayBuffer()).byteLength, 16);
      await sleep(20);
      assert.equal(leecher._activeStreamTotal(), 0);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps per-IP concurrent streams and drops idle streams after STREAM_IDLE_TIMEOUT_MS', async () => {
    const tmpDir = makeTempDir('fm-m14-ip-');
    const engine = makeFakeEngine();
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, {
        maxConcurrentStreams: 10,
        maxStreamsPerIp: 1,
        streamIdleTimeoutMs: 120,
        rateLimitDlPerMin: 100,
        rateLimitApiPerMin: 1000,
      }),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    const controller1 = new AbortController();
    const controller3 = new AbortController();
    try {
      const hash = 'b'.repeat(40);
      const id = `${hash}-0`;
      const post = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: hash, fileIdx: 0 }),
      });
      assert.equal(post.status, 202);
      const job = leecher.jobs.get(id);
      const torrent = engine.state.torrents[0];
      const file = makeFakeFile({ name: 'movie.mkv', length: 1000, filePath: 'movie.mkv' });
      file.createReadStream = () => new PassThrough();
      readyTorrent(torrent, [file]);
      assert.equal(job.status, 'downloading');

      const first = await fetch(`${base}/dl/${id}/movie.mkv`, { signal: controller1.signal });
      assert.equal(first.status, 200);
      assert.equal(leecher._activeStreamTotal(), 1);

      const second = await fetch(`${base}/dl/${id}/movie.mkv`);
      assert.equal(second.status, 429);
      assert.ok(second.headers.get('retry-after'));
      const secondBody = await second.json();
      assert.equal(secondBody.code, 'STREAM_LIMIT_IP');

      // The idle response socket is destroyed by STREAM_IDLE_TIMEOUT_MS and releases the slot.
      await sleep(350);
      assert.equal(leecher._activeStreamTotal(), 0);

      const third = await fetch(`${base}/dl/${id}/movie.mkv`, { signal: controller3.signal });
      assert.equal(third.status, 200);
      assert.equal(leecher._activeStreamTotal(), 1);
    } finally {
      controller1.abort();
      controller3.abort();
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('applies HTTP server timeouts and parses resource-control env config', () => {
    const fakeServer = {};
    applyServerTimeouts(fakeServer, {
      requestTimeoutMs: 1234,
      headersTimeoutMs: 567,
      keepAliveTimeoutMs: 890,
    });
    assert.equal(fakeServer.requestTimeout, 1234);
    assert.equal(fakeServer.headersTimeout, 567);
    assert.equal(fakeServer.keepAliveTimeout, 890);

    const defaults = applyServerTimeouts({});
    assert.equal(defaults.requestTimeout, 60_000);
    assert.equal(defaults.headersTimeout, 30_000);
    assert.equal(defaults.keepAliveTimeout, 65_000);

    const tmpDir = makeTempDir('fm-m14-config-');
    try {
      const cfg = loadConfig({
        CACHE_DIR: tmpDir,
        MAX_CONCURRENT_JOBS: '0',
        MAX_JOB_BYTES: '1234',
        TRACKER_ALLOWLIST: 'udp://a.example:1/announce, udp://b.example:2/announce',
        MAX_SSE_CLIENTS: '999',
        SSE_INTERVAL_MS: '10',
        RATE_LIMIT_LEECH_PER_MIN: '7',
        MAX_CONCURRENT_STREAMS: '5',
        MAX_STREAMS_PER_IP: '2',
        STREAM_IDLE_TIMEOUT_MS: '0',
        REQUEST_TIMEOUT_MS: '500',
        HEADERS_TIMEOUT_MS: '600',
        KEEPALIVE_TIMEOUT_MS: '700',
      }, { skipDotEnv: true });
      assert.equal(cfg.maxConcurrentJobs, 1);
      assert.equal(cfg.maxJobBytes, 1234);
      assert.deepEqual(cfg.trackerAllowlist, [
        'udp://a.example:1/announce',
        'udp://b.example:2/announce',
      ]);
      assert.equal(cfg.maxSseClients, 200);
      assert.equal(cfg.sseIntervalMs, 200);
      assert.equal(cfg.rateLimitLeechPerMin, 7);
      assert.equal(cfg.maxConcurrentStreams, 5);
      assert.equal(cfg.maxStreamsPerIp, 2);
      assert.equal(cfg.streamIdleTimeoutMs, 0);
      assert.equal(cfg.requestTimeoutMs, 1000);
      assert.equal(cfg.headersTimeoutMs, 1000);
      assert.equal(cfg.keepAliveTimeoutMs, 1000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('H5 tracker validation and allowlist', () => {
  it('rejects private, loopback, link-local, and local-only tracker hosts', () => {
    const privateHosts = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '0.0.0.0',
      'localhost',
      'tracker.localhost',
      'tracker.local',
      'tracker.internal',
      'printer.home.arpa',
      '[::1]',
      '[::ffff:127.0.0.1]',
      '[fe80::1]',
      '[fd00::1]',
    ];
    for (const host of privateHosts) {
      assert.equal(isPrivateTrackerHost(host), true, `expected ${host} to be private`);
    }
    for (const host of ['tracker.example.com', 'custom.tracker', '8.8.8.8', '[2606:4700:4700::1111]']) {
      assert.equal(isPrivateTrackerHost(host), false, `expected ${host} to be public`);
    }

    const blockedUrls = [
      'http://127.0.0.1:8080/announce',
      'http://localhost:1234/announce',
      'http://[::1]:80/announce',
      'http://10.0.0.5/announce',
      'http://192.168.1.10/announce',
      'http://172.16.0.1/announce',
      'http://169.254.169.254/latest/meta-data',
      'http://2130706433/announce',
      'http://0x7f000001/announce',
      'http://[::ffff:127.0.0.1]/announce',
      'udp://127.0.0.1:6969/announce',
      'ws://localhost:8080',
      'http://tracker.local/announce',
      'http://user:pass@tracker.example.com/announce',
      'javascript:alert(1)',
      'ftp://tracker.example.com/announce',
    ];
    for (const url of blockedUrls) {
      assert.equal(isAllowedTrackerUrl(url), false, `expected ${url} to be blocked`);
    }
    for (const url of [
      'udp://custom.tracker:6969/announce',
      'http://tracker.example.com:80/announce',
      'https://tracker.example.com/announce',
      'wss://tracker.example.com',
    ]) {
      assert.equal(isAllowedTrackerUrl(url), true, `expected ${url} to be allowed`);
    }
  });

  it('filters trackers in parseMagnet/buildMagnet/parseStreamEntry and honors an allowlist', () => {
    const hash = 'a'.repeat(40);
    const magnet = [
      `magnet:?xt=urn:btih:${hash}`,
      'dn=Test',
      `tr=${encodeURIComponent('http://127.0.0.1:9000/announce')}`,
      `tr=${encodeURIComponent('http://169.254.169.254/latest/meta-data')}`,
      `tr=${encodeURIComponent('udp://public.tracker.example:6969/announce')}`,
    ].join('&');

    const parsed = parseMagnet(magnet);
    assert.equal(parsed.infoHash, hash);
    assert.equal(parsed.trackers.includes('http://127.0.0.1:9000/announce'), false);
    assert.equal(parsed.trackers.includes('http://169.254.169.254/latest/meta-data'), false);
    assert.equal(parsed.trackers.includes('udp://public.tracker.example:6969/announce'), true);
    assert.equal(parsed.magnet.includes('127.0.0.1'), false);
    assert.equal(parsed.magnet.includes('169.254.169.254'), false);

    const allowlisted = parseMagnet(magnet, {
      allowlist: ['udp://public.tracker.example:6969/announce'],
    });
    assert.deepEqual(allowlisted.trackers, ['udp://public.tracker.example:6969/announce']);
    assert.ok(allowlisted.magnet.includes('public.tracker.example'));
    assert.equal(allowlisted.magnet.includes('tracker.opentrackr.org'), false);

    const built = buildMagnet({
      infoHash: hash,
      trackers: ['http://localhost:1234/announce', 'udp://custom.tracker:6969/announce'],
    });
    assert.equal(built.includes('localhost'), false);
    assert.ok(built.includes('custom.tracker'));

    const stream = parseStreamEntry({
      name: 'Provider\n1080p',
      title: 'Movie 1080p',
      infoHash: hash,
      fileIdx: 0,
      sources: [
        'tracker:http://127.0.0.1:9999/announce',
        'tracker:udp://tracker.example.com:1337/announce',
      ],
    });
    assert.ok(stream.magnet.includes('tracker.example.com'));
    assert.equal(stream.magnet.includes('127.0.0.1'), false);
  });

  it('passes only validated/allowed trackers to client.add', async () => {
    const tmpDir = makeTempDir('fm-h5-http-');
    const engine = makeFakeEngine();
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const hash = 'b'.repeat(40);
      const magnet = [
        `magnet:?xt=urn:btih:${hash}`,
        `tr=${encodeURIComponent('http://127.0.0.1:12345/announce')}`,
        `tr=${encodeURIComponent('http://[::1]:12345/announce')}`,
        `tr=${encodeURIComponent('udp://public.tracker.example:6969/announce')}`,
      ].join('&');
      const res = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnet }),
      });
      assert.equal(res.status, 202);
      const addedMagnet = engine.state.addCalls[0].magnet;
      assert.equal(addedMagnet.includes('127.0.0.1'), false);
      assert.equal(addedMagnet.includes('%5B%3A%3A1%5D'), false);
      assert.ok(addedMagnet.includes(encodeURIComponent('udp://public.tracker.example:6969/announce')));
      assert.ok(addedMagnet.includes(encodeURIComponent('udp://tracker.opentrackr.org:1337/announce')));
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const tmpDir2 = makeTempDir('fm-h5-allow-');
    const engine2 = makeFakeEngine();
    const { app: app2, leecher: leecher2 } = createApp({
      config: makeAppConfig(tmpDir2, {
        trackerAllowlist: ['udp://allowed.tracker.example:1337/announce'],
      }),
      publicDir: path.join(tmpDir2, 'no-public'),
      webTorrentFactory: engine2.factory,
      maintenanceIntervalMs: 0,
    });
    const { server: server2, base: base2 } = await listen(app2);
    try {
      const hash = 'c'.repeat(40);
      const magnet = [
        `magnet:?xt=urn:btih:${hash}`,
        `tr=${encodeURIComponent('udp://allowed.tracker.example:1337/announce')}`,
        `tr=${encodeURIComponent('udp://public.tracker.example:6969/announce')}`,
      ].join('&');
      const res = await fetch(`${base2}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnet }),
      });
      assert.equal(res.status, 202);
      const addedMagnet = engine2.state.addCalls[0].magnet;
      assert.ok(addedMagnet.includes(encodeURIComponent('udp://allowed.tracker.example:1337/announce')));
      assert.equal(addedMagnet.includes('public.tracker.example'), false);
      assert.equal(addedMagnet.includes('tracker.opentrackr.org'), false);
    } finally {
      server2.close();
      await leecher2.shutdown();
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  });
});
