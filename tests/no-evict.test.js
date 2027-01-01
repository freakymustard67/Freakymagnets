import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../server/config.js';
import { createApp } from '../server/index.js';
import { jobIdFor } from '../server/torrent-parser.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fm-no-evict-'));
}

async function startServer(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('no auto-eviction by default', () => {
  it('defaults cacheAutoEvict to false and honors CACHE_AUTO_EVICT=1', () => {
    const def = loadConfig({ CACHE_DIR: path.join(os.tmpdir(), 'fm-cfg-noevict') }, { skipDotEnv: true });
    assert.equal(def.cacheAutoEvict, false);
    const on = loadConfig({ CACHE_DIR: path.join(os.tmpdir(), 'fm-cfg-noevict'), CACHE_AUTO_EVICT: '1' }, { skipDotEnv: true });
    assert.equal(on.cacheAutoEvict, true);
  });

  it('never evicts existing cached downloads and returns 507 when full', async () => {
    const tmpDir = makeTempDir();
    const existingHash = 'a'.repeat(40);
    const existingId = jobIdFor(existingHash, 0);
    const existingDir = path.join(tmpDir, existingId);
    fs.mkdirSync(existingDir, { recursive: true });
    const fileData = Buffer.alloc(4096, 0x42);
    fs.writeFileSync(path.join(existingDir, 'saved.mkv'), fileData);
    fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
      version: 1,
      entries: [{
        id: existingId,
        kind: 'torrent',
        infoHash: existingHash,
        fileIdx: 0,
        relativeFilePath: 'saved.mkv',
        filename: 'saved.mkv',
        title: 'Saved Movie',
        sizeBytes: fileData.length,
        status: 'ready',
        createdAt: 1,
        lastAccessedAt: 1,
      }],
    }));

    const config = loadConfig({
      CACHE_DIR: tmpDir,
      HOST: '127.0.0.1',
      CACHE_CAP_BYTES: '1024',
      CACHE_CAP_FORCE: '1',
    }, { skipDotEnv: true });

    const { app, cache, leecher, sseHub } = createApp({ config, maintenanceIntervalMs: 50 });
    const { server, baseUrl } = await startServer(app);
    try {
      assert.equal(cache.autoEvict, false);
      assert.equal(cache.getStats().autoEvict, false);
      // Even after running enforceCap manually and waiting past maintenance ticks, entry MUST survive
      const res = cache.enforceCap({ incomingBytes: 10_000 });
      assert.equal(res.evicted.length, 0);
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(cache.getEntry(existingId));
      assert.ok(fs.existsSync(path.join(existingDir, 'saved.mkv')));

      // Attempting to add a new magnet while cache is full returns 507 error instead of evicting
      const postRes = await fetch(`${baseUrl}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: 'b'.repeat(40), fileIdx: 0 }),
      });
      assert.equal(postRes.status, 507);
      const body = await postRes.json();
      assert.match(body.error, /Cache is full.*Delete an existing download/i);

      // Existing download is still completely intact
      assert.ok(cache.getEntry(existingId));
      assert.ok(fs.existsSync(path.join(existingDir, 'saved.mkv')));
    } finally {
      sseHub.closeAll();
      await leecher.shutdown();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
