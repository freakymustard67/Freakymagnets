import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

import { createStorageNodeServer } from '../server/storage-node.js';
import { createApp } from '../server/index.js';
import { GiB, loadConfig } from '../server/config.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

describe('multi-box storage pool', () => {
  const tempDirs = [];
  const servers = [];

  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop();
      await closeServer(s);
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop();
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('authenticates storage node, stores files with quota check, and serves Range requests', async () => {
    const dir = makeTempDir('fm-node-');
    tempDirs.push(dir);
    const secret = 'test-pool-secret-123456';
    const { server } = createStorageNodeServer({
      dataDir: dir,
      secret,
      nodeId: 'iron',
      label: 'iron',
      quotaBytes: 1024,
      reserveBytes: 0,
    });
    servers.push(server);
    const baseUrl = await listenServer(server);
    const jobId = `d-${crypto.randomBytes(20).toString('hex')}`;

    const unauth = await fetch(`${baseUrl}/node/health`);
    assert.equal(unauth.status, 401);

    const health = await fetch(`${baseUrl}/node/health`, {
      headers: { Authorization: `Bearer ${secret}` },
    }).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.nodeId, 'iron');
    assert.equal(health.quotaBytes, 1024);

    // Rejects upload exceeding quota
    const big = Buffer.alloc(2048, 'x');
    const overResp = await fetch(`${baseUrl}/node/files/${jobId}/big.mp4`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Length': String(big.length) },
      body: big,
    });
    assert.equal(overResp.status, 507);

    // Accepts upload within quota
    const payload = Buffer.from('0123456789abcdef0123456789abcdef');
    const putResp = await fetch(`${baseUrl}/node/files/${jobId}/clip.mp4`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Length': String(payload.length) },
      body: payload,
    });
    assert.equal(putResp.status, 201);

    // Range request returns 206
    const rangeResp = await fetch(`${baseUrl}/node/files/${jobId}/clip.mp4`, {
      headers: { Authorization: `Bearer ${secret}`, Range: 'bytes=4-11' },
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers.get('content-range'), `bytes 4-11/${payload.length}`);
    assert.equal(await rangeResp.text(), '456789ab');

    // Out-of-range returns 416
    const badRange = await fetch(`${baseUrl}/node/files/${jobId}/clip.mp4`, {
      headers: { Authorization: `Bearer ${secret}`, Range: 'bytes=999-1000' },
    });
    assert.equal(badRange.status, 416);

    // Delete works
    const delResp = await fetch(`${baseUrl}/node/files/${jobId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(delResp.status, 200);
    assert.equal((await delResp.json()).deleted, true);
  });

  it('registers peer node, adjusts quotas, moves file losslessly, proxies /dl Range, and pulls back local', async () => {
    const peerDir = makeTempDir('fm-peer-');
    const appDir = makeTempDir('fm-app-');
    tempDirs.push(peerDir, appDir);

    const secret = 'pool-coord-secret-987654';
    const { server: peerServer } = createStorageNodeServer({
      dataDir: peerDir,
      secret,
      nodeId: 'cobalt',
      label: 'cobalt',
      quotaBytes: 25 * GiB,
      reserveBytes: 0,
    });
    servers.push(peerServer);
    const peerUrl = await listenServer(peerServer);

    const config = loadConfig({
      CACHE_DIR: path.join(appDir, 'cache'),
      HOST: '127.0.0.1',
      ACCESS_TOKEN: 'admin-token-xyz',
      MIN_FREE_DISK_BYTES: '0',
    }, { skipDotEnv: true });

    const { app, cache, leecher, sseHub, pool } = createApp({ config, maintenanceIntervalMs: 0 });
    pool.chunkBytes = 1024;
    const appServer = http.createServer(app);
    servers.push(appServer);
    const appUrl = await listenServer(appServer);
    const authHeaders = {
      Authorization: 'Bearer admin-token-xyz',
      'Content-Type': 'application/json',
    };

    try {
      // Seed a completed local file in cache
      const jobId = `d-${crypto.randomBytes(20).toString('hex')}`;
      const entryDir = cache.ensureEntryDir(jobId);
      const data = Buffer.from('HELLO-POOL-STREAMING-WORLD-1234567890');
      fs.writeFileSync(path.join(entryDir, 'movie.mp4'), data);
      cache.upsertEntry({
        id: jobId,
        kind: 'direct',
        filename: 'movie.mp4',
        relativeFilePath: 'movie.mp4',
        title: 'Pool Movie',
        sizeBytes: data.length,
        status: 'ready',
      });
      leecher.init();

      // Add peer node via API and verify secret is never leaked
      const addResp = await fetch(`${appUrl}/api/pool/nodes`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: 'cobalt', label: 'cobalt', url: peerUrl, secret, quotaGb: 25 }),
      });
      assert.equal(addResp.status, 201);
      const addJson = await addResp.json();
      assert.equal(addJson.node.online, true);
      assert.equal(addJson.node.hasSecret, true);
      assert.equal('secret' in addJson.node, false);

      // Move local file to peer
      const moveResp = await fetch(`${appUrl}/api/pool/move`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: jobId, nodeId: 'cobalt' }),
      });
      assert.equal(moveResp.status, 200);
      const moveJson = await moveResp.json();
      assert.equal(moveJson.storageNode.nodeId, 'cobalt');
      assert.equal(fs.existsSync(path.join(entryDir, 'movie.mp4')), false);

      // /api/jobs reports remote size & storageNode
      const jobsJson = await fetch(`${appUrl}/api/jobs`, { headers: authHeaders }).then((r) => r.json());
      const job = jobsJson.jobs.find((j) => j.id === jobId);
      assert.equal(job.totalBytes, data.length);
      assert.equal(job.storageNode.nodeId, 'cobalt');

      // Direct public /dl URL transparently proxies Range requests from peer
      const dlResp = await fetch(`${appUrl}/dl/${jobId}/movie.mp4`, {
        headers: { Range: 'bytes=6-9' },
      });
      assert.equal(dlResp.status, 206);
      assert.equal(dlResp.headers.get('content-range'), `bytes 6-9/${data.length}`);
      assert.equal(await dlResp.text(), 'POOL');

      // Bulk quota update adjusts peer node
      const bulkResp = await fetch(`${appUrl}/api/pool/bulk-quota`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ quotaGb: 30, includeLocal: false }),
      });
      assert.equal(bulkResp.status, 200);
      const bulkJson = await bulkResp.json();
      const cobaltNode = bulkJson.pool.nodes.find((n) => n.id === 'cobalt');
      assert.equal(cobaltNode.quotaBytes, 30 * GiB);

      // Pull file back to local cache
      const pullResp = await fetch(`${appUrl}/api/pool/pull`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ id: jobId }),
      });
      assert.equal(pullResp.status, 200);
      assert.equal(fs.readFileSync(path.join(entryDir, 'movie.mp4'), 'utf8'), data.toString('utf8'));
      assert.equal(cache.getEntry(jobId).storageNode, null);
    } finally {
      sseHub.closeAll();
      await leecher.shutdown();
    }
  });
});
