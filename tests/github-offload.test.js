import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

import {
  GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES,
  GITHUB_OFFLOAD_MAX_CHUNK_BYTES,
  clampGithubOffloadChunkBytes,
  loadConfig,
} from '../server/config.js';
import { createApp } from '../server/index.js';
import {
  OffloadError,
  buildEncryptedChunkStream,
  chunkAad,
  chunkAssetName,
  decryptManifestBuffer,
  deriveOffloadKey,
  encryptManifestBuffer,
  planOffloadChunks,
  redactSecrets,
  resolveOffloadConfig,
} from '../server/github-offload.js';
import { directJobIdFor } from '../server/torrent-parser.js';

const TEST_TOKEN = 'test-token-12345';
const TEST_PASSPHRASE = 'test-passphrase-98765';
const REPO = 'owner/storage';

const silentLogger = { log() {}, warn() {}, error() {} };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(body.length),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Local fake GitHub API + uploads server. No real network calls are made.
 */
async function startFakeGitHub(options = {}) {
  const state = {
    token: options.token ?? TEST_TOKEN,
    releases: new Map(),
    nextReleaseId: 1000,
    nextAssetId: 5000,
    requests: [],
    uploads: [],
    deletedReleaseIds: [],
    failCreate: null,
    failUploadByName: new Map(),
    assetSizeOverride: null,
    tamperByName: new Map(),
    redirectToHost: options.redirectToHost || null,
    uploadGate: null,
    signedRequests: [],
  };

  const findAssetById = (assetId) => {
    for (const release of state.releases.values()) {
      for (const asset of release.assets) {
        if (asset.id === assetId) return { release, asset };
      }
    }
    return null;
  };

  const getAssetData = (asset) => {
    const tamper = state.tamperByName.get(asset.name);
    if (tamper) return tamper(Buffer.from(asset.data));
    return asset.data;
  };

  const releaseJson = (release) => ({
    id: release.id,
    tag_name: release.tag_name,
    name: release.name,
    body: release.body,
    html_url: release.html_url,
    upload_url: release.upload_url,
    assets: release.assets.map((asset) => ({
      id: asset.id,
      name: asset.name,
      size: asset.size,
      url: asset.url,
    })),
  });

  let port = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const record = {
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: { ...req.headers },
    };
    try {
      if (url.pathname.startsWith('/signed/')) {
        state.signedRequests.push(record);
        const assetId = Number(url.pathname.slice('/signed/'.length));
        const found = findAssetById(assetId);
        if (!found) {
          sendJson(res, 404, { message: 'Not Found' });
          return;
        }
        const data = getAssetData(found.asset);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.length),
        });
        res.end(data);
        return;
      }

      if (req.headers.authorization !== `Bearer ${state.token}`) {
        state.requests.push(record);
        sendJson(res, 401, { message: 'Bad credentials' });
        return;
      }

      const repoPrefix = `/repos/${REPO}`;
      if (!url.pathname.startsWith(repoPrefix)) {
        sendJson(res, 404, { message: 'Not Found' });
        return;
      }
      const rest = url.pathname.slice(repoPrefix.length);

      if (req.method === 'POST' && rest === '/releases') {
        const raw = await readBody(req);
        record.body = raw.toString('utf8');
        state.requests.push(record);
        if (state.failCreate) {
          sendJson(res, state.failCreate.status, { message: state.failCreate.message || 'error' });
          return;
        }
        let payload = {};
        try {
          payload = JSON.parse(record.body);
        } catch {
          sendJson(res, 400, { message: 'Problems parsing JSON' });
          return;
        }
        if ([...state.releases.values()].some((release) => release.tag_name === payload.tag_name)) {
          sendJson(res, 422, {
            message: 'Validation Failed',
            errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }],
          });
          return;
        }
        const id = state.nextReleaseId++;
        const release = {
          id,
          tag_name: payload.tag_name,
          name: payload.name,
          body: payload.body,
          html_url: `https://github.com/${REPO}/releases/tag/${payload.tag_name}`,
          upload_url: `http://${req.headers.host}/repos/${REPO}/releases/${id}/assets{?name,label}`,
          assets: [],
        };
        state.releases.set(id, release);
        sendJson(res, 201, releaseJson(release));
        return;
      }

      let match = /^\/releases\/(\d+)\/assets$/.exec(rest);
      if (req.method === 'POST' && match) {
        const releaseId = Number(match[1]);
        const assetName = url.searchParams.get('name') || '';
        const release = state.releases.get(releaseId);
        const raw = await readBody(req);
        record.assetName = assetName;
        record.releaseId = releaseId;
        record.receivedLength = raw.length;
        state.requests.push(record);
        if (!release) {
          sendJson(res, 404, { message: 'Not Found' });
          return;
        }
        const failure = state.failUploadByName.get(assetName);
        if (failure) {
          sendJson(res, failure.status, { message: failure.message || 'upload failed' });
          return;
        }
        const gate = state.uploadGate;
        if (gate && gate.match(assetName)) {
          await gate.promise;
        }
        const actualSize = raw.length;
        const reportedSize = state.assetSizeOverride
          ? state.assetSizeOverride({ assetName, actualSize, headers: record.headers })
          : actualSize;
        const assetId = state.nextAssetId++;
        const asset = {
          id: assetId,
          name: assetName,
          size: reportedSize,
          data: Buffer.from(raw),
          url: `http://127.0.0.1:${port}/repos/${REPO}/releases/assets/${assetId}`,
        };
        release.assets.push(asset);
        state.uploads.push({
          name: assetName,
          releaseId,
          contentLength: Number(record.headers['content-length']),
          receivedLength: raw.length,
          headers: record.headers,
        });
        sendJson(res, 201, { id: asset.id, name: asset.name, size: asset.size, url: asset.url });
        return;
      }

      match = /^\/releases\/tags\/(.+)$/.exec(rest);
      if (req.method === 'GET' && match) {
        state.requests.push(record);
        const tag = decodeURIComponent(match[1]);
        const release = [...state.releases.values()].find((item) => item.tag_name === tag);
        if (!release) {
          sendJson(res, 404, { message: 'Not Found' });
          return;
        }
        sendJson(res, 200, releaseJson(release));
        return;
      }

      match = /^\/releases\/assets\/(\d+)$/.exec(rest);
      if (req.method === 'GET' && match) {
        state.requests.push(record);
        const found = findAssetById(Number(match[1]));
        if (!found) {
          sendJson(res, 404, { message: 'Not Found' });
          return;
        }
        if (state.redirectToHost) {
          res.writeHead(302, {
            Location: `http://${state.redirectToHost}:${port}/signed/${found.asset.id}?sig=abc`,
          });
          res.end();
          return;
        }
        const data = getAssetData(found.asset);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.length),
        });
        res.end(data);
        return;
      }

      match = /^\/releases\/(\d+)$/.exec(rest);
      if (req.method === 'DELETE' && match) {
        state.requests.push(record);
        const releaseId = Number(match[1]);
        if (!state.releases.has(releaseId)) {
          sendJson(res, 404, { message: 'Not Found' });
          return;
        }
        state.releases.delete(releaseId);
        state.deletedReleaseIds.push(releaseId);
        res.writeHead(204);
        res.end();
        return;
      }

      sendJson(res, 404, { message: 'Not Found' });
    } catch (err) {
      try {
        sendJson(res, 500, { message: err?.message || 'fake github error' });
      } catch {
        // ignore
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  port = server.address().port;
  return {
    state,
    port,
    apiUrl: `http://127.0.0.1:${port}`,
    uploadsUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function setupCacheDir(specs) {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-offload-'));
  const entries = [];
  for (const spec of specs) {
    const filename = spec.filename || 'movie.mkv';
    const url = spec.url || `https://example.com/${encodeURIComponent(filename)}-${entries.length}`;
    const id = spec.id || directJobIdFor(url);
    const dir = path.join(cacheDir, id);
    fs.mkdirSync(dir, { recursive: true });
    if (spec.data !== null && spec.data !== undefined) {
      fs.writeFileSync(path.join(dir, filename), spec.data);
    }
    entries.push({
      id,
      kind: 'direct',
      sourceUrl: url,
      infoHash: '',
      fileIdx: null,
      relativeFilePath: filename,
      filename,
      title: spec.title || filename,
      poster: '',
      type: 'movie',
      imdbId: '',
      season: null,
      episode: null,
      sizeBytes: spec.data ? spec.data.length : 0,
      status: spec.status || 'ready',
      error: spec.error || null,
      createdAt: spec.createdAt || 1,
      lastAccessedAt: spec.lastAccessedAt || 1,
    });
  }
  fs.writeFileSync(
    path.join(cacheDir, 'cache-meta.json'),
    JSON.stringify({ version: 1, entries }),
  );
  return { cacheDir, ids: entries.map((entry) => entry.id), entries };
}

function makeOffloadConfig(cacheDir, fake, overrides = {}) {
  return loadConfig({
    CACHE_DIR: cacheDir,
    HOST: '127.0.0.1',
    ACCESS_TOKEN: '',
    GITHUB_OFFLOAD_TOKEN: TEST_TOKEN,
    GITHUB_OFFLOAD_REPO: REPO,
    GITHUB_OFFLOAD_PASSPHRASE: TEST_PASSPHRASE,
    GITHUB_OFFLOAD_CHUNK_BYTES: '64',
    GITHUB_OFFLOAD_API_URL: fake.apiUrl,
    GITHUB_OFFLOAD_UPLOADS_URL: fake.uploadsUrl,
    CACHE_AUTO_EVICT: '0',
    MIN_FREE_DISK_BYTES: '0',
    ...overrides,
  }, { skipDotEnv: true });
}

async function startApp(config, extra = {}) {
  const created = createApp({
    config,
    logger: silentLogger,
    maintenanceIntervalMs: 0,
    ...extra,
  });
  const server = created.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { ...created, server, baseUrl };
}

async function stopApp(ctx) {
  ctx.sseHub?.closeAll?.();
  await ctx.leecher?.shutdown?.();
  ctx.server.closeAllConnections?.();
  await new Promise((resolve) => ctx.server.close(resolve));
}

async function api(baseUrl, route, { method = 'GET', body = null, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== null) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, init);
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON response body
    }
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function getEntry(baseUrl, id) {
  const res = await api(baseUrl, '/api/cache');
  assert.equal(res.status, 200);
  return (res.json.entries || []).find((entry) => entry.id === id) || null;
}

async function waitForEntry(baseUrl, id, predicate, { timeoutMs = 10_000, label = 'offload state' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await getEntry(baseUrl, id);
    if (last && predicate(last)) return last;
    await sleep(15);
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last?.offload ?? null)}`);
}

function makeGate(assetName) {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { match: (name) => name === assetName, promise, release };
}

async function withOffloadEnv(options, fn) {
  const fake = await startFakeGitHub(options.fakeOptions || {});
  const specs = options.entries || [{ filename: 'movie.mkv', data: options.data ?? crypto.randomBytes(150) }];
  const { cacheDir, ids } = setupCacheDir(specs);
  const config = makeOffloadConfig(cacheDir, fake, {
    GITHUB_OFFLOAD_CHUNK_BYTES: String(options.chunkBytes ?? 64),
    ...(options.configOverrides || {}),
  });
  let ctx = await startApp(config);
  const cleanup = async () => {
    try {
      await stopApp(ctx);
    } catch {
      // ignore
    }
    await fake.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  };
  try {
    const result = await fn({ fake, cacheDir, ids, config, ctx, cleanup });
    await cleanup();
    return result;
  } catch (err) {
    await cleanup();
    throw err;
  }
}

describe('github offload config and crypto helpers', () => {
  it('reports status without leaking token or passphrase values', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-offload-status-'));
    const make = async (env) => {
      const config = loadConfig({ CACHE_DIR: cacheDir, HOST: '127.0.0.1', ACCESS_TOKEN: '', ...env }, { skipDotEnv: true });
      const ctx = await startApp(config);
      try {
        const res = await api(ctx.baseUrl, '/api/github/status');
        return { status: res.status, json: res.json, text: res.text };
      } finally {
        await stopApp(ctx);
      }
    };
    try {
      const unconfigured = await make({});
      assert.equal(unconfigured.status, 200);
      assert.equal(unconfigured.json.configured, false);
      assert.equal(unconfigured.json.repo, null);
      assert.equal(unconfigured.json.chunkBytes, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
      assert.equal(unconfigured.json.maxChunkBytes, GITHUB_OFFLOAD_MAX_CHUNK_BYTES);
      assert.match(unconfigured.json.reason, /GITHUB_OFFLOAD_TOKEN/);
      assert.match(unconfigured.json.reason, /GITHUB_OFFLOAD_REPO/);
      assert.match(unconfigured.json.reason, /GITHUB_OFFLOAD_PASSPHRASE/);

      const partial = await make({
        GITHUB_OFFLOAD_TOKEN: 'super-secret-token-value',
        GITHUB_OFFLOAD_REPO: REPO,
      });
      assert.equal(partial.json.configured, false);
      assert.match(partial.json.reason, /GITHUB_OFFLOAD_PASSPHRASE/);
      assert.ok(!partial.text.includes('super-secret-token-value'));
      assert.ok(!partial.text.includes(TEST_PASSPHRASE));

      const badRepo = await make({
        GITHUB_OFFLOAD_TOKEN: 'super-secret-token-value',
        GITHUB_OFFLOAD_REPO: 'not-a-repo',
        GITHUB_OFFLOAD_PASSPHRASE: 'super-secret-passphrase',
      });
      assert.equal(badRepo.json.configured, false);
      assert.match(badRepo.json.reason, /owner\/name/);
      assert.ok(!badRepo.text.includes('super-secret-token-value'));
      assert.ok(!badRepo.text.includes('super-secret-passphrase'));

      const configured = await make({
        GITHUB_OFFLOAD_TOKEN: 'super-secret-token-value',
        GITHUB_OFFLOAD_REPO: `/${REPO}/`,
        GITHUB_OFFLOAD_PASSPHRASE: 'super-secret-passphrase',
        GITHUB_OFFLOAD_CHUNK_BYTES: '12345',
      });
      assert.equal(configured.json.configured, true);
      assert.equal(configured.json.repo, REPO);
      assert.equal(configured.json.chunkBytes, 12345);
      assert.equal(configured.json.maxChunkBytes, GITHUB_OFFLOAD_MAX_CHUNK_BYTES);
      assert.equal(configured.json.reason, null);
      assert.ok(!configured.text.includes('super-secret-token-value'));
      assert.ok(!configured.text.includes('super-secret-passphrase'));
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('redacts secrets and token-shaped strings from messages', () => {
    const token = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
    const passphrase = 'my-hidden-passphrase';
    const pat = ['github', 'pat', '1234567890abcdef'].join('_');
    const message = `auth failed for ${token} with ${passphrase} and ${pat}`;
    const redacted = redactSecrets(message, [token, passphrase]);
    assert.ok(!redacted.includes(token));
    assert.ok(!redacted.includes(passphrase));
    assert.ok(!redacted.includes(pat));
    assert.match(redacted, /\[REDACTED\]/);
  });

  it('clamps chunk size to the 2 GB default/limit without allocating', () => {
    const baseEnv = { CACHE_DIR: path.join(os.tmpdir(), 'fm-offload-chunkcfg'), HOST: '127.0.0.1' };
    assert.equal(loadConfig(baseEnv, { skipDotEnv: true }).githubOffloadChunkBytes, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
    assert.equal(
      loadConfig({ ...baseEnv, GITHUB_OFFLOAD_CHUNK_BYTES: '999999999999' }, { skipDotEnv: true }).githubOffloadChunkBytes,
      GITHUB_OFFLOAD_MAX_CHUNK_BYTES,
    );
    assert.equal(
      loadConfig({ ...baseEnv, GITHUB_OFFLOAD_CHUNK_BYTES: '0' }, { skipDotEnv: true }).githubOffloadChunkBytes,
      GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES,
    );
    assert.equal(
      loadConfig({ ...baseEnv, GITHUB_OFFLOAD_CHUNK_BYTES: '-10' }, { skipDotEnv: true }).githubOffloadChunkBytes,
      GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES,
    );
    assert.equal(clampGithubOffloadChunkBytes('4096'), 4096);
    assert.equal(GITHUB_OFFLOAD_MAX_CHUNK_BYTES, 2147483648 - 1024);

    const plan2gb = planOffloadChunks(2_000_000_000, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
    assert.equal(plan2gb.chunkCount, 1);
    assert.equal(plan2gb.chunks[0].plaintextBytes, 2_000_000_000);

    const plan3gb = planOffloadChunks(5_000_000_000, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
    assert.equal(plan3gb.chunkCount, 3);
    assert.deepEqual(plan3gb.chunks.map((chunk) => chunk.plaintextBytes), [2_000_000_000, 2_000_000_000, 1_000_000_000]);
    assert.equal(plan3gb.chunks[1].offset, 2_000_000_000);

    const huge = planOffloadChunks(100 * 1024 ** 3, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
    assert.equal(huge.chunkCount, Math.ceil((100 * 1024 ** 3) / 2_000_000_000));
    assert.equal(huge.chunks.reduce((sum, chunk) => sum + chunk.plaintextBytes, 0), 100 * 1024 ** 3);

    const clampedPlan = planOffloadChunks(5_000_000_000, 999_999_999_999);
    assert.equal(clampedPlan.chunkBytes, GITHUB_OFFLOAD_MAX_CHUNK_BYTES);
    assert.equal(clampedPlan.chunkCount, 3);
    for (const chunk of clampedPlan.chunks) {
      assert.ok(chunk.plaintextBytes <= GITHUB_OFFLOAD_MAX_CHUNK_BYTES);
    }

    const empty = planOffloadChunks(0, 64);
    assert.equal(empty.chunkCount, 1);
    assert.equal(empty.chunks[0].plaintextBytes, 0);
  });

  it('encrypts chunks and manifest in the documented binary format', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-offload-fmt-'));
    try {
      const data = crypto.randomBytes(250);
      const filePath = path.join(tmp, 'file.bin');
      fs.writeFileSync(filePath, data);
      const id = 'd-0123456789abcdef0123456789abcdef01234567';
      const plan = planOffloadChunks(data.length, 100);
      assert.equal(plan.chunkCount, 3);
      const salt = crypto.randomBytes(16);
      const key = deriveOffloadKey('passphrase-for-format', salt);
      const manifestChunks = [];
      const recovered = [];
      for (const chunk of plan.chunks) {
        const iv = crypto.randomBytes(12);
        const state = buildEncryptedChunkStream({
          filePath,
          offset: chunk.offset,
          plaintextBytes: chunk.plaintextBytes,
          key,
          id,
          chunkIndex: chunk.index,
          chunkCount: plan.chunkCount,
          iv,
        });
        const parts = [];
        for await (const piece of state.stream) parts.push(piece);
        const buffer = Buffer.concat(parts);
        const expectedLength = chunk.plaintextBytes + 27 + 16;
        assert.equal(buffer.length, expectedLength);
        assert.equal(state.ciphertextBytes, expectedLength);
        assert.equal(buffer.subarray(0, 6).toString('ascii'), 'FMOFF1');
        assert.equal(buffer.readUInt8(6), 1);
        assert.equal(buffer.readUInt32BE(7), chunk.index);
        assert.equal(buffer.readUInt32BE(11), plan.chunkCount);
        assert.deepEqual(buffer.subarray(15, 27), iv);
        const { sha256 } = state.finalize();
        assert.equal(sha256, sha256Hex(buffer));

        const decipher = crypto.createDecipheriv('aes-256-gcm', key, buffer.subarray(15, 27));
        decipher.setAAD(chunkAad(id, chunk.index, plan.chunkCount));
        decipher.setAuthTag(buffer.subarray(buffer.length - 16));
        const plain = Buffer.concat([decipher.update(buffer.subarray(27, buffer.length - 16)), decipher.final()]);
        assert.deepEqual(plain, data.subarray(chunk.offset, chunk.offset + chunk.plaintextBytes));
        recovered.push(plain);
        manifestChunks.push({
          index: chunk.index,
          name: chunkAssetName(chunk.index),
          plaintextBytes: chunk.plaintextBytes,
          ciphertextBytes: expectedLength,
          sha256,
        });
      }
      assert.deepEqual(Buffer.concat(recovered), data);

      const manifest = {
        v: 1,
        id,
        filename: 'file.bin',
        sizeBytes: data.length,
        sha256: sha256Hex(data),
        createdAt: 1234567890,
        chunkBytes: 100,
        salt: salt.toString('base64'),
        chunks: manifestChunks,
      };
      const encrypted = encryptManifestBuffer({ key, id, salt, manifest });
      assert.equal(encrypted.subarray(0, 6).toString('ascii'), 'FMMAN1');
      assert.equal(encrypted.readUInt8(6), 1);
      assert.deepEqual(encrypted.subarray(7, 23), salt);
      const decrypted = decryptManifestBuffer({ passphrase: 'passphrase-for-format', id, buffer: encrypted });
      assert.deepEqual(decrypted.manifest, manifest);
      assert.deepEqual(decrypted.salt, salt);

      assert.throws(
        () => decryptManifestBuffer({ passphrase: 'wrong-passphrase', id, buffer: encrypted }),
        (err) => err instanceof OffloadError && /Failed to decrypt manifest/.test(err.message),
      );
      const tampered = Buffer.from(encrypted);
      tampered[tampered.length - 1] ^= 0xff;
      assert.throws(
        () => decryptManifestBuffer({ passphrase: 'passphrase-for-format', id, buffer: tampered }),
        (err) => err instanceof OffloadError && /Failed to decrypt manifest/.test(err.message),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolves offload config with safe defaults', () => {
    const cfg = resolveOffloadConfig({});
    assert.equal(cfg.configured, false);
    assert.equal(cfg.chunkBytes, GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES);
    assert.equal(cfg.apiUrl, 'https://api.github.com');
    assert.equal(cfg.uploadsUrl, 'https://uploads.github.com');
    assert.match(cfg.reason, /GITHUB_OFFLOAD_TOKEN/);
  });
});

describe('github offload upload and restore', () => {
  it('uploads encrypted chunks then manifest, deletes local file, and marks entry offloaded', async () => {
    const data = Buffer.alloc(150);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 37) % 251;
    await withOffloadEnv({ data, chunkBytes: 64, fakeOptions: { redirectToHost: '127.0.0.2' } }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      const res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.offload.state, 'queued');
      assert.equal(res.json.offload.totalBytes, 150);
      assert.equal(res.json.offload.chunkCount, 3);

      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      assert.equal(entry.status, 'ready');
      assert.equal(entry.sizeBytes, 0);
      assert.equal(entry.offload.progress, 1);
      assert.equal(entry.offload.uploadedBytes, 150);
      assert.equal(entry.offload.totalBytes, 150);
      assert.equal(entry.offload.chunkIndex, 2);
      assert.equal(entry.offload.chunkCount, 3);
      assert.match(entry.offload.releaseTag, new RegExp(`^offload-${id}-\\d+$`));
      assert.equal(entry.offload.releaseUrl, `https://github.com/${REPO}/releases/tag/${entry.offload.releaseTag}`);
      assert.equal(entry.offload.error, null);
      assert.ok(entry.offload.updatedAt > 0);

      const localFile = path.join(cacheDir, id, 'movie.mkv');
      assert.equal(fs.existsSync(localFile), false);
      assert.equal(ctx.cache.getUsedBytes(), 0);
      const stats = ctx.cache.getStats({ includeEntries: true });
      assert.equal(stats.usedBytes, 0);
      assert.equal(stats.entryCount, 1);
      assert.equal(stats.entries[0].offload.state, 'offloaded');

      // Request shape: release create first, then chunks in order, manifest last.
      const createReq = fake.state.requests.find((req) => req.method === 'POST' && req.pathname === `/repos/${REPO}/releases`);
      assert.ok(createReq);
      assert.equal(createReq.headers.authorization, `Bearer ${TEST_TOKEN}`);
      assert.equal(createReq.headers.accept, 'application/vnd.github+json');
      assert.equal(createReq.headers['x-github-api-version'], '2022-11-28');
      assert.equal(createReq.headers['content-type'], 'application/json');
      const releasePayload = JSON.parse(createReq.body);
      assert.equal(releasePayload.tag_name, entry.offload.releaseTag);
      assert.equal(releasePayload.name, `offload ${id}`);
      assert.deepEqual(JSON.parse(releasePayload.body), { fmOffload: 1, id, chunks: 3 });
      assert.equal(releasePayload.draft, false);
      assert.equal(releasePayload.prerelease, false);

      assert.deepEqual(
        fake.state.uploads.map((upload) => upload.name),
        ['chunk-0000.enc', 'chunk-0001.enc', 'chunk-0002.enc', 'manifest.enc'],
      );
      for (const upload of fake.state.uploads) {
        assert.equal(upload.contentLength, upload.receivedLength);
        assert.equal(upload.headers.authorization, `Bearer ${TEST_TOKEN}`);
        assert.equal(upload.headers.accept, 'application/vnd.github+json');
        assert.equal(upload.headers['x-github-api-version'], '2022-11-28');
        assert.equal(upload.headers['content-type'], 'application/octet-stream');
        assert.equal(upload.headers['content-length'], String(upload.receivedLength));
        assert.equal(upload.headers['transfer-encoding'], undefined);
        assert.ok(upload.receivedLength > 0);
      }
      assert.equal(fake.state.uploads[0].receivedLength, 64 + 43);
      assert.equal(fake.state.uploads[1].receivedLength, 64 + 43);
      assert.equal(fake.state.uploads[2].receivedLength, 22 + 43);

      const release = [...fake.state.releases.values()][0];
      const manifestAsset = release.assets.find((asset) => asset.name === 'manifest.enc');
      assert.ok(manifestAsset);
      const manifestBytes = manifestAsset.data;
      assert.equal(fake.state.uploads[3].receivedLength, manifestBytes.length);
      const { manifest, key } = decryptManifestBuffer({
        passphrase: TEST_PASSPHRASE,
        id,
        buffer: manifestBytes,
      });
      assert.equal(manifest.v, 1);
      assert.equal(manifest.id, id);
      assert.equal(manifest.filename, 'movie.mkv');
      assert.equal(manifest.sizeBytes, 150);
      assert.equal(manifest.sha256, sha256Hex(data));
      assert.equal(manifest.chunkBytes, 64);
      assert.equal(manifest.salt, Buffer.from(manifest.salt, 'base64').toString('base64'));
      assert.equal(Buffer.from(manifest.salt, 'base64').length, 16);
      assert.deepEqual(manifest.chunks.map((chunk) => chunk.name), ['chunk-0000.enc', 'chunk-0001.enc', 'chunk-0002.enc']);
      assert.deepEqual(manifest.chunks.map((chunk) => chunk.plaintextBytes), [64, 64, 22]);
      assert.deepEqual(manifest.chunks.map((chunk) => chunk.ciphertextBytes), [107, 107, 65]);

      const recovered = [];
      for (const chunkMeta of manifest.chunks) {
        const asset = release.assets.find((item) => item.name === chunkMeta.name);
        assert.equal(asset.data.length, chunkMeta.ciphertextBytes);
        assert.equal(sha256Hex(asset.data), chunkMeta.sha256);
        assert.equal(asset.data.subarray(0, 6).toString('ascii'), 'FMOFF1');
        assert.equal(asset.data.readUInt8(6), 1);
        assert.equal(asset.data.readUInt32BE(7), chunkMeta.index);
        assert.equal(asset.data.readUInt32BE(11), 3);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, asset.data.subarray(15, 27));
        decipher.setAAD(chunkAad(id, chunkMeta.index, 3));
        decipher.setAuthTag(asset.data.subarray(asset.data.length - 16));
        const plain = Buffer.concat([
          decipher.update(asset.data.subarray(27, asset.data.length - 16)),
          decipher.final(),
        ]);
        assert.equal(plain.length, chunkMeta.plaintextBytes);
        recovered.push(plain);
      }
      assert.deepEqual(Buffer.concat(recovered), data);

      // Offload object is attached to job endpoints and the SSE snapshot.
      const jobRes = await api(ctx.baseUrl, `/api/jobs/${id}`);
      assert.equal(jobRes.status, 200);
      assert.equal(jobRes.json.job.status, 'ready');
      assert.equal(jobRes.json.job.offload.state, 'offloaded');
      assert.equal(jobRes.json.job.offload.releaseTag, entry.offload.releaseTag);
      assert.equal(jobRes.json.job.offload.totalBytes, 150);
      const jobsRes = await api(ctx.baseUrl, '/api/jobs');
      assert.equal(jobsRes.json.jobs[0].offload.state, 'offloaded');
      assert.equal(jobsRes.json.cache.entries[0].offload.state, 'offloaded');

      const snapshot = JSON.parse(ctx.sseHub.buildSnapshot('http://example.test'));
      assert.equal(snapshot.jobs[0].offload.state, 'offloaded');
      assert.equal(snapshot.cache.entries[0].offload.state, 'offloaded');

      // Real SSE stream carries the offload object too.
      const sseRes = await fetch(`${ctx.baseUrl}/api/events`);
      assert.equal(sseRes.status, 200);
      const reader = sseRes.body.getReader();
      let sseText = '';
      while (!sseText.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        sseText += Buffer.from(value).toString('utf8');
      }
      await reader.cancel();
      const dataLine = sseText.split('\n').find((line) => line.startsWith('data: '));
      assert.ok(dataLine);
      const ssePayload = JSON.parse(dataLine.slice('data: '.length));
      assert.equal(ssePayload.jobs[0].offload.state, 'offloaded');
      assert.equal(ssePayload.cache.entries[0].offload.state, 'offloaded');

      // /dl streams directly from GitHub (HEAD, full GET, Range 206 across chunks, 416) without restoring!
      const headRes = await fetch(`${ctx.baseUrl}/dl/${id}/movie.mkv`, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(Number(headRes.headers.get('content-length')), data.length);

      const fullRes = await fetch(`${ctx.baseUrl}/dl/${id}/movie.mkv`);
      assert.equal(fullRes.status, 200);
      assert.equal(sha256Hex(Buffer.from(await fullRes.arrayBuffer())), sha256Hex(data));

      const rangeStart = 17;
      const rangeEnd = Math.min(data.length - 1, 145);
      const rangeRes = await fetch(`${ctx.baseUrl}/dl/${id}/movie.mkv`, {
        headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes ${rangeStart}-${rangeEnd}/${data.length}`);
      assert.equal(sha256Hex(Buffer.from(await rangeRes.arrayBuffer())), sha256Hex(data.subarray(rangeStart, rangeEnd + 1)));

      const badRangeRes = await fetch(`${ctx.baseUrl}/dl/${id}/movie.mkv`, {
        headers: { Range: `bytes=${data.length + 10}-${data.length + 20}` },
      });
      assert.equal(badRangeRes.status, 416);

      const dlAttach = await fetch(`${ctx.baseUrl}/dl/${id}/movie.mkv?download=1`);
      assert.equal(dlAttach.status, 200);
      assert.match(dlAttach.headers.get('content-disposition') || '', /^attachment;/);
      assert.equal(sha256Hex(Buffer.from(await dlAttach.arrayBuffer())), sha256Hex(data));
    });
  });

  it('restores the file byte-for-byte, follows asset redirects without auth, and clears the offload record', async () => {
    const data = crypto.randomBytes(300);
    await withOffloadEnv({ data, chunkBytes: 64, fakeOptions: { redirectToHost: '127.0.0.2' } }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const release = [...fake.state.releases.values()][0];
      const releaseId = release.id;

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.offload.state, 'restoring');

      const entry = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload === null && item.sizeBytes === data.length,
        { label: 'restore completion' },
      );
      assert.equal(entry.status, 'ready');
      assert.equal(entry.offload, null);
      const restoredFile = path.join(cacheDir, id, 'movie.mkv');
      assert.ok(fs.existsSync(restoredFile));
      assert.equal(sha256Hex(fs.readFileSync(restoredFile)), sha256Hex(data));
      assert.equal(fs.existsSync(path.join(cacheDir, id, 'restore.part')), false);
      assert.equal(ctx.cache.getUsedBytes(), data.length);

      const jobRes = await api(ctx.baseUrl, `/api/jobs/${id}`);
      assert.equal(jobRes.json.job.status, 'ready');
      assert.equal(jobRes.json.job.offload, null);
      assert.equal(jobRes.json.job.downloadedBytes, data.length);
      assert.equal(jobRes.json.job.totalBytes, data.length);

      const dlRes = await fetch(`${ctx.baseUrl}/dl/${id}`);
      assert.equal(dlRes.status, 200);
      assert.equal(sha256Hex(Buffer.from(await dlRes.arrayBuffer())), sha256Hex(data));

      // Remote release stays after restore.
      assert.ok(fake.state.releases.has(releaseId));
      assert.equal(fake.state.deletedReleaseIds.length, 0);

      // Manifest + chunk downloads requested octet-stream with auth on the API host;
      // the redirected signed URL must not receive the Authorization header.
      const assetGets = fake.state.requests.filter(
        (req) => req.method === 'GET' && req.pathname.startsWith(`/repos/${REPO}/releases/assets/`),
      );
      // 300 bytes at 64-byte chunks = 5 chunks + manifest.
      assert.equal(assetGets.length, 6);
      for (const getReq of assetGets) {
        assert.equal(getReq.headers.accept, 'application/octet-stream');
        assert.equal(getReq.headers.authorization, `Bearer ${TEST_TOKEN}`);
      }
      assert.equal(fake.state.signedRequests.length, 6);
      for (const signedReq of fake.state.signedRequests) {
        assert.equal(signedReq.headers.authorization, undefined);
      }
    });
  });

  it('round-trips an empty file as a single chunk', async () => {
    await withOffloadEnv({ data: Buffer.alloc(0), chunkBytes: 64 }, async ({ fake, ctx, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      assert.equal(entry.offload.chunkCount, 1);
      assert.equal(entry.offload.totalBytes, 0);
      assert.equal(entry.offload.progress, 1);
      assert.equal(fake.state.uploads.length, 2);
      assert.equal(fake.state.uploads[0].name, 'chunk-0000.enc');
      assert.equal(fake.state.uploads[0].receivedLength, 43);
      assert.equal(fake.state.uploads[1].name, 'manifest.enc');

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const restored = await waitForEntry(ctx.baseUrl, id, (item) => item.offload === null);
      assert.equal(restored.sizeBytes, 0);
      const file = ctx.cache.resolveEntryFile(restored);
      assert.ok(fs.existsSync(file));
      assert.equal(fs.statSync(file).size, 0);
    });
  });

  it('handles a multi-chunk file with chunk order preserved', async () => {
    const data = crypto.randomBytes(5000);
    await withOffloadEnv({ data, chunkBytes: 512 }, async ({ fake, ctx, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const names = fake.state.uploads.map((upload) => upload.name);
      assert.equal(names.length, 11);
      assert.deepEqual(names.slice(0, 10), Array.from({ length: 10 }, (_, index) => chunkAssetName(index)));
      assert.equal(names[10], 'manifest.enc');

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload === null && item.sizeBytes === data.length);
      const file = ctx.cache.resolveEntryFile(entry);
      assert.equal(sha256Hex(fs.readFileSync(file)), sha256Hex(data));
    });
  });
});

describe('github offload cache maintenance, persistence, and deletion', () => {
  it('excludes offloaded entries from usedBytes, eviction, maintenance pruning, and purge', async () => {
    const dataA = crypto.randomBytes(150);
    const dataB = crypto.randomBytes(90);
    const dataC = crypto.randomBytes(70);
    await withOffloadEnv({
      entries: [
        { filename: 'a.mkv', data: dataA, lastAccessedAt: 1 },
        { filename: 'b.mkv', data: dataB, lastAccessedAt: 2 },
        { filename: 'c.mkv', data: dataC, lastAccessedAt: 3 },
      ],
      chunkBytes: 64,
      configOverrides: {
        CACHE_AUTO_EVICT: '1',
        CACHE_CAP_BYTES: '200',
        CACHE_CAP_FORCE: '1',
      },
    }, async ({ ctx, cacheDir, ids }) => {
      const [idA, idB, idC] = ids;
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: idA } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, idA, (item) => item.offload?.state === 'offloaded');
      assert.equal(ctx.cache.getUsedBytes(), dataB.length + dataC.length);

      // Eviction skips the offloaded entry and removes a local one instead.
      const evicted = ctx.cache.enforceCap({ incomingBytes: 60 });
      assert.ok(evicted.evicted.some((item) => item.id === idB));
      assert.ok(!evicted.evicted.some((item) => item.id === idA));
      assert.ok(ctx.cache.getEntry(idA));
      assert.equal(ctx.cache.getEntry(idA).offload.state, 'offloaded');
      assert.equal(ctx.cache.getEntry(idB), null);
      assert.ok(ctx.cache.getEntry(idC));

      // Purge skips the offloaded entry too.
      res = await api(ctx.baseUrl, '/api/cache/purge', { method: 'POST', body: {} });
      assert.equal(res.status, 200);
      assert.ok(!res.json.removed.includes(idA));
      assert.ok(res.json.removed.includes(idC));
      assert.ok(ctx.cache.getEntry(idA));
      assert.equal(ctx.cache.getEntry(idC), null);
      assert.equal(ctx.cache.getUsedBytes(), 0);
      assert.equal(fs.existsSync(path.join(cacheDir, idA, 'a.mkv')), false);
    });
  });

  it('keeps offloaded entries through restart and restores after restart', async () => {
    const data = crypto.randomBytes(220);
    const fake = await startFakeGitHub();
    const { cacheDir, ids } = setupCacheDir([{ filename: 'movie.mkv', data }]);
    const id = ids[0];
    const config = makeOffloadConfig(cacheDir, fake, { GITHUB_OFFLOAD_CHUNK_BYTES: '64' });
    let ctx = await startApp(config);
    try {
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const offloaded = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const releaseTag = offloaded.offload.releaseTag;
      await stopApp(ctx);

      // Simulate a maintenance sweep on a fresh app with aggressive auto-evict.
      const restartConfig = makeOffloadConfig(cacheDir, fake, {
        GITHUB_OFFLOAD_CHUNK_BYTES: '64',
        CACHE_AUTO_EVICT: '1',
        CACHE_CAP_BYTES: '10',
        CACHE_CAP_FORCE: '1',
      });
      ctx = await startApp(restartConfig, { maintenanceIntervalMs: 25 });
      await sleep(80);
      const cacheRes = await api(ctx.baseUrl, '/api/cache');
      const entry = cacheRes.json.entries.find((item) => item.id === id);
      assert.ok(entry);
      assert.equal(entry.offload.state, 'offloaded');
      assert.equal(entry.offload.releaseTag, releaseTag);
      assert.equal(entry.sizeBytes, 0);
      assert.equal(cacheRes.json.usedBytes, 0);

      const jobRes = await api(ctx.baseUrl, `/api/jobs/${id}`);
      assert.equal(jobRes.status, 200);
      assert.equal(jobRes.json.job.status, 'ready');
      assert.equal(jobRes.json.job.offload.state, 'offloaded');
      assert.equal(jobRes.json.job.offload.releaseTag, releaseTag);

      const dlRes = await fetch(`${ctx.baseUrl}/dl/${id}`);
      assert.equal(dlRes.status, 200);
      assert.equal(sha256Hex(Buffer.from(await dlRes.arrayBuffer())), sha256Hex(data));

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const restored = await waitForEntry(ctx.baseUrl, id, (item) => item.offload === null && item.sizeBytes === data.length);
      assert.equal(restored.offload, null);
      const file = ctx.cache.resolveEntryFile(restored);
      assert.equal(sha256Hex(fs.readFileSync(file)), sha256Hex(data));
    } finally {
      await stopApp(ctx);
      await fake.close();
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('DELETE /api/cache/:id drops the offloaded record and best-effort deletes the remote release', async () => {
    const data = crypto.randomBytes(150);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      assert.match(entry.offload.releaseTag, /^offload-/);
      const releaseId = [...fake.state.releases.values()][0].id;

      res = await api(ctx.baseUrl, `/api/cache/${id}`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal((await api(ctx.baseUrl, '/api/cache')).json.entries.length, 0);
      assert.equal((await api(ctx.baseUrl, '/api/jobs')).json.jobs.length, 0);
      assert.deepEqual(fake.state.deletedReleaseIds, [releaseId]);
      assert.equal(fake.state.releases.has(releaseId), false);
    });
  });

  it('DELETE /api/jobs/:id drops the offloaded record and best-effort deletes the remote release', async () => {
    const data = crypto.randomBytes(150);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const releaseId = [...fake.state.releases.values()][0].id;

      res = await api(ctx.baseUrl, `/api/jobs/${id}`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(ctx.cache.getEntry(id), null);
      assert.equal(ctx.leecher.jobs.has(id), false);
      assert.deepEqual(fake.state.deletedReleaseIds, [releaseId]);
    });
  });
});

describe('github offload failure paths', () => {
  it('fails cleanly on GitHub 401 during release creation and allows retry', async () => {
    const data = crypto.randomBytes(120);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      fake.state.failCreate = { status: 401, message: 'Bad credentials' };
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'error');
      assert.match(entry.offload.error, /GitHub authentication failed \(401\)/);
      assert.match(entry.offload.error, /GITHUB_OFFLOAD_TOKEN/);
      assert.ok(!entry.offload.error.includes(TEST_TOKEN));
      assert.ok(!JSON.stringify(entry).includes(TEST_TOKEN));
      assert.equal(entry.offload.releaseTag, null);
      assert.equal(entry.offload.releaseUrl, null);
      assert.equal(entry.offload.progress, 0);
      assert.ok(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')));
      assert.equal(fake.state.uploads.length, 0);
      assert.equal(fake.state.deletedReleaseIds.length, 0);

      fake.state.failCreate = null;
      res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const retried = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      assert.equal(retried.offload.error, null);
      assert.equal(retried.sizeBytes, 0);
    });
  });

  it('surfaces GitHub 422 validation errors and keeps the local file', async () => {
    const data = crypto.randomBytes(100);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      fake.state.failCreate = { status: 422, message: 'Validation Failed: tag_name already exists' };
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'error');
      assert.match(entry.offload.error, /GitHub rejected the request \(422\)/);
      assert.match(entry.offload.error, /tag_name already exists/);
      assert.ok(!entry.offload.error.includes(TEST_TOKEN));
      assert.ok(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')));
      assert.equal(ctx.cache.getUsedBytes(), data.length);
    });
  });

  it('deletes the partial release and keeps the local file when an asset upload fails', async () => {
    const data = crypto.randomBytes(200);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      fake.state.failUploadByName.set('chunk-0001.enc', { status: 500, message: 'Server error' });
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'error');
      assert.match(entry.offload.error, /GitHub request failed \(500\)/);
      assert.ok(!entry.offload.error.includes(TEST_TOKEN));
      assert.ok(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')));
      assert.equal(entry.offload.releaseTag, null);
      assert.equal(fake.state.releases.size, 0);
      assert.equal(fake.state.deletedReleaseIds.length, 1);
      assert.equal(fake.state.uploads.some((upload) => upload.name === 'manifest.enc'), false);
    });
  });

  it('fails when GitHub reports a stored asset size that does not match', async () => {
    const data = crypto.randomBytes(150);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      fake.state.assetSizeOverride = ({ assetName, actualSize }) => (
        assetName === 'chunk-0001.enc' ? actualSize + 1 : actualSize
      );
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const entry = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'error');
      assert.match(entry.offload.error, /GitHub stored chunk-0001\.enc with size \d+, expected 107/);
      assert.ok(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')));
      assert.equal(fake.state.releases.size, 0);
      assert.equal(fake.state.deletedReleaseIds.length, 1);
    });
  });

  it('detects tampered ciphertext on restore, keeps the remote record, and succeeds after repair', async () => {
    const data = crypto.randomBytes(200);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const offloaded = await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const release = [...fake.state.releases.values()][0];
      const chunkAsset = release.assets.find((asset) => asset.name === 'chunk-0001.enc');
      const original = Buffer.from(chunkAsset.data);
      fake.state.tamperByName.set('chunk-0001.enc', (buffer) => {
        const copy = Buffer.from(buffer);
        copy[copy.length - 20] ^= 0xff;
        return copy;
      });

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const failed = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload?.state === 'offloaded' && typeof item.offload.error === 'string',
        { label: 'restore failure' },
      );
      assert.match(failed.offload.error, /checksum mismatch|failed to decrypt/);
      assert.equal(failed.offload.releaseTag, offloaded.offload.releaseTag);
      assert.equal(failed.sizeBytes, 0);
      assert.equal(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')), false);
      assert.equal(fs.existsSync(path.join(cacheDir, id, 'restore.part')), false);
      assert.ok(fake.state.releases.has(release.id));

      fake.state.tamperByName.delete('chunk-0001.enc');
      chunkAsset.data = original;
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const restored = await waitForEntry(ctx.baseUrl, id, (item) => item.offload === null && item.sizeBytes === data.length);
      assert.equal(sha256Hex(fs.readFileSync(ctx.cache.resolveEntryFile(restored))), sha256Hex(data));
    });
  });

  it('fails restore with a wrong passphrase and keeps the offloaded record', async () => {
    const data = crypto.randomBytes(150);
    const fake = await startFakeGitHub();
    const { cacheDir, ids } = setupCacheDir([{ filename: 'movie.mkv', data }]);
    const id = ids[0];
    let ctx = await startApp(makeOffloadConfig(cacheDir, fake, { GITHUB_OFFLOAD_CHUNK_BYTES: '64' }));
    try {
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      await stopApp(ctx);

      const wrongConfig = makeOffloadConfig(cacheDir, fake, {
        GITHUB_OFFLOAD_CHUNK_BYTES: '64',
        GITHUB_OFFLOAD_PASSPHRASE: 'definitely-the-wrong-passphrase',
      });
      ctx = await startApp(wrongConfig);
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const failed = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload?.state === 'offloaded' && typeof item.offload.error === 'string',
      );
      assert.match(failed.offload.error, /Failed to decrypt manifest/);
      assert.ok(!failed.offload.error.includes('definitely-the-wrong-passphrase'));
      assert.equal(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')), false);
      assert.equal(fs.existsSync(path.join(cacheDir, id, 'restore.part')), false);
    } finally {
      await stopApp(ctx);
      await fake.close();
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('fails restore when the remote release or asset metadata is missing or mismatched', async () => {
    const data = crypto.randomBytes(150);
    await withOffloadEnv({ data, chunkBytes: 64 }, async ({ fake, ctx, cacheDir, ids }) => {
      const id = ids[0];
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, id, (item) => item.offload?.state === 'offloaded');
      const release = [...fake.state.releases.values()][0];
      const chunkAsset = release.assets.find((asset) => asset.name === 'chunk-0000.enc');
      const originalSize = chunkAsset.size;
      chunkAsset.size = originalSize + 5;

      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const sizeMismatch = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload?.state === 'offloaded' && typeof item.offload.error === 'string',
      );
      assert.match(sizeMismatch.offload.error, /does not match manifest/);

      chunkAsset.size = originalSize;
      chunkAsset.name = 'renamed.enc';
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const missingAsset = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload?.state === 'offloaded' && typeof item.offload.error === 'string' && /missing chunk-0000\.enc/.test(item.offload.error),
      );
      assert.match(missingAsset.offload.error, /Remote release is missing chunk-0000\.enc/);

      chunkAsset.name = 'chunk-0000.enc';
      fake.state.releases.delete(release.id);
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id } });
      assert.equal(res.status, 202);
      const missingRelease = await waitForEntry(
        ctx.baseUrl,
        id,
        (item) => item.offload?.state === 'offloaded' && /was not found on GitHub/.test(item.offload?.error || ''),
      );
      assert.match(missingRelease.offload.error, /was not found on GitHub/);
      assert.ok(fs.existsSync(path.join(cacheDir, id, 'movie.mkv')) === false);
    });
  });
});

describe('github offload API validation and queueing', () => {
  it('returns 400 when not configured and 400/404 for invalid or unknown ids', async () => {
    const { cacheDir, ids } = setupCacheDir([{ filename: 'movie.mkv', data: Buffer.from('hello') }]);
    const fake = await startFakeGitHub();
    const unconfiguredConfig = loadConfig({
      CACHE_DIR: cacheDir,
      HOST: '127.0.0.1',
      ACCESS_TOKEN: '',
      GITHUB_OFFLOAD_API_URL: fake.apiUrl,
      GITHUB_OFFLOAD_UPLOADS_URL: fake.uploadsUrl,
    }, { skipDotEnv: true });
    const ctx = await startApp(unconfiguredConfig);
    try {
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: ids[0] } });
      assert.equal(res.status, 400);
      assert.match(res.json.error, /Missing environment variable/);
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id: ids[0] } });
      assert.equal(res.status, 400);
      res = await api(ctx.baseUrl, '/api/github/offload-all', { method: 'POST', body: {} });
      assert.equal(res.status, 400);
    } finally {
      await stopApp(ctx);
      await fake.close();
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }

    await withOffloadEnv({ data: Buffer.from('hello'), chunkBytes: 64 }, async ({ ctx: ctx2, ids: ids2 }) => {
      let res = await api(ctx2.baseUrl, '/api/github/offload', { method: 'POST', body: { id: 'not a valid id!' } });
      assert.equal(res.status, 400);
      res = await api(ctx2.baseUrl, '/api/github/restore', { method: 'POST', body: { id: 'not a valid id!' } });
      assert.equal(res.status, 400);
      res = await api(ctx2.baseUrl, '/api/github/offload', { method: 'POST', body: { id: directJobIdFor('https://example.com/unknown') } });
      assert.equal(res.status, 404);
      res = await api(ctx2.baseUrl, '/api/github/restore', { method: 'POST', body: { id: directJobIdFor('https://example.com/unknown') } });
      assert.equal(res.status, 404);
      res = await api(ctx2.baseUrl, '/api/github/restore', { method: 'POST', body: { id: ids2[0] } });
      assert.equal(res.status, 409);
      assert.match(res.json.error, /not stored on GitHub/);
    });
  });

  it('returns 409 for non-ready jobs, duplicate offloads, and active restores', async () => {
    const data = crypto.randomBytes(150);
    await withOffloadEnv({
      entries: [
        { filename: 'movie.mkv', data, lastAccessedAt: 2 },
        { filename: 'partial.mkv', data: Buffer.from('partial'), status: 'partial', lastAccessedAt: 1 },
      ],
      chunkBytes: 64,
    }, async ({ fake, ctx, ids }) => {
      const [readyId, partialId] = ids;
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: partialId } });
      assert.equal(res.status, 409);
      assert.match(res.json.error, /not ready/);

      const gate = makeGate('chunk-0000.enc');
      fake.state.uploadGate = gate;
      res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: readyId } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, readyId, (item) => item.offload?.state === 'uploading');
      res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: readyId } });
      assert.equal(res.status, 409);
      assert.match(res.json.error, /already queued/);
      res = await api(ctx.baseUrl, '/api/github/restore', { method: 'POST', body: { id: readyId } });
      assert.equal(res.status, 409);

      gate.release();
      fake.state.uploadGate = null;
      await waitForEntry(ctx.baseUrl, readyId, (item) => item.offload?.state === 'offloaded');
      res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: readyId } });
      assert.equal(res.status, 409);
      assert.match(res.json.error, /already offloaded/);

      // Same-origin guard rejects cross-origin POSTs.
      res = await api(ctx.baseUrl, '/api/github/offload', {
        method: 'POST',
        body: { id: readyId },
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(res.status, 403);
    });
  });

  it('queues every ready local entry with offload-all and skips offloaded entries', async () => {
    const dataA = crypto.randomBytes(120);
    const dataB = crypto.randomBytes(140);
    const dataC = crypto.randomBytes(100);
    await withOffloadEnv({
      entries: [
        { filename: 'a.mkv', data: dataA, lastAccessedAt: 3 },
        { filename: 'b.mkv', data: dataB, lastAccessedAt: 2 },
        { filename: 'c.mkv', data: dataC, lastAccessedAt: 1 },
      ],
      chunkBytes: 64,
    }, async ({ ctx, ids }) => {
      const [idA, idB, idC] = ids;
      let res = await api(ctx.baseUrl, '/api/github/offload', { method: 'POST', body: { id: idA } });
      assert.equal(res.status, 202);
      await waitForEntry(ctx.baseUrl, idA, (item) => item.offload?.state === 'offloaded');

      res = await api(ctx.baseUrl, '/api/github/offload-all', { method: 'POST', body: {} });
      assert.equal(res.status, 202);
      assert.equal(res.json.ok, true);
      assert.deepEqual(new Set(res.json.queued), new Set([idB, idC]));
      await waitForEntry(ctx.baseUrl, idB, (item) => item.offload?.state === 'offloaded');
      await waitForEntry(ctx.baseUrl, idC, (item) => item.offload?.state === 'offloaded');

      res = await api(ctx.baseUrl, '/api/github/offload-all', { method: 'POST', body: {} });
      assert.equal(res.status, 202);
      assert.deepEqual(res.json.queued, []);
      assert.equal(ctx.cache.getUsedBytes(), 0);
    });
  });
});
