import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import {
  buildMagnet,
  safeEncodeURIComponent,
  safeFilename,
} from '../server/torrent-parser.js';
import { DiskCacheManager } from '../server/cache.js';
import { UpstreamClient } from '../server/upstream.js';
import { LeecherManager } from '../server/leecher.js';
import { createApp } from '../server/index.js';

function makeTempDir(prefix = 'fm-hardening-') {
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

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('H1 surrogate-safe filenames and SSE guards', () => {
  it('safeFilename truncates on code points without splitting surrogate pairs', () => {
    const crafted = `${'a'.repeat(175)}\u{1F600}${'b'.repeat(20)}.mkv`;
    const safe = safeFilename(crafted);
    assert.equal(safe, `${'a'.repeat(175)}.mkv`);
    assert.ok(safe.length <= 180);
    assert.equal(LONE_SURROGATE_RE.test(safe), false);
    assert.doesNotThrow(() => encodeURIComponent(safe));

    const lone = safeFilename('bad\uD800name\uDFFF.mkv');
    assert.equal(lone, 'bad\uFFFDname\uFFFD.mkv');
    assert.equal(LONE_SURROGATE_RE.test(lone), false);
    assert.doesNotThrow(() => encodeURIComponent(lone));

    assert.equal(safeEncodeURIComponent('x\uD800y'), 'x%EF%BF%BDy');
    assert.doesNotThrow(() => buildMagnet({
      infoHash: 'a'.repeat(40),
      name: 'poisoned\uD800name',
    }));
  });

  it('_serializeJob, Content-Disposition, and SSE survive poisoned filenames', async () => {
    const tmpDir = makeTempDir('fm-h1-app-');
    const hash = 'c'.repeat(40);
    const id = `${hash}-0`;
    const crafted = `${'a'.repeat(175)}\u{1F600}${'b'.repeat(20)}.mkv`;
    const entryDir = path.join(tmpDir, id);
    writeSizedFile(path.join(entryDir, 'video.mp4'), 16);
    fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
      version: 1,
      entries: [{
        id,
        infoHash: hash,
        fileIdx: 0,
        dirName: id,
        relativeFilePath: 'video.mp4',
        filename: crafted,
        title: 'Crafted',
        sizeBytes: 16,
        status: 'ready',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      }],
    }));

    const fakeFactory = async () => {
      const client = new EventEmitter();
      client.get = async () => null;
      client.add = () => {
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

    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: fakeFactory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const jobs = leecher.listJobs('https://magnets.example.com');
      assert.equal(jobs.length, 1);
      assert.equal(LONE_SURROGATE_RE.test(jobs[0].filename), false);
      assert.ok(jobs[0].filename.length <= 180);
      assert.doesNotThrow(() => decodeURIComponent(jobs[0].directUrl.split('/').pop()));
      assert.equal(jobs[0].directUrl.includes('directUrl'), false);

      const leechRes = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: 'f'.repeat(40), filename: crafted }),
      });
      assert.equal(leechRes.status, 202);
      const leechBody = await leechRes.json();
      assert.equal(LONE_SURROGATE_RE.test(leechBody.job.filename), false);
      assert.ok(leechBody.job.filename.endsWith('.mkv'));
      const jobsRes = await fetch(`${base}/api/jobs`);
      assert.equal(jobsRes.status, 200);

      const headRes = await fetch(`${base}/dl/${id}/anything`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      const disposition = headRes.headers.get('content-disposition');
      assert.ok(disposition.startsWith('inline;'));
      assert.ok(disposition.includes("filename*=UTF-8''"));
      assert.equal(LONE_SURROGATE_RE.test(disposition), false);

      const poisonedJobId = `${'d'.repeat(40)}-0`;
      leecher.jobs.set(poisonedJobId, {
        id: poisonedJobId,
        infoHash: 'd'.repeat(40),
        fileIdx: 0,
        title: 'Poisoned\uD800title',
        filename: 'poisoned\uD800name.mkv',
        type: '',
        imdbId: '',
        season: null,
        episode: null,
        poster: '',
        status: 'ready',
        progress: 1,
        downloadedBytes: 1,
        totalBytes: 1,
        downloadSpeed: 0,
        uploadSpeed: 0,
        peers: 0,
        etaSeconds: 0,
        error: null,
        createdAt: 1,
        lastAccessedAt: 1,
      });

      const controller = new AbortController();
      const sseRes = await fetch(`${base}/api/events`, { signal: controller.signal });
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      const { value } = await reader.read();
      const chunk = Buffer.from(value).toString('utf8');
      assert.ok(chunk.includes('event: state'));
      assert.ok(chunk.includes(poisonedJobId));
      assert.equal(LONE_SURROGATE_RE.test(chunk), false);
      controller.abort();
      assert.equal(cache.getEntry(id).status, 'ready');
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('SSE sendSnapshot errors are caught and the error handler guards headersSent', async () => {
    const tmpDir = makeTempDir('fm-h1-sse-');
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    const originalError = console.error;
    console.error = () => {};
    try {
      // Initial snapshot failure must not throw out of the route or crash the process.
      const originalListJobs = leecher.listJobs.bind(leecher);
      leecher.listJobs = () => { throw new URIError('URI malformed'); };
      const res1 = await fetch(`${base}/api/events`);
      assert.equal(res1.status, 200);
      await res1.text();

      // Interval failure must be caught by the timer guard as well.
      let calls = 0;
      leecher.listJobs = () => {
        calls += 1;
        if (calls === 1) return originalListJobs();
        throw new URIError('interval URI malformed');
      };
      const controller = new AbortController();
      const res2 = await fetch(`${base}/api/events`, { signal: controller.signal });
      const reader = res2.body.getReader();
      const first = await reader.read();
      assert.ok(Buffer.from(first.value).toString('utf8').includes('event: state'));
      await sleep(1700);
      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200);
      controller.abort();
      leecher.listJobs = originalListJobs;

      // Global error middleware with headers already sent ends the response instead of throwing.
      const stack = app.router?.stack || app._router?.stack || [];
      const errorLayer = stack.find((layer) => layer.handle && layer.handle.length === 4);
      assert.ok(errorLayer, 'expected express error middleware');
      let statusCalled = false;
      let ended = false;
      const fakeRes = {
        headersSent: true,
        writableEnded: false,
        status() { statusCalled = true; return this; },
        json() { statusCalled = true; return this; },
        end() { ended = true; },
      };
      errorLayer.handle(new Error('late failure'), {}, fakeRes, () => {});
      assert.equal(statusCalled, false);
      assert.equal(ended, true);
    } finally {
      console.error = originalError;
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M2 corrupt cache-meta.json quarantine', () => {
  it('quarantines the corrupt index and preserves cache directories across restarts', () => {
    const tmpDir = makeTempDir('fm-m2-');
    try {
      const id = `${'a'.repeat(40)}-0`;
      const entryDir = path.join(tmpDir, id);
      writeSizedFile(path.join(entryDir, 'movie.mkv'), 2048);
      writeSizedFile(path.join(tmpDir, 'untracked-dir', 'keep.bin'), 64);
      fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), '{"version":1,"entries":[{"id":');

      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();

      const files = fs.readdirSync(tmpDir);
      assert.ok(files.some((name) => /^cache-meta\.json\.corrupt-\d+/.test(name)));
      assert.equal(fs.existsSync(entryDir), true);
      assert.equal(fs.existsSync(path.join(entryDir, 'movie.mkv')), true);
      assert.equal(fs.existsSync(path.join(tmpDir, 'untracked-dir', 'keep.bin')), true);
      const recovered = cache.getEntry(id);
      assert.ok(recovered);
      assert.equal(recovered.status, 'partial');
      assert.equal(recovered.infoHash, 'a'.repeat(40));
      assert.equal(recovered.sizeBytes, 2048);
      assert.ok(cache.getUsedBytes() >= 2048);
      cache.stop();

      // A subsequent restart with the rewritten index must keep the directory too.
      const cache2 = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      assert.ok(cache2.getEntry(id));
      assert.equal(fs.existsSync(path.join(entryDir, 'movie.mkv')), true);
      cache2.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('treats valid JSON with an invalid index shape as corrupt', () => {
    const tmpDir = makeTempDir('fm-m2-shape-');
    try {
      const id = `${'b'.repeat(40)}-0`;
      writeSizedFile(path.join(tmpDir, id, 'movie.mkv'), 512);
      fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), '{}');

      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();

      assert.ok(fs.readdirSync(tmpDir).some((name) => /^cache-meta\.json\.corrupt-\d+/.test(name)));
      assert.equal(fs.existsSync(path.join(tmpDir, id, 'movie.mkv')), true);
      assert.ok(cache.getEntry(id));
      cache.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M3 saveSync never throws from timers or direct calls', () => {
  it('returns false on write failure, cleans tmp files, and retries after recovery', async () => {
    const tmpDir = makeTempDir('fm-m3-');
    const originalWrite = fs.writeFileSync;
    try {
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const id = `${'e'.repeat(40)}-0`;
      cache.upsertEntry({ id, infoHash: 'e'.repeat(40), status: 'ready', sizeBytes: 5 });
      if (cache.saveTimer) {
        clearTimeout(cache.saveTimer);
        cache.saveTimer = null;
      }

      fs.writeFileSync = () => {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      };
      let result;
      assert.doesNotThrow(() => {
        result = cache.saveSync();
      });
      assert.equal(result, false);
      fs.writeFileSync = originalWrite;

      assert.equal(fs.readdirSync(tmpDir).some((name) => name.endsWith('.tmp')), false);

      await sleep(1150);
      const metaPath = path.join(tmpDir, 'cache-meta.json');
      assert.equal(fs.existsSync(metaPath), true);
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      assert.ok(parsed.entries.some((entry) => entry.id === id));
      cache.stop();
    } finally {
      fs.writeFileSync = originalWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not crash from the debounce timer when persistence fails', async () => {
    const tmpDir = makeTempDir('fm-m3-timer-');
    const originalWrite = fs.writeFileSync;
    try {
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const id = `${'f'.repeat(40)}-0`;
      cache.upsertEntry({ id, infoHash: 'f'.repeat(40), status: 'ready', sizeBytes: 5 });

      fs.writeFileSync = () => {
        const err = new Error('EROFS: read-only file system');
        err.code = 'EROFS';
        throw err;
      };
      cache.touch(id);
      await sleep(350);
      fs.writeFileSync = originalWrite;

      assert.equal(cache.saveSync(), true);
      const parsed = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cache-meta.json'), 'utf8'));
      assert.ok(parsed.entries.some((entry) => entry.id === id));
      cache.stop();
    } finally {
      fs.writeFileSync = originalWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M5/M6 byte accounting and failed removals', () => {
  it('keeps the index entry when rmSync fails and re-measures usage during eviction', () => {
    const tmpDir = makeTempDir('fm-m5-');
    const originalRm = fs.rmSync;
    try {
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 1500,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const idA = `${'1'.repeat(40)}-0`;
      const idB = `${'2'.repeat(40)}-0`;
      for (const [id, ts] of [[idA, 1000], [idB, 2000]]) {
        const dir = cache.ensureEntryDir(id);
        writeSizedFile(path.join(dir, 'video.mkv'), 1000);
        cache.upsertEntry({
          id,
          infoHash: id.slice(0, 40),
          fileIdx: 0,
          relativeFilePath: 'video.mkv',
          filename: 'video.mkv',
          status: 'ready',
          sizeBytes: 1000,
          lastAccessedAt: ts,
        });
      }
      cache.saveSync();

      fs.rmSync = (target, options) => {
        if (String(target).includes(idA)) {
          const err = new Error('EACCES: injected rm failure');
          err.code = 'EACCES';
          throw err;
        }
        return originalRm(target, options);
      };

      const freed = cache.removeEntry(idA);
      assert.equal(freed, 0);
      assert.ok(cache.getEntry(idA));
      assert.equal(fs.existsSync(path.join(tmpDir, idA, 'video.mkv')), true);
      assert.equal(cache.getEntry(idA).sizeBytes, 1000);

      const res = cache.enforceCap({ protectedIds: new Set(), incomingBytes: 0 });
      assert.deepEqual(res.evicted.map((item) => item.id), [idB]);
      assert.ok(cache.getEntry(idA));
      assert.equal(cache.getEntry(idB), null);
      assert.equal(cache.entries.size, 1);
      assert.equal(cache.getUsedBytes(), 1000);
      assert.equal(res.usedBytes, 1000);

      const purgeRes = cache.purge({ protectedIds: new Set() });
      assert.deepEqual(purgeRes.removed, []);
      assert.equal(purgeRes.freedBytes, 0);
      assert.ok(cache.getEntry(idA));
      assert.equal(fs.existsSync(path.join(tmpDir, idA, 'video.mkv')), true);
      cache.stop();
    } finally {
      fs.rmSync = originalRm;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses allocated bytes consistently for sparse files, usage, reconciliation, and freed reporting', () => {
    const tmpDir = makeTempDir('fm-m6-');
    try {
      const sparseSize = 50 * 1024 * 1024;
      const idSparse = `${'3'.repeat(40)}-0`;
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 100 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const sparseDir = cache.ensureEntryDir(idSparse);
      const fd = fs.openSync(path.join(sparseDir, 'sparse.mkv'), 'w');
      fs.ftruncateSync(fd, sparseSize);
      fs.closeSync(fd);
      cache.upsertEntry({
        id: idSparse,
        infoHash: idSparse.slice(0, 40),
        fileIdx: 0,
        relativeFilePath: 'sparse.mkv',
        status: 'ready',
        sizeBytes: sparseSize,
      });
      cache.saveSync();
      const allocatedBefore = cache.getUsedBytes();
      assert.ok(allocatedBefore <= sparseSize);
      cache.stop();

      const cache2 = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 100 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      assert.equal(cache2.getEntry(idSparse).sizeBytes, allocatedBefore);
      const freedSparse = cache2.removeEntry(idSparse);
      assert.equal(freedSparse, allocatedBefore);
      assert.equal(fs.existsSync(sparseDir), false);

      const idNormal = `${'4'.repeat(40)}-0`;
      writeSizedFile(path.join(tmpDir, idNormal, 'video.mkv'), 1000);
      cache2.upsertEntry({
        id: idNormal,
        infoHash: idNormal.slice(0, 40),
        fileIdx: 0,
        relativeFilePath: 'video.mkv',
        status: 'ready',
        sizeBytes: 1000,
      });
      assert.equal(cache2.getUsedBytes(), 1000);
      assert.equal(cache2.removeEntry(idNormal), 1000);
      cache2.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M8 startup tolerance for invalid infoHash', () => {
  it('derives missing/invalid infoHash from the entry id instead of throwing in createApp', async () => {
    const tmpDir = makeTempDir('fm-m8-');
    const idMissing = `${'b'.repeat(40)}-0`;
    const idInvalid = `${'c'.repeat(40)}-1`;
    try {
      for (const id of [idMissing, idInvalid]) {
        writeSizedFile(path.join(tmpDir, id, 'v.mp4'), 5);
      }
      fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
        version: 1,
        entries: [
          {
            id: idMissing,
            fileIdx: 0,
            dirName: idMissing,
            relativeFilePath: 'v.mp4',
            filename: 'v.mp4',
            status: 'ready',
            sizeBytes: 5,
          },
          {
            id: idInvalid,
            infoHash: 'not-a-valid-hash',
            fileIdx: 1,
            dirName: idInvalid,
            relativeFilePath: 'v.mp4',
            filename: 'v.mp4',
            status: 'ready',
            sizeBytes: 5,
          },
        ],
      }));

      let appResult;
      assert.doesNotThrow(() => {
        appResult = createApp({
          config: makeAppConfig(tmpDir),
          publicDir: path.join(tmpDir, 'no-public'),
          maintenanceIntervalMs: 0,
        });
      });
      const { cache, leecher } = appResult;
      assert.equal(cache.getEntry(idMissing).infoHash, 'b'.repeat(40));
      assert.equal(cache.getEntry(idInvalid).infoHash, 'c'.repeat(40));
      assert.equal(leecher.jobs.size, 2);
      assert.equal(leecher.getJob(idMissing).status, 'ready');
      await leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('leecher.init skips a ready entry with an invalid infoHash without throwing', () => {
    const tmpDir = makeTempDir('fm-m8-skip-');
    try {
      const id = `${'d'.repeat(40)}-0`;
      writeSizedFile(path.join(tmpDir, id, 'v.mp4'), 5);
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      cache.entries.set(id, {
        id,
        infoHash: 'bogus',
        fileIdx: 0,
        dirName: id,
        relativeFilePath: 'v.mp4',
        filename: 'v.mp4',
        title: '',
        poster: '',
        type: '',
        imdbId: '',
        season: null,
        episode: null,
        sizeBytes: 5,
        status: 'ready',
        createdAt: 1,
        lastAccessedAt: 1,
      });
      const leecher = new LeecherManager({ cache });
      assert.doesNotThrow(() => leecher.init());
      assert.equal(leecher.jobs.size, 0);
      leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M1 upstream error mapping and provider detail', () => {
  function makeClient(fetchImpl, overrides = {}) {
    return new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      torrentioConfig: '',
      cometBaseUrl: 'https://comet.test',
      fetchImpl,
      ...overrides,
    });
  }

  function httpFailure(status) {
    return async () => ({ ok: false, status, json: async () => ({}) });
  }

  it('maps upstream HTTP statuses and timeouts onto err.statusCode', async () => {
    await assert.rejects(
      makeClient(httpFailure(404)).fetchMeta({ type: 'movie', id: 'tt0000000' }),
      (err) => {
        assert.equal(err.statusCode, 404);
        assert.equal(err.status, 404);
        assert.equal(err.publicMessage, 'Upstream returned HTTP 404');
        return true;
      },
    );

    await assert.rejects(
      makeClient(httpFailure(429)).fetchCatalog({ type: 'movie', catalogId: 'top' }),
      (err) => {
        assert.equal(err.statusCode, 503);
        assert.equal(err.publicMessage, 'Upstream returned HTTP 429');
        return true;
      },
    );

    for (const status of [500, 503]) {
      await assert.rejects(
        makeClient(httpFailure(status)).fetchCatalog({ type: 'movie', catalogId: 'top' }),
        (err) => {
          assert.equal(err.statusCode, 502);
          assert.equal(err.publicMessage, `Upstream returned HTTP ${status}`);
          return true;
        },
      );
    }

    await assert.rejects(
      makeClient(httpFailure(400)).fetchCatalog({ type: 'movie', catalogId: 'top' }),
      (err) => {
        assert.equal(err.statusCode, 502);
        return true;
      },
    );

    await assert.rejects(
      makeClient(async () => { throw new TypeError('fetch failed'); }).fetchCatalog({ type: 'movie', catalogId: 'top' }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.equal(err.publicMessage, 'Upstream request failed');
        return true;
      },
    );

    const hangingFetch = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    await assert.rejects(
      makeClient(hangingFetch, { timeoutMs: 15 }).fetchCatalog({ type: 'movie', catalogId: 'top' }),
      (err) => {
        assert.equal(err.statusCode, 504);
        assert.equal(err.publicMessage, 'Upstream request timed out');
        return true;
      },
    );
  });

  it('keeps structured provider detail when Torrentio and Comet both fail', async () => {
    const client = makeClient(async (url) => {
      if (url.startsWith('https://torrentio.test/')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      if (url.startsWith('https://comet.test/')) {
        return { ok: false, status: 503, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    await assert.rejects(
      client.fetchStreams({ type: 'movie', id: 'tt0133093' }),
      (err) => {
        assert.equal(err.statusCode, 502);
        assert.equal(err.publicMessage, 'Both Torrentio and Comet failed');
        assert.equal(err.detail.providers.length, 2);
        assert.deepEqual(err.detail.providers[0], {
          provider: 'torrentio',
          status: 429,
          statusCode: 503,
          message: 'Upstream returned HTTP 429',
        });
        assert.deepEqual(err.detail.providers[1], {
          provider: 'comet',
          status: 503,
          statusCode: 502,
          message: 'Upstream returned HTTP 503',
        });
        return true;
      },
    );
  });

  it('serves mapped status codes and structured 502 detail over HTTP', async () => {
    const tmpDir = makeTempDir('fm-m1-http-');
    const fakeFetch = async (url) => {
      if (url.includes('/meta/movie/tt404.json')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url.includes('/catalog/movie/top.json')) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      if (url.includes('/stream/movie/ttfail.json')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      fetchImpl: fakeFetch,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const metaRes = await fetch(`${base}/api/meta/movie/tt404`);
      assert.equal(metaRes.status, 404);
      assert.deepEqual(await metaRes.json(), { error: 'Upstream returned HTTP 404' });

      const catalogRes = await fetch(`${base}/api/catalog/movie/top`);
      assert.equal(catalogRes.status, 502);
      assert.deepEqual(await catalogRes.json(), { error: 'Upstream returned HTTP 500' });

      const streamsRes = await fetch(`${base}/api/streams/movie/ttfail`);
      assert.equal(streamsRes.status, 502);
      const streamsBody = await streamsRes.json();
      assert.equal(streamsBody.error, 'Both Torrentio and Comet failed');
      assert.equal(streamsBody.detail.providers.length, 2);
      assert.equal(streamsBody.detail.providers[0].provider, 'torrentio');
      assert.equal(streamsBody.detail.providers[0].status, 429);
      assert.equal(streamsBody.detail.providers[0].statusCode, 503);
      assert.equal(streamsBody.detail.providers[1].provider, 'comet');
      assert.equal(streamsBody.detail.providers[1].status, 429);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
