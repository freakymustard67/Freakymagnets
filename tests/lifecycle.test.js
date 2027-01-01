import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { isValidJobId, jobIdFor, parseFileIdx } from '../server/torrent-parser.js';
import { DiskCacheManager } from '../server/cache.js';
import { LeecherManager } from '../server/leecher.js';
import { createApp } from '../server/index.js';

function makeTempDir(prefix = 'fm-lifecycle-') {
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
  torrent.destroyCalls = [];
  torrent.deselectCalls = [];
  torrent.deselect = (from, to, ...rest) => {
    torrent.deselectCalls.push([from, to, ...rest]);
  };
  torrent.destroy = (opts, cb) => {
    torrent.destroyed = true;
    torrent.destroyCalls.push(opts);
    if (typeof cb === 'function') cb();
  };
  return torrent;
}

function makeFakeEngine({ addError = null } = {}) {
  const state = {
    clients: [],
    torrents: [],
    addCalls: [],
    getCalls: [],
  };
  const factory = async () => {
    const client = new EventEmitter();
    client.added = [];
    client.destroyed = false;
    client.destroyCalls = 0;
    client.get = async (infoHash) => {
      state.getCalls.push(infoHash);
      return null;
    };
    client.add = (magnet, opts) => {
      if (addError) throw addError;
      const torrent = makeFakeTorrent();
      client.added.push({ magnet, opts, torrent });
      state.addCalls.push({ magnet, opts, client, torrent });
      state.torrents.push(torrent);
      return torrent;
    };
    client.destroy = (cb) => {
      client.destroyed = true;
      client.destroyCalls += 1;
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

function completeFile(torrent, file, entryDir, { emitDone = true } = {}) {
  writeSizedFile(path.join(entryDir, file.path), file.length);
  file.downloaded = file.length;
  file.progress = 1;
  if (emitDone) {
    torrent.done = true;
    torrent.emit('done');
  }
}

describe('H2 isolated per-job torrent lifecycle', () => {
  it('isolates same-infoHash jobs, only finalizes the completed job, and returns 202/reused:false for new jobs', async () => {
    const tmpDir = makeTempDir('fm-h2-');
    const hash = 'a'.repeat(40);
    const idA = `${hash}-0`;
    const idB = `${hash}-1`;
    const engine = makeFakeEngine();
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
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

      const resA = await post({ infoHash: hash, fileIdx: 0, title: 'Season Pack' });
      assert.equal(resA.status, 202);
      const bodyA = await resA.json();
      assert.equal(bodyA.reused, false);
      assert.equal(bodyA.job.id, idA);
      assert.equal(bodyA.job.status, 'resolving');

      const resB = await post({ infoHash: hash, fileIdx: 1, title: 'Season Pack' });
      assert.equal(resB.status, 202);
      const bodyB = await resB.json();
      assert.equal(bodyB.reused, false);
      assert.equal(bodyB.job.id, idB);
      assert.equal(bodyB.job.status, 'resolving');

      // Each job owns its own WebTorrent client, torrent, and store path.
      assert.equal(engine.state.clients.length, 2);
      assert.equal(engine.state.addCalls.length, 2);
      assert.equal(engine.state.addCalls[0].opts.path, path.join(tmpDir, idA));
      assert.equal(engine.state.addCalls[1].opts.path, path.join(tmpDir, idB));
      assert.notEqual(engine.state.torrents[0], engine.state.torrents[1]);
      assert.equal(engine.state.clients[0].added.length, 1);
      assert.equal(engine.state.clients[1].added.length, 1);

      const jobA = leecher.jobs.get(idA);
      const jobB = leecher.jobs.get(idB);
      assert.ok(jobA.metadataTimer, 'new job must arm a metadata timer immediately');
      assert.ok(jobB.metadataTimer, 'second same-hash job must arm its own metadata timer');

      // Deduplicating an in-flight job returns 200/reused:true and creates nothing.
      const dedupeRes = await post({ infoHash: hash, fileIdx: 0 });
      assert.equal(dedupeRes.status, 200);
      assert.equal((await dedupeRes.json()).reused, true);
      assert.equal(engine.state.clients.length, 2);
      assert.equal(engine.state.addCalls.length, 2);

      const torrentA = engine.state.torrents[0];
      const torrentB = engine.state.torrents[1];
      const filesA = [
        makeFakeFile({ name: 'ep1.mkv', length: 100, filePath: 'ep1.mkv' }),
        makeFakeFile({ name: 'ep2.mkv', length: 200, filePath: 'ep2.mkv' }),
      ];
      const filesB = [
        makeFakeFile({ name: 'ep1.mkv', length: 100, filePath: 'ep1.mkv' }),
        makeFakeFile({ name: 'ep2.mkv', length: 200, filePath: 'ep2.mkv' }),
      ];
      readyTorrent(torrentA, filesA);
      readyTorrent(torrentB, filesB);

      assert.equal(jobA.metadataTimer, null);
      assert.equal(jobB.metadataTimer, null);
      assert.equal(jobA.targetFile, filesA[0]);
      assert.equal(jobB.targetFile, filesB[1]);
      assert.equal(filesA[0].selected, true);
      assert.equal(filesA[1].selected, false);
      assert.equal(filesB[0].selected, false);
      assert.equal(filesB[1].selected, true);
      assert.equal(jobA.relativeFilePath, 'ep1.mkv');
      assert.equal(jobB.relativeFilePath, 'ep2.mkv');

      // Complete only job B's own file. Job A must remain downloading.
      completeFile(torrentB, filesB[1], path.join(tmpDir, idB));
      assert.equal(jobB.status, 'ready');
      assert.equal(jobA.status, 'downloading');
      assert.equal(cache.getEntry(idB).status, 'ready');
      assert.equal(cache.getEntry(idA).status, 'downloading');
      assert.equal(torrentB.destroyed, true);
      assert.equal(engine.state.clients[1].destroyed, true);
      assert.equal(torrentA.destroyed, false);
      assert.equal(engine.state.clients[0].destroyed, false);
      assert.equal(fs.existsSync(path.join(tmpDir, idB, 'ep2.mkv')), true);
      assert.equal(fs.existsSync(path.join(tmpDir, idA, 'ep2.mkv')), false);

      // Complete job A's own file; its torrent and client are released.
      completeFile(torrentA, filesA[0], path.join(tmpDir, idA));
      assert.equal(jobA.status, 'ready');
      assert.equal(torrentA.destroyed, true);
      assert.equal(engine.state.clients[0].destroyed, true);
      assert.equal(cache.getEntry(idA).status, 'ready');

      // Both files are served from each job's own cache directory.
      const dlA = await fetch(`${base}/dl/${idA}/ep1.mkv`);
      assert.equal(dlA.status, 200);
      assert.equal((await dlA.arrayBuffer()).byteLength, 100);
      const dlB = await fetch(`${base}/dl/${idB}/ep2.mkv`);
      assert.equal(dlB.status, 200);
      assert.equal((await dlB.arrayBuffer()).byteLength, 200);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defers torrent/client destruction while a torrent stream is active and destroys on last release', async () => {
    const tmpDir = makeTempDir('fm-h2-release-');
    try {
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const engine = makeFakeEngine();
      const leecher = new LeecherManager({
        cache,
        metadataTimeoutMs: 5000,
        stallTimeoutMs: 60_000,
        webTorrentFactory: engine.factory,
      }).init();

      const hash = 'b'.repeat(40);
      const id = `${hash}-0`;
      await leecher.startJob({ infoHash: hash, fileIdx: 0 });
      const job = leecher.jobs.get(id);
      const torrent = engine.state.torrents[0];
      const file = makeFakeFile({ name: 'movie.mkv', length: 64, filePath: 'movie.mkv' });
      readyTorrent(torrent, [file]);
      assert.equal(job.status, 'downloading');

      leecher._incrementTorrentStream(id);
      completeFile(torrent, file, path.join(tmpDir, id));

      assert.equal(job.status, 'ready');
      assert.equal(job.pendingDestroy, true);
      assert.equal(torrent.destroyed, false);
      assert.equal(engine.state.clients[0].destroyed, false);

      leecher._decrementTorrentStream(id);
      assert.equal(torrent.destroyed, true);
      assert.equal(engine.state.clients[0].destroyed, true);
      assert.equal(job.pendingDestroy, false);

      await leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('H7 unconditional metadata timeout and stall timeout', () => {
  it('fails resolving jobs on wall-clock metadata timeout even with connected peers', async () => {
    const tmpDir = makeTempDir('fm-h7-meta-');
    const hash = 'c'.repeat(40);
    const engine = makeFakeEngine();
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir, { metadataTimeoutMs: 60 }),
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
      assert.equal((await post({ infoHash: hash, fileIdx: 0 })).status, 202);
      assert.equal((await post({ infoHash: hash, fileIdx: 1 })).status, 202);

      // Peers are connected but never deliver metadata.
      for (const torrent of engine.state.torrents) torrent.numPeers = 5;

      await sleep(160);

      for (const idx of [0, 1]) {
        const id = `${hash}-${idx}`;
        const job = leecher.jobs.get(id);
        assert.equal(job.status, 'error');
        assert.match(job.error, /Timed out waiting for torrent metadata/);
        assert.equal(job.metadataTimer, null);
        const entry = cache.getEntry(id);
        assert.equal(entry.status, 'error');
        assert.match(entry.error, /Timed out waiting for torrent metadata/);
        assert.equal(engine.state.torrents[idx].destroyed, true);
        assert.equal(engine.state.clients[idx].destroyed, true);
      }
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('clears the metadata timer once metadata arrives', async () => {
    const tmpDir = makeTempDir('fm-h7-ready-');
    const hash = 'd'.repeat(40);
    const id = `${hash}-0`;
    const engine = makeFakeEngine();
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, { metadataTimeoutMs: 70, stallTimeoutMs: 60_000 }),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const res = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: hash, fileIdx: 0 }),
      });
      assert.equal(res.status, 202);
      const torrent = engine.state.torrents[0];
      readyTorrent(torrent, [makeFakeFile({ name: 'movie.mkv', length: 100, filePath: 'movie.mkv' })]);

      await sleep(140);
      const job = leecher.jobs.get(id);
      assert.equal(job.status, 'downloading');
      assert.equal(job.error, null);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails downloading jobs that stop making progress after the stall timeout', async () => {
    const tmpDir = makeTempDir('fm-h7-stall-');
    try {
      const cache = new DiskCacheManager({
        cacheDir: tmpDir,
        capBytes: 10 * 1024 * 1024,
        minFreeDiskBytes: 0,
        maintenanceIntervalMs: 0,
      }).init();
      const engine = makeFakeEngine();
      const leecher = new LeecherManager({
        cache,
        metadataTimeoutMs: 5000,
        stallTimeoutMs: 120,
        progressIntervalMs: 20,
        webTorrentFactory: engine.factory,
      }).init();

      const hash = 'e'.repeat(40);
      const id = `${hash}-0`;
      await leecher.startJob({ infoHash: hash, fileIdx: 0 });
      const job = leecher.jobs.get(id);
      const torrent = engine.state.torrents[0];
      const file = makeFakeFile({ name: 'movie.mkv', length: 1000, filePath: 'movie.mkv' });
      readyTorrent(torrent, [file]);
      assert.equal(job.status, 'downloading');

      // Progress at intervals shorter than the stall timeout keeps the job alive.
      await sleep(60);
      file.downloaded = 10;
      await sleep(60);
      file.downloaded = 20;
      await sleep(60);
      assert.equal(job.status, 'downloading');

      // No further progress: the next ticks trip the stall timeout.
      await sleep(260);
      assert.equal(job.status, 'error');
      assert.match(job.error, /Download stalled/);
      assert.equal(cache.getEntry(id).status, 'error');
      assert.match(cache.getEntry(id).error, /Download stalled/);
      assert.equal(torrent.destroyed, true);
      assert.equal(engine.state.clients[0].destroyed, true);

      await leecher.shutdown();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M4 torrent engine failure handling', () => {
  it('returns 503 and leaves no zombie job when client creation fails', async () => {
    const tmpDir = makeTempDir('fm-m4-engine-');
    const hash = 'f'.repeat(40);
    const engine = makeFakeEngine();
    let failEngine = true;
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: async () => {
        if (failEngine) throw new Error('engine boom');
        return engine.factory();
      },
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const post = () => fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: hash }),
      });

      const failed = await post();
      assert.equal(failed.status, 503);
      assert.deepEqual(await failed.json(), { error: 'Torrent engine unavailable' });
      assert.equal(leecher.jobs.size, 0);
      assert.equal(cache.entries.size, 0);
      assert.equal(fs.existsSync(path.join(tmpDir, `${hash}-auto`)), false);

      failEngine = false;
      const retried = await post();
      assert.equal(retried.status, 202);
      const body = await retried.json();
      assert.equal(body.reused, false);
      assert.equal(body.job.id, `${hash}-auto`);
      assert.equal(body.job.status, 'resolving');
      assert.equal(leecher.jobs.size, 1);
      assert.equal(cache.getEntry(`${hash}-auto`).status, 'resolving');
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('marks a job as error (not resolving) when client.add throws', async () => {
    const tmpDir = makeTempDir('fm-m4-add-');
    const hash = '1'.repeat(40);
    const id = `${hash}-0`;
    const engine = makeFakeEngine({ addError: new Error('add boom') });
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const res = await fetch(`${base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: hash, fileIdx: 0 }),
      });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.reused, false);
      assert.equal(body.job.status, 'error');
      assert.match(body.job.error, /Failed to start torrent: add boom/);
      const job = leecher.jobs.get(id);
      assert.equal(job.status, 'error');
      assert.equal(job.metadataTimer, null);
      assert.equal(job.finalized, true);
      const entry = cache.getEntry(id);
      assert.equal(entry.status, 'error');
      assert.match(entry.error, /add boom/);
      assert.equal(engine.state.clients[0].destroyed, true);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M7 restart reconciliation of stale partials and error text', () => {
  it('reconciles stale resolving/downloading entries to persisted errors and restores error text', async () => {
    const tmpDir = makeTempDir('fm-m7-');
    const readyId = `${'a'.repeat(40)}-0`;
    const resolvingId = `${'b'.repeat(40)}-0`;
    const downloadingId = `${'c'.repeat(40)}-0`;
    const errorId = `${'d'.repeat(40)}-0`;
    const now = Date.now();
    try {
      writeSizedFile(path.join(tmpDir, readyId, 'movie.mkv'), 12);
      writeSizedFile(path.join(tmpDir, resolvingId, 'part.mkv'), 5);
      writeSizedFile(path.join(tmpDir, downloadingId, 'part.mkv'), 7);
      writeSizedFile(path.join(tmpDir, errorId, 'part.mkv'), 3);
      fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
        version: 1,
        entries: [
          {
            id: readyId,
            infoHash: 'a'.repeat(40),
            fileIdx: 0,
            relativeFilePath: 'movie.mkv',
            filename: 'movie.mkv',
            title: 'Ready',
            sizeBytes: 12,
            status: 'ready',
            createdAt: now,
            lastAccessedAt: now,
          },
          {
            id: resolvingId,
            infoHash: 'b'.repeat(40),
            fileIdx: 0,
            relativeFilePath: 'part.mkv',
            filename: 'part.mkv',
            title: 'Stale Resolving',
            sizeBytes: 5,
            status: 'resolving',
            createdAt: now,
            lastAccessedAt: now,
          },
          {
            id: downloadingId,
            infoHash: 'c'.repeat(40),
            fileIdx: 0,
            relativeFilePath: 'part.mkv',
            filename: 'part.mkv',
            title: 'Stale Downloading',
            sizeBytes: 7,
            status: 'downloading',
            createdAt: now,
            lastAccessedAt: now,
          },
          {
            id: errorId,
            infoHash: 'd'.repeat(40),
            fileIdx: 0,
            relativeFilePath: 'part.mkv',
            filename: 'part.mkv',
            title: 'Persisted Error',
            sizeBytes: 3,
            status: 'error',
            error: 'Timed out waiting for torrent metadata after 5s.',
            createdAt: now,
            lastAccessedAt: now,
          },
        ],
      }));

      const engine = makeFakeEngine();
      const { app, cache, leecher } = createApp({
        config: makeAppConfig(tmpDir),
        publicDir: path.join(tmpDir, 'no-public'),
        webTorrentFactory: engine.factory,
        maintenanceIntervalMs: 0,
      });
      const { server, base } = await listen(app);
      try {
        assert.equal(leecher.jobs.size, 4);
        assert.equal(leecher.getJob(readyId).status, 'ready');
        assert.equal(leecher.getJob(resolvingId).status, 'error');
        assert.match(leecher.getJob(resolvingId).error, /interrupted by a server restart/);
        assert.equal(leecher.getJob(downloadingId).status, 'error');
        assert.match(leecher.getJob(downloadingId).error, /interrupted by a server restart/);
        assert.equal(leecher.getJob(errorId).status, 'error');
        assert.equal(leecher.getJob(errorId).error, 'Timed out waiting for torrent metadata after 5s.');

        for (const id of [resolvingId, downloadingId]) {
          const entry = cache.getEntry(id);
          assert.equal(entry.status, 'error');
          assert.match(entry.error, /interrupted by a server restart/);
        }
        assert.equal(cache.getEntry(errorId).error, 'Timed out waiting for torrent metadata after 5s.');

        const jobsRes = await fetch(`${base}/api/jobs`);
        const jobsBody = await jobsRes.json();
        assert.equal(jobsBody.jobs.length, 4);
        assert.equal(jobsBody.cache.entries.length, 4);

        const staleDl = await fetch(`${base}/dl/${resolvingId}/part.mkv`);
        assert.equal(staleDl.status, 502);
        assert.match((await staleDl.json()).error, /interrupted by a server restart/);

        const errorDl = await fetch(`${base}/dl/${errorId}/part.mkv`);
        assert.equal(errorDl.status, 502);
        assert.equal((await errorDl.json()).error, 'Timed out waiting for torrent metadata after 5s.');

        // A cache-only stale resolving entry without a live job must not return 202 forever.
        const cacheOnlyId = `${'e'.repeat(40)}-0`;
        cache.entries.set(cacheOnlyId, {
          id: cacheOnlyId,
          infoHash: 'e'.repeat(40),
          fileIdx: 0,
          dirName: cacheOnlyId,
          relativeFilePath: 'part.mkv',
          filename: 'part.mkv',
          title: '',
          poster: '',
          type: '',
          imdbId: '',
          season: null,
          episode: null,
          sizeBytes: 0,
          status: 'resolving',
          error: null,
          createdAt: now,
          lastAccessedAt: now,
        });
        const cacheOnlyDl = await fetch(`${base}/dl/${cacheOnlyId}/part.mkv`);
        assert.equal(cacheOnlyDl.status, 409);
        assert.equal((await cacheOnlyDl.json()).status, 'inactive');

        // Retrying an error job starts a fresh job cleanly.
        const retryRes = await fetch(`${base}/api/leech`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ infoHash: 'd'.repeat(40), fileIdx: 0 }),
        });
        assert.equal(retryRes.status, 202);
        const retryBody = await retryRes.json();
        assert.equal(retryBody.reused, false);
        assert.equal(retryBody.job.id, errorId);
        assert.equal(retryBody.job.status, 'resolving');
        assert.equal(retryBody.job.error, null);
        const retriedEntry = cache.getEntry(errorId);
        assert.equal(retriedEntry.status, 'resolving');
        assert.equal(retriedEntry.error, null);
        assert.equal(engine.state.addCalls.length, 1);
      } finally {
        server.close();
        await leecher.shutdown();
      }

      // Second restart: persisted error text survives for entries that were not retried.
      const engine2 = makeFakeEngine();
      const second = createApp({
        config: makeAppConfig(tmpDir),
        publicDir: path.join(tmpDir, 'no-public'),
        webTorrentFactory: engine2.factory,
        maintenanceIntervalMs: 0,
      });
      try {
        assert.equal(second.leecher.getJob(resolvingId).status, 'error');
        assert.match(second.leecher.getJob(resolvingId).error, /interrupted by a server restart/);
        assert.equal(second.leecher.getJob(resolvingId).error, second.cache.getEntry(resolvingId).error);
        assert.equal(second.leecher.getJob(readyId).status, 'ready');
      } finally {
        await second.leecher.shutdown();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M9 strict fileIdx validation', () => {
  it('parses only safe non-negative integers and decimal digit strings', () => {
    assert.equal(parseFileIdx(undefined), null);
    assert.equal(parseFileIdx(null), null);
    assert.equal(parseFileIdx(''), null);
    assert.equal(parseFileIdx(0), 0);
    assert.equal(parseFileIdx(7), 7);
    assert.equal(parseFileIdx('12'), 12);
    for (const bad of [false, true, 1.5, -1, 1e21, '0x10', ' 0 ', '1e21', 'abc', 'auto', {}, []]) {
      assert.throws(() => parseFileIdx(bad), /Invalid fileIdx/, `expected ${JSON.stringify(bad)} to be rejected`);
    }

    const hash = '2'.repeat(40);
    assert.equal(jobIdFor(hash, 1e21), `${hash}-auto`);
    assert.equal(isValidJobId(jobIdFor(hash, 1e21)), true);
    assert.equal(jobIdFor(hash, -1), `${hash}-auto`);
  });

  it('rejects invalid fileIdx values with 400 and never creates jobs or clients', async () => {
    const tmpDir = makeTempDir('fm-m9-');
    const engine = makeFakeEngine();
    const { app, cache, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      webTorrentFactory: engine.factory,
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const hash = '3'.repeat(40);
      const invalidValues = [false, true, 1.5, -1, 1e21, '0x10', ' 0 ', '1e21', 'abc', {}, [], 'auto'];
      for (const fileIdx of invalidValues) {
        const res = await fetch(`${base}/api/leech`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ infoHash: hash, fileIdx }),
        });
        assert.equal(res.status, 400, `fileIdx ${JSON.stringify(fileIdx)} should be rejected`);
        const body = await res.json();
        assert.match(body.error, /Invalid fileIdx/);
      }
      assert.equal(leecher.jobs.size, 0);
      assert.equal(cache.entries.size, 0);
      assert.equal(engine.state.clients.length, 0);
      assert.equal(engine.state.addCalls.length, 0);

      const cases = [
        [{ infoHash: '4'.repeat(40), fileIdx: 0 }, `${'4'.repeat(40)}-0`],
        [{ infoHash: '5'.repeat(40), fileIdx: '2' }, `${'5'.repeat(40)}-2`],
        [{ infoHash: '6'.repeat(40) }, `${'6'.repeat(40)}-auto`],
        [{ infoHash: '7'.repeat(40), fileIdx: null }, `${'7'.repeat(40)}-auto`],
      ];
      for (const [payload, expectedId] of cases) {
        const res = await fetch(`${base}/api/leech`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 202);
        const body = await res.json();
        assert.equal(body.reused, false);
        assert.equal(body.job.id, expectedId);
      }
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
