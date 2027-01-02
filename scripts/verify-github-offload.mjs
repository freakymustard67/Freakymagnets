#!/usr/bin/env node
/**
 * End-to-end verification for GitHub offload against a fake GitHub API.
 *
 * Boots the real server (node server/index.js) with GITHUB_OFFLOAD_API_URL and
 * GITHUB_OFFLOAD_UPLOADS_URL pointed at a local fake GitHub server, seeds a
 * cache directory with completed files, and exercises:
 *   - status / auth / validation endpoints
 *   - multi-chunk encrypted offload (release + asset request shape, chunk order,
 *     headers, independent decryption of every uploaded asset, manifest last)
 *   - local file deletion, cache accounting, /dl 409 OFFLOADED, SSE snapshots
 *   - restart persistence of offloaded entries
 *   - restore round-trip (sha256 match, redirect without Authorization header)
 *   - failure paths: GitHub 401/422, mid-upload 500, asset size mismatch,
 *     manifest upload failure, tampered chunk/manifest on restore
 *   - offload-all, purge skip, delete offloaded entry -> remote release delete
 *   - unconfigured server behavior and secret redaction in logs/responses
 *
 * Usage: node scripts/verify-github-offload.mjs
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ACCESS_TOKEN = 'e2e-access-token-7f3a9c1d';
const OFFLOAD_TOKEN = 'fake-offload-token-e2e-not-a-real-credential-0001';
const PASSPHRASE = 'e2e-passphrase-correct-horse-battery-staple';
const STORAGE_REPO = 'freakymustard67/private-offload-store';
const CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 2147483648 - 1024;
const DEFAULT_CHUNK_BYTES = 2000000000;
const FAKE_API_VERSION = '2022-11-28';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeBytes(size, seed) {
  const out = Buffer.allocUnsafe(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

function entryId(label) {
  return `d-${sha256hex(Buffer.from(label)).slice(0, 40)}`;
}

function expect(condition, message, details) {
  if (!condition) {
    const suffix = details === undefined
      ? ''
      : `\n  details: ${typeof details === 'string' ? details : JSON.stringify(details, null, 2)}`;
    throw new Error(`${message}${suffix}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
    });
    req.on('end', () => resolve(Buffer.concat(chunks, total)));
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

class FakeGitHub {
  constructor({ token, repo }) {
    this.token = token;
    this.repo = repo;
    this.releases = new Map();
    this.assets = new Map();
    this.tags = new Map();
    this.deletedReleases = [];
    this.requests = [];
    this.downloads = [];
    this.signedTokens = new Map();
    this.nextReleaseId = 1001;
    this.nextAssetId = 5001;
    this.nextSignedSeq = 1;
    this.activeUploads = 0;
    this.maxConcurrentUploads = 0;
    this.inject = {
      releaseCreate: null,
      assetUpload: null,
      assetReportedSizeDelta: null,
      releaseDelete: null,
      assetGet: null,
      tamperDownload: null,
      uploadDelayMs: 0,
      downloadDelayMs: 0,
    };
    this.apiServer = null;
    this.downloadsServer = null;
    this.apiBase = '';
    this.downloadsBase = '';
  }

  async start() {
    this.downloadsServer = http.createServer((req, res) => {
      this._handleDownload(req, res).catch((err) => {
        sendJson(res, 500, { message: err?.message || 'download handler error' });
      });
    });
    const downloadsPort = await listen(this.downloadsServer);
    this.downloadsBase = `http://127.0.0.1:${downloadsPort}`;

    this.apiServer = http.createServer((req, res) => {
      this._handleApi(req, res).catch((err) => {
        sendJson(res, 500, { message: err?.message || 'api handler error' });
      });
    });
    const apiPort = await listen(this.apiServer);
    this.apiBase = `http://127.0.0.1:${apiPort}`;
  }

  async stop() {
    for (const server of [this.apiServer, this.downloadsServer]) {
      if (!server) continue;
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  }

  _record(req, url, body) {
    const record = {
      seq: this.requests.length + 1,
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: { ...req.headers },
      bodySize: body ? body.length : 0,
      bodySha256: body && body.length ? sha256hex(body) : null,
    };
    this.requests.push(record);
    return record;
  }

  releaseByTag(tag) {
    const id = this.tags.get(tag);
    return id ? this.releases.get(id) : null;
  }

  releaseForFileId(fileId) {
    for (const release of this.releases.values()) {
      let parsed;
      try {
        parsed = JSON.parse(release.body || '{}');
      } catch {
        parsed = null;
      }
      if (parsed && parsed.id === fileId) return release;
    }
    return null;
  }

  assetsForRelease(releaseId) {
    const release = this.releases.get(releaseId);
    if (!release) return [];
    return release.assets.map((assetId) => this.assets.get(assetId)).filter(Boolean);
  }

  assetByName(releaseId, name) {
    return this.assetsForRelease(releaseId).find((asset) => asset.name === name) || null;
  }

  _assetJson(asset) {
    const release = this.releases.get(asset.releaseId);
    return {
      url: `${this.apiBase}/repos/${this.repo}/releases/assets/${asset.id}`,
      id: asset.id,
      node_id: `RA_${asset.id}`,
      name: asset.name,
      label: null,
      content_type: 'application/octet-stream',
      state: 'uploaded',
      size: asset.reportedSize ?? asset.bytes.length,
      digest: `sha256:${sha256hex(asset.bytes)}`,
      download_count: 0,
      created_at: asset.createdAt,
      updated_at: asset.createdAt,
      browser_download_url: `${this.apiBase}/${this.repo}/releases/download/${encodeURIComponent(release.tag_name)}/${encodeURIComponent(asset.name)}`,
    };
  }

  _releaseJson(release) {
    return {
      url: `${this.apiBase}/repos/${this.repo}/releases/${release.id}`,
      html_url: `${this.apiBase}/${this.repo}/releases/tag/${encodeURIComponent(release.tag_name)}`,
      assets_url: `${this.apiBase}/repos/${this.repo}/releases/${release.id}/assets`,
      upload_url: `${this.apiBase}/repos/${this.repo}/releases/${release.id}/assets{?name,label}`,
      id: release.id,
      node_id: `RE_${release.id}`,
      tag_name: release.tag_name,
      target_commitish: release.target_commitish || 'main',
      name: release.name,
      body: release.body,
      draft: false,
      prerelease: false,
      created_at: release.created_at,
      published_at: release.created_at,
      assets: release.assets.map((assetId) => this._assetJson(this.assets.get(assetId))).filter(Boolean),
    };
  }

  _matchInjection(injection, { name, releaseId, uploadIndex }) {
    if (!injection) return false;
    if (injection.releaseId !== undefined && injection.releaseId !== releaseId) return false;
    if (injection.name !== undefined && injection.name !== '*' && injection.name !== name) return false;
    if (injection.uploadIndex !== undefined && injection.uploadIndex !== uploadIndex) return false;
    if (injection.remaining !== undefined && injection.remaining <= 0) return false;
    return true;
  }

  async _handleApi(req, res) {
    const url = new URL(req.url, this.apiBase || 'http://127.0.0.1');
    const hasBody = req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT';
    const body = hasBody ? await readBody(req) : Buffer.alloc(0);
    const record = this._record(req, url, body);

    const respond = (status, payload) => {
      record.responseStatus = status;
      if (payload === undefined) {
        res.writeHead(status, { 'Content-Length': '0' });
        res.end();
      } else {
        sendJson(res, status, payload);
      }
    };

    const auth = String(req.headers.authorization || '');
    if (auth !== `Bearer ${this.token}`) {
      respond(401, { message: 'Bad credentials', documentation_url: 'https://docs.github.com/rest' });
      return;
    }

    const segments = url.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && segments[0] === 'user' && req.method === 'GET') {
      respond(200, { login: 'fake-e2e-user' });
      return;
    }
    if (segments[0] !== 'repos' || segments.length < 3) {
      respond(404, { message: 'Not Found' });
      return;
    }
    const repoFull = `${segments[1]}/${segments[2]}`;
    if (repoFull !== this.repo) {
      respond(404, { message: 'Not Found' });
      return;
    }
    const rest = segments.slice(3);

    if (rest.length === 0 && req.method === 'GET') {
      respond(200, {
        full_name: this.repo,
        private: true,
        permissions: { admin: false, push: true, pull: true },
      });
      return;
    }

    if (rest[0] !== 'releases') {
      respond(404, { message: 'Not Found' });
      return;
    }

    // GET /repos/:repo/releases
    if (rest.length === 1 && req.method === 'GET') {
      const releases = [...this.releases.values()].sort((a, b) => b.id - a.id).map((r) => this._releaseJson(r));
      respond(200, releases);
      return;
    }

    // POST /repos/:repo/releases
    if (rest.length === 1 && req.method === 'POST') {
      const injection = this.inject.releaseCreate;
      if (this._matchInjection(injection, { name: '*', releaseId: undefined, uploadIndex: undefined })) {
        if (injection.remaining !== undefined) injection.remaining -= 1;
        respond(injection.status, injection.body ?? { message: 'Injected release create failure' });
        return;
      }
      let payload;
      try {
        payload = JSON.parse(body.toString('utf8'));
      } catch {
        respond(400, { message: 'Problems parsing JSON' });
        return;
      }
      if (!payload || typeof payload.tag_name !== 'string') {
        respond(422, { message: 'Validation Failed', errors: [{ resource: 'Release', code: 'missing_field', field: 'tag_name' }] });
        return;
      }
      if (this.tags.has(payload.tag_name)) {
        respond(422, { message: 'Validation Failed', errors: [{ resource: 'Release', code: 'already_exists', field: 'tag_name' }] });
        return;
      }
      const id = this.nextReleaseId;
      this.nextReleaseId += 1;
      const nowIso = new Date().toISOString();
      const release = {
        id,
        tag_name: payload.tag_name,
        name: typeof payload.name === 'string' ? payload.name : payload.tag_name,
        body: typeof payload.body === 'string' ? payload.body : '',
        target_commitish: payload.target_commitish || 'main',
        created_at: nowIso,
        assets: [],
        requestSeq: record.seq,
      };
      this.releases.set(id, release);
      this.tags.set(release.tag_name, id);
      respond(201, this._releaseJson(release));
      return;
    }

    // GET /repos/:repo/releases/tags/:tag
    if (rest[0] === 'releases' && rest[1] === 'tags' && rest.length === 3 && req.method === 'GET') {
      const release = this.releaseByTag(decodeURIComponent(rest[2]));
      if (!release) {
        respond(404, { message: 'Not Found' });
        return;
      }
      respond(200, this._releaseJson(release));
      return;
    }

    // GET /repos/:repo/releases/download/:tag/:name
    if (rest[0] === 'releases' && rest[1] === 'download' && rest.length === 4 && req.method === 'GET') {
      const release = this.releaseByTag(decodeURIComponent(rest[2]));
      const asset = release ? this.assetByName(release.id, decodeURIComponent(rest[3])) : null;
      if (!asset) {
        respond(404, { message: 'Not Found' });
        return;
      }
      const token = `signed-${asset.id}-${this.nextSignedSeq}`;
      this.nextSignedSeq += 1;
      this.signedTokens.set(token, asset.id);
      record.responseStatus = 302;
      res.writeHead(302, {
        Location: `${this.downloadsBase}/signed/${token}/${encodeURIComponent(asset.name)}`,
        'Content-Length': '0',
      });
      res.end();
      return;
    }

    // /repos/:repo/releases/assets/:assetId
    if (rest[0] === 'releases' && rest[1] === 'assets' && rest.length === 3) {
      const assetId = Number(rest[2]);
      const asset = this.assets.get(assetId);
      if (!asset) {
        respond(404, { message: 'Not Found' });
        return;
      }
      if (req.method === 'GET') {
        const injection = this.inject.assetGet;
        if (this._matchInjection(injection, { name: asset.name, releaseId: asset.releaseId, uploadIndex: undefined })) {
          if (injection.remaining !== undefined) injection.remaining -= 1;
          respond(injection.status, injection.body ?? { message: 'Injected asset GET failure' });
          return;
        }
        const accept = String(req.headers.accept || '');
        if (accept.includes('application/octet-stream')) {
          const token = `signed-${asset.id}-${this.nextSignedSeq}`;
          this.nextSignedSeq += 1;
          this.signedTokens.set(token, asset.id);
          record.responseStatus = 302;
          res.writeHead(302, {
            Location: `${this.downloadsBase}/signed/${token}/${encodeURIComponent(asset.name)}`,
            'Content-Length': '0',
          });
          res.end();
          return;
        }
        respond(200, this._assetJson(asset));
        return;
      }
      if (req.method === 'DELETE') {
        const release = this.releases.get(asset.releaseId);
        if (release) release.assets = release.assets.filter((id) => id !== assetId);
        this.assets.delete(assetId);
        respond(204);
        return;
      }
    }

    // /repos/:repo/releases/:id
    if (/^\d+$/.test(rest[1] || '')) {
      const releaseId = Number(rest[1]);
      const release = this.releases.get(releaseId);
      if (!release) {
        respond(404, { message: 'Not Found' });
        return;
      }
      if (rest.length === 2 && req.method === 'GET') {
        respond(200, this._releaseJson(release));
        return;
      }
      if (rest.length === 2 && req.method === 'DELETE') {
        const injection = this.inject.releaseDelete;
        if (this._matchInjection(injection, { name: '*', releaseId, uploadIndex: undefined })) {
          if (injection.remaining !== undefined) injection.remaining -= 1;
          respond(injection.status, injection.body ?? { message: 'Injected release delete failure' });
          return;
        }
        this.deletedReleases.push({
          id: releaseId,
          tag_name: release.tag_name,
          body: release.body,
          requestSeq: record.seq,
          responseStatus: 204,
        });
        for (const assetId of release.assets) this.assets.delete(assetId);
        this.releases.delete(releaseId);
        this.tags.delete(release.tag_name);
        respond(204);
        return;
      }
      if (rest.length === 3 && rest[2] === 'assets') {
        if (req.method === 'GET') {
          const list = this.assetsForRelease(releaseId).map((asset) => this._assetJson(asset));
          respond(200, list);
          return;
        }
        if (req.method === 'POST') {
          await this._handleAssetUpload(req, res, url, record, release, respond, body);
          return;
        }
      }
    }

    respond(404, { message: 'Not Found' });
  }

  async _handleAssetUpload(req, res, url, record, release, respond, body) {
    const name = url.searchParams.get('name') || '';
    const uploadIndex = this.requests.filter((r) => r.method === 'POST' && /\/releases\/\d+\/assets$/.test(r.path)).length - 1;
    record.uploadName = name;
    record.releaseId = release.id;

    this.activeUploads += 1;
    this.maxConcurrentUploads = Math.max(this.maxConcurrentUploads, this.activeUploads);
    res.once('finish', () => {
      this.activeUploads = Math.max(0, this.activeUploads - 1);
    });
    res.once('close', () => {
      if (!res.writableFinished) this.activeUploads = Math.max(0, this.activeUploads - 1);
    });

    try {
      if (!name) {
        respond(422, { message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'missing_field', field: 'name' }] });
        return;
      }
      const injection = this.inject.assetUpload;
      if (this._matchInjection(injection, { name, releaseId: release.id, uploadIndex })) {
        if (injection.remaining !== undefined) injection.remaining -= 1;
        record.injectedFailure = true;
        respond(injection.status, injection.body ?? { message: 'Injected asset upload failure' });
        return;
      }
      if (this.assetByName(release.id, name)) {
        respond(422, { message: 'Validation Failed', errors: [{ resource: 'ReleaseAsset', code: 'already_exists', field: 'name' }] });
        return;
      }
      if (this.inject.uploadDelayMs > 0) await sleep(this.inject.uploadDelayMs);

      const asset = {
        id: this.nextAssetId,
        releaseId: release.id,
        name,
        bytes: body,
        contentType: req.headers['content-type'] || '',
        createdAt: new Date().toISOString(),
        reportedSize: null,
      };
      this.nextAssetId += 1;
      const deltaInjection = this.inject.assetReportedSizeDelta;
      if (this._matchInjection(deltaInjection, { name, releaseId: release.id, uploadIndex })) {
        if (deltaInjection.remaining !== undefined) deltaInjection.remaining -= 1;
        asset.reportedSize = asset.bytes.length + (deltaInjection.delta ?? 0);
      }
      this.assets.set(asset.id, asset);
      release.assets.push(asset.id);
      respond(201, this._assetJson(asset));
    } catch (err) {
      respond(500, { message: err?.message || 'asset upload handler error' });
    }
  }

  async _handleDownload(req, res) {
    const url = new URL(req.url, this.downloadsBase || 'http://127.0.0.1');
    const record = {
      seq: this.downloads.length + 1,
      method: req.method,
      path: url.pathname,
      authorization: req.headers.authorization ?? null,
      accept: req.headers.accept ?? null,
      headers: { ...req.headers },
    };
    this.downloads.push(record);

    const segments = url.pathname.split('/').filter(Boolean);
    if (segments[0] !== 'signed' || segments.length !== 3) {
      sendJson(res, 404, { message: 'Not Found' });
      return;
    }
    const assetId = this.signedTokens.get(segments[1]);
    const asset = assetId ? this.assets.get(assetId) : null;
    if (!asset) {
      sendJson(res, 404, { message: 'Not Found' });
      return;
    }
    record.name = asset.name;
    record.assetId = asset.id;
    record.releaseId = asset.releaseId;

    let bytes = asset.bytes;
    const tamper = this.inject.tamperDownload;
    if (tamper && (tamper.assetId !== undefined ? tamper.assetId === asset.id : tamper.name === asset.name)
      && (tamper.remaining === undefined || tamper.remaining > 0)) {
      if (tamper.remaining !== undefined) tamper.remaining -= 1;
      if (tamper.mode === 'truncate') {
        bytes = bytes.subarray(0, Math.max(0, bytes.length - 5));
      } else {
        const copy = Buffer.from(bytes);
        const offset = tamper.offset ?? Math.max(30, Math.floor(copy.length / 2));
        copy[offset] ^= 0x01;
        bytes = copy;
      }
      record.tampered = true;
    }

    if (this.inject.downloadDelayMs > 0) await sleep(this.inject.downloadDelayMs);

    record.bytesServed = bytes.length;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.length,
      'Accept-Ranges': 'bytes',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(bytes);
  }
}

function seedCache(cacheDir, specs) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const now = Date.now();
  const entries = [];
  for (const spec of specs) {
    const dir = path.join(cacheDir, spec.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, spec.filename), spec.bytes);
    entries.push({
      id: spec.id,
      kind: 'direct',
      sourceUrl: `https://example.invalid/${spec.filename}`,
      infoHash: '',
      fileIdx: null,
      dirName: spec.id,
      relativeFilePath: spec.filename,
      filename: spec.filename,
      title: spec.filename,
      poster: '',
      type: 'movie',
      imdbId: '',
      season: null,
      episode: null,
      sizeBytes: spec.bytes.length,
      status: spec.status || 'ready',
      error: spec.error || null,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: now,
    });
  }
  fs.writeFileSync(path.join(cacheDir, 'cache-meta.json'), JSON.stringify({ version: 1, updatedAt: now, entries }, null, 2));
}

function serverEnv(extra) {
  return {
    PATH: process.env.PATH || '',
    HOME: process.env.HOME || os.homedir(),
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    ACCESS_TOKEN,
    CACHE_CAP_BYTES: String(64 * 1024 * 1024),
    CACHE_CAP_FORCE: '1',
    MIN_FREE_DISK_BYTES: '0',
    CACHE_AUTO_EVICT: '0',
    SSE_INTERVAL_MS: '150',
    RATE_LIMIT_API_PER_MIN: '10000',
    RATE_LIMIT_DL_PER_MIN: '10000',
    RATE_LIMIT_LEECH_PER_MIN: '1000',
    RATE_LIMIT_SSE_PER_MIN: '1000',
    RATE_LIMIT_HEALTH_PER_MIN: '10000',
    HDPLAY4U_ENABLED: '0',
    ...extra,
  };
}

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: REPO_ROOT,
    env: serverEnv({ PORT: String(port), ...env }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const append = (chunk) => {
    log += chunk.toString();
    if (log.length > 200000) log = log.slice(-100000);
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  let exitInfo = null;
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal };
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  let ready = false;
  while (Date.now() < deadline) {
    if (exitInfo) throw new Error(`server exited before becoming ready (${JSON.stringify(exitInfo)}):\n${log}`);
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // not up yet
    }
    await sleep(50);
  }
  if (!ready) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error(`server did not become ready in 15s:\n${log}`);
  }

  return {
    base,
    port,
    getLog: () => log,
    getExitInfo: () => exitInfo,
    async stop() {
      if (exitInfo) return;
      child.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(4000).then(() => false),
      ]);
      if (!exited) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        await new Promise((resolve) => child.once('exit', resolve));
      }
    },
  };
}

function createClient(base) {
  const responses = [];
  async function request(method, pathname, { body, headers = {}, auth = true } = {}) {
    const finalHeaders = { ...headers };
    if (auth) finalHeaders.Authorization = `Bearer ${ACCESS_TOKEN}`;
    let payload;
    if (body !== undefined) {
      finalHeaders['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${base}${pathname}`, {
      method,
      headers: finalHeaders,
      body: payload,
      redirect: 'manual',
    });
    const text = await res.text();
    responses.push({ method, pathname, status: res.status, text });
    let json;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }
  return { base, request, responses };
}

async function getCache(client) {
  const res = await client.request('GET', '/api/cache');
  expect(res.status === 200, `GET /api/cache expected 200, got ${res.status}`, res.text);
  return res.json;
}

async function getCacheEntry(client, id) {
  const stats = await getCache(client);
  return (stats.entries || []).find((entry) => entry.id === id) || null;
}

async function waitForOffloadState(client, id, predicate, { timeoutMs = 25000, label = 'offload state', observe } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const entry = await getCacheEntry(client, id);
    last = entry?.offload ?? null;
    if (observe) observe(entry, last);
    if (last && predicate(last)) return { entry, offload: last };
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${label} on ${id}; last offload=${JSON.stringify(last)}`);
}

async function waitForRestoreDone(client, id, { timeoutMs = 25000, observe, ignoreError = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const entry = await getCacheEntry(client, id);
    if (!entry) return { entry: null, offload: null };
    last = entry.offload ?? null;
    if (observe) observe(entry, last);
    if (!last) return { entry, offload: null };
    const failed = last.state === 'error'
      || (last.state === 'offloaded' && typeof last.error === 'string' && last.error.length > 0 && last.error !== ignoreError);
    if (failed) return { entry, offload: last };
    await sleep(40);
  }
  throw new Error(`timed out waiting for restore to finish on ${id}; last entry=${JSON.stringify(last)}`);
}

function expectRestoreFailure(offload, label) {
  expect(offload && typeof offload === 'object', `${label}: expected an offload object with error, got ${JSON.stringify(offload)}`);
  expect(offload.state === 'error' || offload.state === 'offloaded', `${label}: unexpected offload state ${offload.state}`, offload);
  expect(typeof offload.error === 'string' && offload.error.length > 0, `${label}: error message missing`, offload);
}

async function readSseSnapshot(base, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/events`, {
      headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      signal: controller.signal,
    });
    expect(res.status === 200, `GET /api/events expected 200, got ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const boundary = buffer.indexOf('\n\n');
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
        if (dataLine) {
          await reader.cancel().catch(() => {});
          return JSON.parse(dataLine.slice(6));
        }
      }
    }
    throw new Error(`SSE stream ended without a state frame: ${buffer.slice(0, 200)}`);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function parseChunkAsset(buf) {
  expect(buf.length >= 27 + 16, 'chunk asset too short', { length: buf.length });
  expect(buf.subarray(0, 6).toString('latin1') === 'FMOFF1', 'chunk magic is not FMOFF1', buf.subarray(0, 6).toString('latin1'));
  expect(buf[6] === 1, `chunk version expected 1, got ${buf[6]}`);
  const chunkIndex = buf.readUInt32BE(7);
  const chunkCount = buf.readUInt32BE(11);
  const iv = buf.subarray(15, 27);
  const ciphertext = buf.subarray(27, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  return { chunkIndex, chunkCount, iv, ciphertext, tag };
}

function parseManifestAsset(buf) {
  // FMMAN1 (6) | version 1 (1) | salt (16) | iv (12) | ciphertext | tag (16)
  expect(buf.length >= 6 + 1 + 16 + 12 + 16, 'manifest asset too short', { length: buf.length });
  expect(buf.subarray(0, 6).toString('latin1') === 'FMMAN1', 'manifest magic is not FMMAN1', buf.subarray(0, 6).toString('latin1'));
  expect(buf[6] === 1, `manifest version expected 1, got ${buf[6]}`);
  const salt = buf.subarray(7, 23);
  const iv = buf.subarray(23, 35);
  const ciphertext = buf.subarray(35, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  return { salt, iv, ciphertext, tag };
}

function decryptGcm({ key, iv, ciphertext, tag, aad }) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function auditCryptoWithSalt({ manifestEnv, chunkAssets, fileId, filename, originalBytes, passphrase, expectedChunkBytes }) {
  const salt = manifestEnv.salt;
  const key = crypto.scryptSync(passphrase, salt, 32);
  const manifestPlain = decryptGcm({
    key,
    iv: manifestEnv.iv,
    ciphertext: manifestEnv.ciphertext,
    tag: manifestEnv.tag,
    aad: `fm-offload:v1:${fileId}:manifest`,
  });
  const manifest = JSON.parse(manifestPlain.toString('utf8'));
  expect(manifest.v === 1, `manifest.v expected 1, got ${manifest.v}`);
  expect(manifest.id === fileId, `manifest.id expected ${fileId}, got ${manifest.id}`);
  expect(manifest.filename === filename, `manifest.filename expected ${filename}, got ${manifest.filename}`);
  expect(manifest.sizeBytes === originalBytes.length, `manifest.sizeBytes expected ${originalBytes.length}, got ${manifest.sizeBytes}`);
  expect(manifest.sha256 === sha256hex(originalBytes), 'manifest.sha256 does not match original file');
  expect(manifest.chunkBytes === expectedChunkBytes, `manifest.chunkBytes expected ${expectedChunkBytes}, got ${manifest.chunkBytes}`);
  expect(typeof manifest.createdAt === 'number' && manifest.createdAt > 0, 'manifest.createdAt missing');
  const saltBuf = Buffer.from(manifest.salt || '', 'base64');
  expect(saltBuf.length === 16, `manifest.salt expected 16 bytes, got ${saltBuf.length}`);
  expect(saltBuf.equals(salt), 'manifest.salt does not match manifest header salt');
  const expectedChunks = Math.max(1, Math.ceil(originalBytes.length / expectedChunkBytes));
  expect(Array.isArray(manifest.chunks) && manifest.chunks.length === expectedChunks, `manifest.chunks length expected ${expectedChunks}, got ${manifest.chunks?.length}`);

  const parts = [];
  for (let index = 0; index < expectedChunks; index += 1) {
    const name = `chunk-${String(index).padStart(4, '0')}.enc`;
    const chunkEntry = manifest.chunks[index];
    expect(chunkEntry.index === index, `manifest.chunks[${index}].index expected ${index}, got ${chunkEntry.index}`);
    expect(chunkEntry.name === name, `manifest.chunks[${index}].name expected ${name}, got ${chunkEntry.name}`);
    const asset = chunkAssets[index];
    expect(asset.name === name, `chunk asset order mismatch at ${index}`);
    expect(chunkEntry.sha256 === sha256hex(asset.bytes), `manifest.chunks[${index}].sha256 does not match uploaded ciphertext asset`);
    expect(chunkEntry.ciphertextBytes === asset.bytes.length, `manifest.chunks[${index}].ciphertextBytes expected ${asset.bytes.length}, got ${chunkEntry.ciphertextBytes}`);
    const expectedPlainBytes = index === expectedChunks - 1
      ? originalBytes.length - expectedChunkBytes * (expectedChunks - 1)
      : expectedChunkBytes;
    expect(chunkEntry.plaintextBytes === expectedPlainBytes, `manifest.chunks[${index}].plaintextBytes expected ${expectedPlainBytes}, got ${chunkEntry.plaintextBytes}`);

    const env = parseChunkAsset(asset.bytes);
    expect(env.chunkIndex === index, `chunk header index expected ${index}, got ${env.chunkIndex}`);
    expect(env.chunkCount === expectedChunks, `chunk header count expected ${expectedChunks}, got ${env.chunkCount}`);
    expect(env.ciphertext.length === expectedPlainBytes, `chunk ${index} ciphertext length expected ${expectedPlainBytes}, got ${env.ciphertext.length}`);
    expect(asset.bytes.length === expectedPlainBytes + 27 + 16, `chunk ${index} asset length expected ${expectedPlainBytes + 43}, got ${asset.bytes.length}`);
    const plain = decryptGcm({
      key,
      iv: env.iv,
      ciphertext: env.ciphertext,
      tag: env.tag,
      aad: `fm-offload:v1:${fileId}:${index}:${expectedChunks}`,
    });
    expect(plain.length === expectedPlainBytes, `chunk ${index} decrypted length expected ${expectedPlainBytes}, got ${plain.length}`);
    parts.push(plain);
  }
  const reassembled = Buffer.concat(parts);
  expect(reassembled.equals(originalBytes), 'independently decrypted chunks do not equal the original file');
  expect(sha256hex(reassembled) === sha256hex(originalBytes), 'independently decrypted sha256 mismatch');
  return manifest;
}

function assertUploadHeaders(record, { expectedContentLength, label }) {
  const headers = record.headers;
  expect(headers.authorization === `Bearer ${OFFLOAD_TOKEN}`, `${label}: Authorization header mismatch`, headers.authorization);
  expect(String(headers.accept || '').includes('application/vnd.github+json'), `${label}: Accept header missing application/vnd.github+json`, headers.accept);
  expect(headers['x-github-api-version'] === FAKE_API_VERSION, `${label}: X-GitHub-Api-Version expected ${FAKE_API_VERSION}, got ${headers['x-github-api-version']}`);
  expect(String(headers['content-type'] || '').startsWith('application/octet-stream'), `${label}: Content-Type expected application/octet-stream, got ${headers['content-type']}`);
  expect(Number(headers['content-length']) === expectedContentLength, `${label}: Content-Length expected ${expectedContentLength}, got ${headers['content-length']}`);
  expect(record.bodySize === expectedContentLength, `${label}: actual body bytes expected ${expectedContentLength}, got ${record.bodySize}`);
}

function assertApiHeaders(record, label) {
  const headers = record.headers;
  expect(headers.authorization === `Bearer ${OFFLOAD_TOKEN}`, `${label}: Authorization header mismatch`, headers.authorization);
  expect(String(headers.accept || '').includes('application/vnd.github+json'), `${label}: Accept header missing application/vnd.github+json`, headers.accept);
  expect(headers['x-github-api-version'] === FAKE_API_VERSION, `${label}: X-GitHub-Api-Version expected ${FAKE_API_VERSION}, got ${headers['x-github-api-version']}`);
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-offload-e2e-'));
  const cacheDir = path.join(tmpRoot, 'cache');
  const unconfiguredCacheDir = path.join(tmpRoot, 'cache-unconfigured');
  const fake = new FakeGitHub({ token: OFFLOAD_TOKEN, repo: STORAGE_REPO });
  let server = null;
  let unconfiguredServer = null;

  const A = { id: entryId('roundtrip-A'), filename: 'movie-roundtrip.mkv', bytes: makeBytes(3 * CHUNK_BYTES + 4321, 11) };
  const B = { id: entryId('single-chunk-B'), filename: 'movie-single.mp4', bytes: makeBytes(CHUNK_BYTES - 1000, 22) };
  const C = { id: entryId('tamper-chunk-C'), filename: 'movie-tamper-chunk.mp4', bytes: makeBytes(2 * CHUNK_BYTES + 123, 33) };
  const D = { id: entryId('tamper-manifest-D'), filename: 'movie-tamper-manifest.mp4', bytes: makeBytes(CHUNK_BYTES + 777, 44) };
  const E = { id: entryId('delete-remote-E'), filename: 'movie-delete.mp4', bytes: makeBytes(2 * CHUNK_BYTES + 55, 55) };
  const G1 = { id: entryId('fail-401-G1'), filename: 'fail-401.mp4', bytes: makeBytes(CHUNK_BYTES + 10, 61) };
  const G2 = { id: entryId('fail-422-G2'), filename: 'fail-422.mp4', bytes: makeBytes(CHUNK_BYTES + 20, 62) };
  const G3 = { id: entryId('fail-mid-upload-G3'), filename: 'fail-mid-upload.mp4', bytes: makeBytes(2 * CHUNK_BYTES + 30, 63) };
  const G4 = { id: entryId('fail-size-mismatch-G4'), filename: 'fail-size-mismatch.mp4', bytes: makeBytes(CHUNK_BYTES + 40, 64) };
  const G5 = { id: entryId('fail-manifest-G5'), filename: 'fail-manifest.mp4', bytes: makeBytes(CHUNK_BYTES + 50, 65) };
  const Z = { id: entryId('zero-byte-Z'), filename: 'empty.bin', bytes: Buffer.alloc(0) };
  const N = { id: entryId('not-ready-N'), filename: 'not-ready.mp4', bytes: makeBytes(1000, 77), status: 'error', error: 'Simulated failure' };

  const allEntries = [A, B, C, D, E, G1, G2, G3, G4, G5, Z, N];
  const filePathFor = (entry) => path.join(cacheDir, entry.id, entry.filename);
  const entryDirFiles = (entry) => {
    const dir = path.join(cacheDir, entry.id);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
  };

  seedCache(cacheDir, allEntries);
  seedCache(unconfiguredCacheDir, []);

  const results = [];
  const extraResponses = [];
  async function phase(name, fn) {
    const started = Date.now();
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`PASS  ${name} (${Date.now() - started} ms)`);
    } catch (err) {
      results.push({ name, ok: false, error: err });
      const lines = String(err?.stack || err?.message || err).split('\n');
      console.log(`FAIL  ${name} (${Date.now() - started} ms)`);
      for (const line of lines.slice(0, 14)) console.log(`      ${line}`);
    }
  }

  let client = null;

  try {
    await fake.start();
    server = await startServer({
      CACHE_DIR: cacheDir,
      GITHUB_OFFLOAD_TOKEN: OFFLOAD_TOKEN,
      GITHUB_OFFLOAD_REPO: STORAGE_REPO,
      GITHUB_OFFLOAD_PASSPHRASE: PASSPHRASE,
      GITHUB_OFFLOAD_CHUNK_BYTES: String(CHUNK_BYTES),
      GITHUB_OFFLOAD_API_URL: fake.apiBase,
      GITHUB_OFFLOAD_UPLOADS_URL: fake.apiBase,
    });
    client = createClient(server.base);

    await phase('status endpoint, auth guard, and validation errors', async () => {
      const unauth = await client.request('GET', '/api/github/status', { auth: false });
      expect(unauth.status === 401, `GET /api/github/status without auth expected 401, got ${unauth.status}`, unauth.text);

      const status = await client.request('GET', '/api/github/status');
      expect(status.status === 200, `GET /api/github/status expected 200, got ${status.status}`, status.text);
      const body = status.json;
      expect(body.configured === true, `configured expected true, got ${body.configured}`, body);
      expect(body.repo === STORAGE_REPO, `repo expected ${STORAGE_REPO}, got ${body.repo}`, body);
      expect(body.chunkBytes === CHUNK_BYTES, `chunkBytes expected ${CHUNK_BYTES}, got ${body.chunkBytes}`, body);
      expect(body.maxChunkBytes === MAX_CHUNK_BYTES, `maxChunkBytes expected ${MAX_CHUNK_BYTES}, got ${body.maxChunkBytes}`, body);
      expect(body.reason === null, `reason expected null when configured, got ${JSON.stringify(body.reason)}`, body);

      const invalidId = await client.request('POST', '/api/github/offload', { body: { id: '../etc/passwd' } });
      expect(invalidId.status === 400, `offload invalid id expected 400, got ${invalidId.status}`, invalidId.text);
      const unknownId = await client.request('POST', '/api/github/offload', { body: { id: entryId('does-not-exist') } });
      expect(unknownId.status === 404, `offload unknown id expected 404, got ${unknownId.status}`, unknownId.text);
      const restoreNotOffloaded = await client.request('POST', '/api/github/restore', { body: { id: C.id } });
      expect(restoreNotOffloaded.status === 409, `restore non-offloaded entry expected 409, got ${restoreNotOffloaded.status}`, restoreNotOffloaded.text);
      const restoreUnknown = await client.request('POST', '/api/github/restore', { body: { id: entryId('nope') } });
      expect(restoreUnknown.status === 404, `restore unknown id expected 404, got ${restoreUnknown.status}`, restoreUnknown.text);
      const missingOffloadId = await client.request('POST', '/api/github/offload', { body: {} });
      expect(missingOffloadId.status === 400, `offload missing id expected 400, got ${missingOffloadId.status}`, missingOffloadId.text);
      const missingRestoreId = await client.request('POST', '/api/github/restore', { body: {} });
      expect(missingRestoreId.status === 400, `restore missing id expected 400, got ${missingRestoreId.status}`, missingRestoreId.text);
      const unauthPost = await client.request('POST', '/api/github/offload', { body: { id: A.id }, auth: false });
      expect(unauthPost.status === 401, `unauth offload expected 401, got ${unauthPost.status}`, unauthPost.text);
      const notReady = await client.request('POST', '/api/github/offload', { body: { id: N.id } });
      expect(notReady.status === 409, `offload non-ready entry expected 409, got ${notReady.status}`, notReady.text);
      const cleanupN = await client.request('DELETE', `/api/cache/${N.id}`);
      expect(cleanupN.status === 200, `DELETE not-ready entry expected 200, got ${cleanupN.status}`, cleanupN.text);
    });

    let releaseA = null;
    await phase('offload A: encrypted multi-chunk upload, headers, order, local delete, /dl 409, SSE', async () => {
      const entryBefore = await getCacheEntry(client, A.id);
      expect(entryBefore, 'seeded entry A missing from /api/cache');
      const statsBefore = await getCache(client);
      expect(statsBefore.usedBytes >= A.bytes.length, `usedBytes before offload expected >= ${A.bytes.length}, got ${statsBefore.usedBytes}`);

      fake.inject.uploadDelayMs = 120;
      const observedStates = new Set();
      const observedProgress = [];
      const offloadRes = await client.request('POST', '/api/github/offload', { body: { id: A.id } });
      expect(offloadRes.status === 202, `POST /api/github/offload expected 202, got ${offloadRes.status}`, offloadRes.text);
      expect(offloadRes.json?.ok === true, 'offload response missing ok:true', offloadRes.text);
      expect(offloadRes.json?.offload && ['queued', 'uploading'].includes(offloadRes.json.offload.state), `offload response state expected queued/uploading, got ${JSON.stringify(offloadRes.json?.offload)}`);

      let waitResult;
      try {
        waitResult = await waitForOffloadState(client, A.id, (o) => o.state === 'offloaded' || o.state === 'error', {
          label: 'A offload completion',
          observe: (_entry, o) => {
            if (o?.state) observedStates.add(o.state);
            if (o && typeof o.progress === 'number') observedProgress.push(o.progress);
            if (o && o.state !== 'offloaded' && o.state !== 'error' && !fs.existsSync(filePathFor(A))) {
              throw new Error(`local file deleted while offload state was ${o.state}`);
            }
          },
        });
      } finally {
        fake.inject.uploadDelayMs = 0;
      }
      const { entry, offload } = waitResult;
      expect(offload.state === 'offloaded', `A offload ended in state ${offload.state}: ${offload.error}`, offload);
      expect(observedStates.has('uploading'), `never observed uploading state while polling (saw ${[...observedStates].join(',')})`);
      expect(observedProgress.some((p) => p > 0 && p < 1), `never observed intermediate progress (saw ${observedProgress.slice(0, 20).join(',')})`);
      for (let i = 1; i < observedProgress.length; i += 1) {
        expect(observedProgress[i] >= observedProgress[i - 1] - 1e-9, `offload progress went backwards: ${observedProgress[i - 1]} -> ${observedProgress[i]}`);
      }
      for (const field of ['state', 'progress', 'uploadedBytes', 'totalBytes', 'chunkIndex', 'chunkCount', 'releaseTag', 'releaseUrl', 'error', 'updatedAt']) {
        expect(Object.prototype.hasOwnProperty.call(offload, field), `offload object missing field ${field}`, offload);
      }

      expect(offload.progress === 1, `offloaded progress expected 1, got ${offload.progress}`, offload);
      expect(offload.uploadedBytes === offload.totalBytes && offload.totalBytes === A.bytes.length, `uploadedBytes/totalBytes expected ${A.bytes.length}/${A.bytes.length}, got ${offload.uploadedBytes}/${offload.totalBytes}`, offload);
      expect(offload.chunkCount === 4, `chunkCount expected 4, got ${offload.chunkCount}`, offload);
      expect(Number.isInteger(offload.chunkIndex) && offload.chunkIndex >= 0 && offload.chunkIndex <= offload.chunkCount, `chunkIndex out of range: ${offload.chunkIndex}`, offload);
      expect(/^offload-/.test(offload.releaseTag || ''), `releaseTag unexpected: ${offload.releaseTag}`, offload);
      expect(typeof offload.releaseUrl === 'string' && offload.releaseUrl.includes(offload.releaseTag), `releaseUrl unexpected: ${offload.releaseUrl}`, offload);
      expect(offload.error === null, `offload.error expected null, got ${JSON.stringify(offload.error)}`);
      expect(typeof offload.updatedAt === 'number' && offload.updatedAt > 0, 'offload.updatedAt missing');

      // Local file must be gone; cache entry stays listed as offloaded with 0 local size.
      expect(!fs.existsSync(filePathFor(A)), 'local file still exists after offload');
      expect(entry.status === 'ready', `cache entry status expected ready, got ${entry.status}`);
      expect(entry.sizeBytes === 0, `offloaded cache entry sizeBytes expected 0, got ${entry.sizeBytes}`);
      expect(entryDirFiles(A).length === 0, `offload left files behind in entry dir: ${entryDirFiles(A).join(',')}`);

      const statsAfter = await getCache(client);
      expect(statsAfter.usedBytes === statsBefore.usedBytes - A.bytes.length, `usedBytes after offload expected ${statsBefore.usedBytes - A.bytes.length}, got ${statsAfter.usedBytes}`);
      const listed = statsAfter.entries.find((e) => e.id === A.id);
      expect(listed?.offload?.state === 'offloaded', 'cache entry offload state missing after offload');

      const reoffload = await client.request('POST', '/api/github/offload', { body: { id: A.id } });
      expect(reoffload.status === 409, `offload already-offloaded entry expected 409, got ${reoffload.status}`, reoffload.text);

      // /dl must answer 409 OFFLOADED on both routes.
      for (const dlPath of [`/dl/${A.id}`, `/dl/${A.id}/${A.filename}`]) {
        const dlRes = await fetch(`${server.base}${dlPath}`);
        expect(dlRes.status === 409, `GET ${dlPath} expected 409, got ${dlRes.status}`);
        const dlBody = await dlRes.json();
        expect(dlBody.code === 'OFFLOADED', `${dlPath} expected code OFFLOADED, got ${JSON.stringify(dlBody)}`);
        expect(dlBody.error === 'File is stored on GitHub - restore it first', `${dlPath} error message mismatch: ${JSON.stringify(dlBody.error)}`);
      }

      // Jobs endpoints and SSE snapshot must carry the offload object.
      const jobsRes = await client.request('GET', '/api/jobs');
      expect(jobsRes.status === 200, `GET /api/jobs expected 200, got ${jobsRes.status}`);
      const job = jobsRes.json.jobs.find((j) => j.id === A.id);
      expect(job, 'offloaded entry missing from GET /api/jobs');
      expect(job.offload?.state === 'offloaded', 'job from GET /api/jobs missing offload.state=offloaded', job.offload);
      const jobRes = await client.request('GET', `/api/jobs/${A.id}`);
      expect(jobRes.status === 200, `GET /api/jobs/:id expected 200, got ${jobRes.status}`);
      expect(jobRes.json.job?.offload?.state === 'offloaded', 'GET /api/jobs/:id missing offload.state=offloaded', jobRes.json);
      const snapshot = await readSseSnapshot(server.base);
      const sseJob = (snapshot.jobs || []).find((j) => j.id === A.id);
      const sseEntry = (snapshot.cache?.entries || []).find((e) => e.id === A.id);
      expect(sseJob?.offload?.state === 'offloaded', 'SSE snapshot jobs missing offload.state=offloaded', sseJob?.offload);
      expect(sseEntry?.offload?.state === 'offloaded', 'SSE snapshot cache entries missing offload.state=offloaded', sseEntry?.offload);

      // Inspect fake GitHub requests for release + assets.
      releaseA = fake.releaseForFileId(A.id);
      expect(releaseA, `fake GitHub has no release for ${A.id}; releases=${JSON.stringify([...fake.releases.values()].map((r) => r.tag_name))}`);
      expect(new RegExp(`^offload-${A.id}-\\d+$`).test(releaseA.tag_name), `release tag unexpected: ${releaseA.tag_name}`);
      expect(releaseA.name === `offload ${A.id}`, `release name expected "offload ${A.id}", got ${releaseA.name}`);
      let releaseBody;
      try {
        releaseBody = JSON.parse(releaseA.body);
      } catch {
        releaseBody = null;
      }
      expect(releaseBody && releaseBody.fmOffload === 1 && releaseBody.id === A.id && releaseBody.chunks === 4, 'release body JSON shape mismatch', releaseA.body);

      const releaseCreateReq = fake.requests.find((r) => r.method === 'POST' && r.path === `/repos/${STORAGE_REPO}/releases` && r.responseStatus === 201);
      expect(releaseCreateReq, 'no release create request recorded');
      assertApiHeaders(releaseCreateReq, 'release create');
      expect(String(releaseCreateReq.headers['content-type'] || '').startsWith('application/json'), `release create Content-Type expected application/json, got ${releaseCreateReq.headers['content-type']}`);

      const assets = fake.assetsForRelease(releaseA.id);
      const expectedNames = ['chunk-0000.enc', 'chunk-0001.enc', 'chunk-0002.enc', 'chunk-0003.enc', 'manifest.enc'];
      expect(assets.map((a) => a.name).join(',') === expectedNames.join(','), `uploaded asset order expected ${expectedNames.join(',')}, got ${assets.map((a) => a.name).join(',')}`);
      const uploadRequests = fake.requests.filter((r) => r.method === 'POST' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseA.id}/assets`);
      expect(uploadRequests.length === expectedNames.length, `expected ${expectedNames.length} asset upload requests, got ${uploadRequests.length}`);
      expect(uploadRequests.map((r) => r.query.name).join(',') === expectedNames.join(','), `upload query order mismatch: ${uploadRequests.map((r) => r.query.name).join(',')}`);
      expect(fake.maxConcurrentUploads === 1, `asset uploads must be sequential, observed max concurrency ${fake.maxConcurrentUploads}`);
      for (let i = 0; i < uploadRequests.length; i += 1) {
        assertUploadHeaders(uploadRequests[i], { expectedContentLength: assets[i].bytes.length, label: `upload ${expectedNames[i]}` });
        expect(uploadRequests[i].seq > releaseCreateReq.seq, `upload ${expectedNames[i]} happened before release create`);
      }

      // Independent crypto audit: decrypt manifest + every chunk using only uploaded bytes.
      const manifestAsset = assets[assets.length - 1];
      const manifestEnv = parseManifestAsset(manifestAsset.bytes);
      const chunkAssets = assets.slice(0, -1);
      auditCryptoWithSalt({
        manifestEnv,
        chunkAssets,
        fileId: A.id,
        filename: A.filename,
        originalBytes: A.bytes,
        passphrase: PASSPHRASE,
        expectedChunkBytes: CHUNK_BYTES,
      });
    });

    await phase('restart #1: offloaded state persists, restore round-trip, sha256 match, redirect strips Authorization', async () => {
      await sleep(400);
      await server.stop();
      server = await startServer({
        CACHE_DIR: cacheDir,
        GITHUB_OFFLOAD_TOKEN: OFFLOAD_TOKEN,
        GITHUB_OFFLOAD_REPO: STORAGE_REPO,
        GITHUB_OFFLOAD_PASSPHRASE: PASSPHRASE,
        GITHUB_OFFLOAD_CHUNK_BYTES: String(CHUNK_BYTES),
        GITHUB_OFFLOAD_API_URL: fake.apiBase,
        GITHUB_OFFLOAD_UPLOADS_URL: fake.apiBase,
      });
      client = createClient(server.base);

      const entry = await getCacheEntry(client, A.id);
      expect(entry, 'offloaded entry A missing after restart');
      expect(entry.offload?.state === 'offloaded', `entry A offload state after restart expected offloaded, got ${JSON.stringify(entry.offload)}`);
      const dl409 = await fetch(`${server.base}/dl/${A.id}/${A.filename}`);
      expect(dl409.status === 409, `after restart GET /dl expected 409, got ${dl409.status}`);
      expect((await dl409.json()).code === 'OFFLOADED', 'after restart /dl code expected OFFLOADED');
      const jobsRes = await client.request('GET', '/api/jobs');
      const job = jobsRes.json.jobs.find((j) => j.id === A.id);
      expect(job?.offload?.state === 'offloaded', 'after restart GET /api/jobs missing offloaded entry', job?.offload);

      const downloadsBefore = fake.downloads.length;
      const restoreReq = fake.requests.length;
      fake.inject.downloadDelayMs = 100;
      const restoreRes = await client.request('POST', '/api/github/restore', { body: { id: A.id } });
      expect(restoreRes.status === 202, `POST /api/github/restore expected 202, got ${restoreRes.status}`, restoreRes.text);
      expect(restoreRes.json?.ok === true, 'restore response missing ok:true', restoreRes.text);
      expect(restoreRes.json?.offload && ['queued', 'restoring'].includes(restoreRes.json.offload.state), `restore response state expected queued/restoring, got ${JSON.stringify(restoreRes.json?.offload)}`);

      const observedStates = new Set();
      const observedProgress = [];
      let done;
      try {
        done = await waitForRestoreDone(client, A.id, {
          observe: (_entry, o) => {
            if (o?.state) observedStates.add(o.state);
            if (o && typeof o.progress === 'number') observedProgress.push(o.progress);
          },
        });
      } finally {
        fake.inject.downloadDelayMs = 0;
      }
      expect(!done.offload, `restore of A failed: ${JSON.stringify(done.offload)}`, done.offload);
      expect(observedStates.has('restoring'), `never observed restoring state while polling (saw ${[...observedStates].join(',')})`);
      expect(observedProgress.some((p) => p >= 0 && p <= 1), 'restore progress values out of range');

      const restoredPath = filePathFor(A);
      expect(fs.existsSync(restoredPath), 'restored local file missing');
      const restoredBytes = fs.readFileSync(restoredPath);
      expect(restoredBytes.length === A.bytes.length, `restored size expected ${A.bytes.length}, got ${restoredBytes.length}`);
      expect(sha256hex(restoredBytes) === sha256hex(A.bytes), 'restored sha256 does not match original');
      expect(restoredBytes.equals(A.bytes), 'restored bytes differ from original');

      const entryAfter = await getCacheEntry(client, A.id);
      expect(entryAfter, 'restored entry missing from /api/cache');
      expect(entryAfter.offload == null, `offload record not cleared after restore: ${JSON.stringify(entryAfter.offload)}`);
      expect(entryAfter.status === 'ready', `restored entry status expected ready, got ${entryAfter.status}`);
      await sleep(400);
      const metaOnDisk = JSON.parse(fs.readFileSync(path.join(cacheDir, 'cache-meta.json'), 'utf8'));
      const persistedA = metaOnDisk.entries.find((e) => e.id === A.id);
      expect(persistedA, 'restored entry A missing from persisted cache-meta.json');
      expect(persistedA.offload == null, `offload record not cleared in persisted cache-meta.json: ${JSON.stringify(persistedA.offload)}`);

      const dlRes = await fetch(`${server.base}/dl/${A.id}/${A.filename}`);
      expect(dlRes.status === 200, `restored GET /dl expected 200, got ${dlRes.status}`);
      const served = Buffer.from(await dlRes.arrayBuffer());
      expect(served.equals(A.bytes), 'GET /dl bytes after restore differ from original');

      // Download traffic: API asset GETs carry Authorization; signed download host must not.
      const restoreApiReqs = fake.requests.slice(restoreReq).filter((r) => r.method === 'GET');
      expect(restoreApiReqs.length >= 5, `expected >=5 asset metadata GETs during restore, got ${restoreApiReqs.length}`);
      for (const req of restoreApiReqs) {
        if (/\/releases\/assets\/\d+$/.test(req.path)) {
          expect(req.headers.authorization === `Bearer ${OFFLOAD_TOKEN}`, `asset metadata GET missing Authorization: ${req.path}`);
          expect(String(req.headers.accept || '').includes('application/octet-stream'), `asset metadata GET missing Accept: application/octet-stream: ${req.headers.accept}`);
        }
      }
      const restoreDownloads = fake.downloads.slice(downloadsBefore);
      expect(restoreDownloads.length === 5, `expected 5 signed downloads for 4 chunks + manifest, got ${restoreDownloads.length}`);
      for (const dl of restoreDownloads) {
        expect(dl.authorization === null, `Authorization header leaked to signed download host for ${dl.name}: ${dl.authorization}`);
      }
      const downloadNames = restoreDownloads.map((d) => d.name);
      expect(downloadNames[0] === 'manifest.enc', `restore should fetch manifest first, got ${downloadNames.join(',')}`);
      expect(downloadNames.slice(1).join(',') === 'chunk-0000.enc,chunk-0001.enc,chunk-0002.enc,chunk-0003.enc', `restore chunk download order unexpected: ${downloadNames.join(',')}`);
    });

    await phase('offload B: single-chunk file, chunk-0000 + manifest only', async () => {
      const before = fake.requests.length;
      const res = await client.request('POST', '/api/github/offload', { body: { id: B.id } });
      expect(res.status === 202, `offload B expected 202, got ${res.status}`, res.text);
      const { offload } = await waitForOffloadState(client, B.id, (o) => o.state === 'offloaded' || o.state === 'error');
      expect(offload.state === 'offloaded', `offload B ended in ${offload.state}: ${offload.error}`, offload);
      expect(offload.chunkCount === 1, `B chunkCount expected 1, got ${offload.chunkCount}`, offload);
      const releaseB = fake.releaseForFileId(B.id);
      expect(releaseB, 'no fake release for B');
      const assets = fake.assetsForRelease(releaseB.id);
      expect(assets.map((a) => a.name).join(',') === 'chunk-0000.enc,manifest.enc', `B assets expected chunk-0000.enc,manifest.enc, got ${assets.map((a) => a.name).join(',')}`);
      const uploads = fake.requests.slice(before).filter((r) => r.method === 'POST' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseB.id}/assets`);
      expect(uploads.length === 2, `B expected 2 upload requests, got ${uploads.length}`);
      for (let i = 0; i < uploads.length; i += 1) {
        assertUploadHeaders(uploads[i], { expectedContentLength: assets[i].bytes.length, label: `B upload ${assets[i].name}` });
      }
      expect(!fs.existsSync(filePathFor(B)), 'B local file still exists after offload');
    });

    await phase('offload/restore zero-byte file (1 chunk, 43-byte asset, empty sha256)', async () => {
      const res = await client.request('POST', '/api/github/offload', { body: { id: Z.id } });
      expect(res.status === 202, `offload Z expected 202, got ${res.status}`, res.text);
      const { offload } = await waitForOffloadState(client, Z.id, (o) => o.state === 'offloaded' || o.state === 'error');
      expect(offload.state === 'offloaded', `offload Z ended in ${offload.state}: ${offload.error}`, offload);
      expect(offload.chunkCount === 1 && offload.totalBytes === 0 && offload.uploadedBytes === 0 && offload.progress === 1, 'zero-byte offload fields unexpected', offload);
      const releaseZ = fake.releaseForFileId(Z.id);
      expect(releaseZ, 'no fake release for Z');
      const assets = fake.assetsForRelease(releaseZ.id);
      expect(assets.map((a) => a.name).join(',') === 'chunk-0000.enc,manifest.enc', `Z assets unexpected: ${assets.map((a) => a.name).join(',')}`);
      expect(assets[0].bytes.length === 43, `Z chunk-0000 asset expected 43 bytes (27 header + 16 tag), got ${assets[0].bytes.length}`);
      const env = parseChunkAsset(assets[0].bytes);
      expect(env.chunkIndex === 0 && env.chunkCount === 1 && env.ciphertext.length === 0, 'Z chunk header unexpected', env);
      const manifestEnv = parseManifestAsset(assets[1].bytes);
      const key = crypto.scryptSync(PASSPHRASE, manifestEnv.salt, 32);
      const manifest = JSON.parse(decryptGcm({ key, iv: manifestEnv.iv, ciphertext: manifestEnv.ciphertext, tag: manifestEnv.tag, aad: `fm-offload:v1:${Z.id}:manifest` }).toString('utf8'));
      expect(manifest.sizeBytes === 0 && manifest.sha256 === sha256hex(Buffer.alloc(0)), 'Z manifest sha256/size mismatch', manifest);
      expect(manifest.chunks.length === 1 && manifest.chunks[0].plaintextBytes === 0 && manifest.chunks[0].ciphertextBytes === 43, 'Z manifest chunk entry mismatch', manifest.chunks);
      expect(!fs.existsSync(filePathFor(Z)), 'Z local file still exists after offload');

      const restoreRes = await client.request('POST', '/api/github/restore', { body: { id: Z.id } });
      expect(restoreRes.status === 202, `restore Z expected 202, got ${restoreRes.status}`, restoreRes.text);
      const done = await waitForRestoreDone(client, Z.id);
      expect(!done.offload, `restore Z failed: ${JSON.stringify(done.offload)}`);
      expect(fs.existsSync(filePathFor(Z)), 'Z restored file missing');
      expect(fs.statSync(filePathFor(Z)).size === 0, 'Z restored file expected size 0');
    });

    await phase('failure paths: GitHub 401/422, mid-upload 500, asset size mismatch, manifest upload failure', async () => {
      const cases = [
        {
          name: 'release create 401',
          entry: G1,
          inject: () => {
            fake.inject.releaseCreate = { status: 401, body: { message: 'Bad credentials' }, remaining: 1 };
          },
          cleanup: () => { fake.inject.releaseCreate = null; },
          expectReleaseCreated: false,
        },
        {
          name: 'release create 422',
          entry: G2,
          inject: () => {
            fake.inject.releaseCreate = { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'Release', code: 'custom', field: 'tag_name' }] }, remaining: 1 };
          },
          cleanup: () => { fake.inject.releaseCreate = null; },
          expectReleaseCreated: false,
        },
        {
          name: 'chunk-0001 upload 500',
          entry: G3,
          inject: () => {
            fake.inject.assetUpload = { name: 'chunk-0001.enc', status: 500, body: { message: 'Server Error' }, remaining: 1 };
          },
          cleanup: () => { fake.inject.assetUpload = null; },
          expectReleaseCreated: true,
        },
        {
          name: 'chunk-0000 asset size mismatch',
          entry: G4,
          inject: () => {
            fake.inject.assetReportedSizeDelta = { name: 'chunk-0000.enc', delta: 7, remaining: 1 };
          },
          cleanup: () => { fake.inject.assetReportedSizeDelta = null; },
          expectReleaseCreated: true,
        },
        {
          name: 'manifest.enc upload 422',
          entry: G5,
          inject: () => {
            fake.inject.assetUpload = { name: 'manifest.enc', status: 422, body: { message: 'Validation Failed' }, remaining: 1 };
          },
          cleanup: () => { fake.inject.assetUpload = null; },
          expectReleaseCreated: true,
        },
      ];

      for (const testCase of cases) {
        const entry = testCase.entry;
        testCase.inject();
        const res = await client.request('POST', '/api/github/offload', { body: { id: entry.id } });
        expect(res.status === 202, `${testCase.name}: offload expected 202, got ${res.status}`, res.text);
        let offload;
        try {
          ({ offload } = await waitForOffloadState(client, entry.id, (o) => o.state === 'error' || o.state === 'offloaded', { label: testCase.name }));
        } finally {
          testCase.cleanup();
        }
        expect(offload.state === 'error', `${testCase.name}: expected state error, got ${offload.state}`, offload);
        expect(typeof offload.error === 'string' && offload.error.length > 0, `${testCase.name}: error message missing`, offload);
        expect(!offload.error.includes(OFFLOAD_TOKEN) && !offload.error.includes(PASSPHRASE), `${testCase.name}: secret leaked in error message: ${offload.error}`);
        expect(fs.existsSync(filePathFor(entry)), `${testCase.name}: local file was deleted despite failure`);
        expect(fs.readFileSync(filePathFor(entry)).equals(entry.bytes), `${testCase.name}: local file changed despite failure`);
        expect(entryDirFiles(entry).length === 1 && entryDirFiles(entry)[0] === entry.filename, `${testCase.name}: unexpected files left in entry dir: ${entryDirFiles(entry).join(',')}`);
        const entryAfter = await getCacheEntry(client, entry.id);
        expect(entryAfter?.status === 'ready', `${testCase.name}: cache entry status expected ready, got ${entryAfter?.status}`);
        await sleep(350);
        const persistedMeta = JSON.parse(fs.readFileSync(path.join(cacheDir, 'cache-meta.json'), 'utf8'));
        const persistedEntry = persistedMeta.entries.find((e) => e.id === entry.id);
        expect(persistedEntry?.offload?.state === 'error', `${testCase.name}: error state not persisted in cache-meta.json: ${JSON.stringify(persistedEntry?.offload)}`);
        expect(typeof persistedEntry.offload.error === 'string' && persistedEntry.offload.error.length > 0, `${testCase.name}: persisted error message missing`);

        if (testCase.expectReleaseCreated) {
          const deleted = fake.deletedReleases.find((r) => {
            try {
              return JSON.parse(r.body || '{}').id === entry.id;
            } catch {
              return false;
            }
          });
          expect(deleted, `${testCase.name}: expected best-effort DELETE of the partial release`);
          expect(deleted.responseStatus === 204, `${testCase.name}: partial release DELETE expected 204, got ${deleted.responseStatus}`);
          const deletes = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${deleted.id}`);
          expect(deletes.length === 1, `${testCase.name}: expected exactly one DELETE for release ${deleted.id}, got ${deletes.length}`);
        } else {
          const release = fake.releaseForFileId(entry.id);
          expect(!release, `${testCase.name}: no release should exist when release create failed`);
        }
        // Retry must be possible after error: a fresh offload request is accepted (not 409).
        const retry = await client.request('POST', '/api/github/offload', { body: { id: entry.id } });
        expect(retry.status === 202, `${testCase.name}: retry after error expected 202, got ${retry.status}`, retry.text);
        // Fail it again cleanly by cancelling via delete? Instead let retry complete against healthy fake.
        const retried = await waitForOffloadState(client, entry.id, (o) => o.state === 'offloaded' || o.state === 'error', { label: `${testCase.name} retry` });
        expect(retried.offload.state === 'offloaded', `${testCase.name}: retry after error ended in ${retried.offload.state}: ${retried.offload.error}`, retried.offload);
      }
    });

    await phase('offload-all: queues only ready local not-offloaded entries', async () => {
      const res = await client.request('POST', '/api/github/offload-all', { body: {} });
      expect(res.status === 202, `POST /api/github/offload-all expected 202, got ${res.status}`, res.text);
      expect(res.json?.ok === true, 'offload-all response missing ok:true', res.text);
      const queued = res.json?.queued;
      expect(Array.isArray(queued), 'offload-all queued must be an array', res.text);
      // A and Z were restored to local state above, so offload-all must queue them again along with C, D, E.
      const expected = new Set([A.id, C.id, D.id, E.id, Z.id]);
      expect(queued.length === expected.size && queued.every((id) => expected.has(id)), `offload-all queued expected [${[...expected].join(',')}], got [${queued.join(',')}]`);
      for (const id of [A.id, C.id, D.id, E.id, Z.id]) {
        const { offload } = await waitForOffloadState(client, id, (o) => o.state === 'offloaded' || o.state === 'error', { label: `offload-all ${id}` });
        expect(offload.state === 'offloaded', `offload-all ${id} ended in ${offload.state}: ${offload.error}`, offload);
        expect(!fs.existsSync(filePathFor(allEntries.find((e) => e.id === id))), `offload-all local file still exists for ${id}`);
      }
    });

    await phase('purge skips offloaded entries; cache usedBytes excludes offloaded files', async () => {
      const before = await getCache(client);
      const offloadedBefore = before.entries.filter((e) => e.offload?.state === 'offloaded').map((e) => e.id).sort();
      expect(offloadedBefore.length === 11, `expected all 11 remaining entries offloaded before purge, got ${offloadedBefore.length}`);
      expect(before.usedBytes === 0, `usedBytes expected 0 with all files offloaded, got ${before.usedBytes}`);
      const purgeRes = await client.request('POST', '/api/cache/purge', { body: {} });
      expect(purgeRes.status === 200, `POST /api/cache/purge expected 200, got ${purgeRes.status}`, purgeRes.text);
      expect(Array.isArray(purgeRes.json?.removed) && purgeRes.json.removed.length === 0, `purge should remove no offloaded entries, removed=[${(purgeRes.json?.removed || []).join(',')}]`, purgeRes.text);
      const after = await getCache(client);
      const offloadedAfter = after.entries.filter((e) => e.offload?.state === 'offloaded').map((e) => e.id).sort();
      expect(offloadedAfter.join(',') === offloadedBefore.join(','), `purge removed offloaded entries: before=[${offloadedBefore.join(',')}] after=[${offloadedAfter.join(',')}]`);
      expect(after.usedBytes === 0, `usedBytes expected 0 after purge, got ${after.usedBytes}`);
      expect(after.entries.length === offloadedBefore.length, `expected all offloaded entries after purge, got ${after.entries.length} entries`);
      const allAgain = await client.request('POST', '/api/github/offload-all', { body: {} });
      expect(allAgain.status === 202 && Array.isArray(allAgain.json?.queued) && allAgain.json.queued.length === 0, `offload-all with all entries offloaded expected queued=[], got ${allAgain.text}`);
    });

    await phase('restart #2 + tampered chunk restore fails cleanly, retry succeeds', async () => {
      await sleep(400);
      await server.stop();
      server = await startServer({
        CACHE_DIR: cacheDir,
        GITHUB_OFFLOAD_TOKEN: OFFLOAD_TOKEN,
        GITHUB_OFFLOAD_REPO: STORAGE_REPO,
        GITHUB_OFFLOAD_PASSPHRASE: PASSPHRASE,
        GITHUB_OFFLOAD_CHUNK_BYTES: String(CHUNK_BYTES),
        GITHUB_OFFLOAD_API_URL: fake.apiBase,
        GITHUB_OFFLOAD_UPLOADS_URL: fake.apiBase,
      });
      client = createClient(server.base);

      for (const entry of [A, B, C, D, E]) {
        const listed = await getCacheEntry(client, entry.id);
        expect(listed?.offload?.state === 'offloaded', `${entry.filename} offload state lost after restart: ${JSON.stringify(listed?.offload)}`);
        expect(!fs.existsSync(filePathFor(entry)), `${entry.filename} local file exists after restart despite offloaded state`);
        const dl = await fetch(`${server.base}/dl/${entry.id}/${entry.filename}`);
        expect(dl.status === 409, `after restart GET /dl/${entry.id} expected 409, got ${dl.status}`);
      }
      const snapshot = await readSseSnapshot(server.base);
      const sseOffloaded = (snapshot.cache?.entries || []).find((e) => e.id === C.id);
      expect(sseOffloaded?.offload?.state === 'offloaded', 'SSE snapshot after restart missing offloaded entry C');
      const sseJob = (snapshot.jobs || []).find((j) => j.id === C.id);
      expect(sseJob?.offload?.state === 'offloaded', 'SSE snapshot after restart job C missing offload object', sseJob?.offload);

      // Tamper chunk-0001.enc of C on download -> restore must fail without restoring corrupt data.
      const releaseC = fake.releaseForFileId(C.id);
      expect(releaseC, 'no release for C');
      const assetC1 = fake.assetByName(releaseC.id, 'chunk-0001.enc');
      expect(assetC1, 'chunk-0001.enc asset missing for C');
      fake.inject.tamperDownload = { assetId: assetC1.id, mode: 'flip', remaining: 1 };
      const restoreC = await client.request('POST', '/api/github/restore', { body: { id: C.id } });
      expect(restoreC.status === 202, `restore C expected 202, got ${restoreC.status}`, restoreC.text);
      const failedC = await waitForRestoreDone(client, C.id);
      fake.inject.tamperDownload = null;
      expectRestoreFailure(failedC.offload, 'tampered chunk restore');
      expect(!failedC.offload.error.includes(OFFLOAD_TOKEN) && !failedC.offload.error.includes(PASSPHRASE), `secret leaked in tampered restore error: ${failedC.offload.error}`);
      expect(!fs.existsSync(filePathFor(C)), 'tampered restore left a local file behind');
      expect(entryDirFiles(C).length === 0, `tampered restore left files in entry dir: ${entryDirFiles(C).join(',')}`);
      const dlC = await fetch(`${server.base}/dl/${C.id}/${C.filename}`);
      expect(dlC.status === 409, `tampered restore /dl expected 409, got ${dlC.status}`);

      // Retry with a healthy download must succeed.
      const retryC = await client.request('POST', '/api/github/restore', { body: { id: C.id } });
      expect(retryC.status === 202, `retry restore C expected 202, got ${retryC.status}`, retryC.text);
      const okC = await waitForRestoreDone(client, C.id, { ignoreError: failedC.offload?.error ?? null });
      expect(!okC.offload, `retry restore C failed: ${JSON.stringify(okC.offload)}`);
      expect(fs.existsSync(filePathFor(C)), 'retry restore C did not write local file');
      expect(fs.readFileSync(filePathFor(C)).equals(C.bytes), 'retry restore C bytes differ from original');
      expect(entryDirFiles(C).join(',') === C.filename, `retry restore C left unexpected files: ${entryDirFiles(C).join(',')}`);
    });

    await phase('tampered manifest restore fails cleanly, retry succeeds', async () => {
      const releaseD = fake.releaseForFileId(D.id);
      expect(releaseD, 'no release for D');
      const manifestD = fake.assetByName(releaseD.id, 'manifest.enc');
      expect(manifestD, 'manifest.enc asset missing for D');
      fake.inject.tamperDownload = { assetId: manifestD.id, mode: 'flip', remaining: 1 };
      const restoreD = await client.request('POST', '/api/github/restore', { body: { id: D.id } });
      expect(restoreD.status === 202, `restore D expected 202, got ${restoreD.status}`, restoreD.text);
      const failedD = await waitForRestoreDone(client, D.id);
      fake.inject.tamperDownload = null;
      expectRestoreFailure(failedD.offload, 'tampered manifest restore');
      expect(!fs.existsSync(filePathFor(D)), 'tampered manifest restore left a local file behind');
      expect(entryDirFiles(D).length === 0, `tampered manifest restore left files in entry dir: ${entryDirFiles(D).join(',')}`);

      const retryD = await client.request('POST', '/api/github/restore', { body: { id: D.id } });
      expect(retryD.status === 202, `retry restore D expected 202, got ${retryD.status}`, retryD.text);
      const okD = await waitForRestoreDone(client, D.id, { ignoreError: failedD.offload?.error ?? null });
      expect(!okD.offload, `retry restore D failed: ${JSON.stringify(okD.offload)}`);
      expect(fs.existsSync(filePathFor(D)) && fs.readFileSync(filePathFor(D)).equals(D.bytes), 'retry restore D bytes differ from original');
    });

    await phase('restore network failure (asset GET 404) keeps remote release and retry succeeds', async () => {
      const releaseG3 = fake.releaseForFileId(G3.id);
      expect(releaseG3, 'no release for G3');
      fake.inject.assetGet = { name: 'manifest.enc', releaseId: releaseG3.id, status: 404, body: { message: 'Not Found' }, remaining: 1 };
      const restoreRes = await client.request('POST', '/api/github/restore', { body: { id: G3.id } });
      expect(restoreRes.status === 202, `restore G3 expected 202, got ${restoreRes.status}`, restoreRes.text);
      const failed = await waitForRestoreDone(client, G3.id);
      fake.inject.assetGet = null;
      expectRestoreFailure(failed.offload, 'asset GET 404 restore');
      expect(!fs.existsSync(filePathFor(G3)), 'failed restore G3 left local file');
      expect(entryDirFiles(G3).length === 0, `failed restore G3 left files: ${entryDirFiles(G3).join(',')}`);
      expect(fake.releaseForFileId(G3.id), 'remote release for G3 should remain after failed restore');
      const dl = await fetch(`${server.base}/dl/${G3.id}/${G3.filename}`);
      expect(dl.status === 409, `after failed restore G3 /dl expected 409, got ${dl.status}`);
      expect((await dl.json()).code === 'OFFLOADED', 'after failed restore G3 /dl code expected OFFLOADED');
      const retry = await client.request('POST', '/api/github/restore', { body: { id: G3.id } });
      expect(retry.status === 202, `retry restore G3 expected 202, got ${retry.status}`, retry.text);
      const ok = await waitForRestoreDone(client, G3.id, { ignoreError: failed.offload?.error ?? null });
      expect(!ok.offload, `retry restore G3 failed: ${JSON.stringify(ok.offload)}`);
      expect(fs.existsSync(filePathFor(G3)) && fs.readFileSync(filePathFor(G3)).equals(G3.bytes), 'retry restore G3 bytes differ from original');
    });

    await phase('delete offloaded entry removes record and best-effort deletes remote release', async () => {
      const releaseE = fake.releaseForFileId(E.id);
      expect(releaseE, 'no release for E');
      const deleteBefore = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseE.id}`).length;
      const delRes = await client.request('DELETE', `/api/cache/${E.id}`);
      expect(delRes.status === 200, `DELETE /api/cache/${E.id} expected 200, got ${delRes.status}`, delRes.text);
      const deadline = Date.now() + 5000;
      let deletes = 0;
      while (Date.now() < deadline) {
        deletes = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseE.id}`).length;
        if (deletes > deleteBefore) break;
        await sleep(50);
      }
      expect(deletes === deleteBefore + 1, `expected DELETE of remote release ${releaseE.id}, got ${deletes - deleteBefore} new deletes`);
      const after = await getCacheEntry(client, E.id);
      expect(after === null, 'deleted offloaded entry still listed in /api/cache');
      const jobsRes = await client.request('GET', '/api/jobs');
      expect(!jobsRes.json.jobs.some((j) => j.id === E.id), 'deleted offloaded entry still listed in /api/jobs');
      const delAgain = await client.request('DELETE', `/api/cache/${E.id}`);
      expect(delAgain.status === 200, `DELETE already-removed entry expected 200, got ${delAgain.status}`);
    });

    await phase('delete offloaded entry drops record even when remote release delete fails', async () => {
      const releaseG4 = fake.releaseForFileId(G4.id);
      expect(releaseG4, 'no release for G4');
      fake.inject.releaseDelete = { releaseId: releaseG4.id, status: 500, body: { message: 'Server Error' }, remaining: 1 };
      const delRes = await client.request('DELETE', `/api/cache/${G4.id}`);
      fake.inject.releaseDelete = null;
      expect(delRes.status === 200, `DELETE /api/cache/${G4.id} expected 200 even if remote delete fails, got ${delRes.status}`, delRes.text);
      const attempts = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseG4.id}`);
      expect(attempts.length === 1 && attempts[0].responseStatus === 500, `expected one failed remote DELETE attempt, got ${attempts.length}`, attempts.map((a) => a.responseStatus));
      expect((await getCacheEntry(client, G4.id)) === null, 'entry G4 still in cache after delete with remote failure');
    });

    await phase('delete via DELETE /api/jobs/:id on offloaded entry also drops remote release', async () => {
      // C was restored, so offload D again? Instead use B (still offloaded) through /api/jobs.
      const releaseB = fake.releaseForFileId(B.id);
      expect(releaseB, 'no release for B');
      const deleteBefore = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseB.id}`).length;
      const delRes = await client.request('DELETE', `/api/jobs/${B.id}`);
      expect(delRes.status === 200, `DELETE /api/jobs/${B.id} expected 200, got ${delRes.status}`, delRes.text);
      const deadline = Date.now() + 5000;
      let deletes = 0;
      while (Date.now() < deadline) {
        deletes = fake.requests.filter((r) => r.method === 'DELETE' && r.path === `/repos/${STORAGE_REPO}/releases/${releaseB.id}`).length;
        if (deletes > deleteBefore) break;
        await sleep(50);
      }
      expect(deletes === deleteBefore + 1, `expected DELETE of remote release ${releaseB.id} via jobs endpoint, got ${deletes - deleteBefore}`);
      expect((await getCacheEntry(client, B.id)) === null, 'entry B still in cache after DELETE /api/jobs/:id');
    });

    await phase('unconfigured server reports missing env names without values; offload rejected 400', async () => {
      unconfiguredServer = await startServer({
        CACHE_DIR: unconfiguredCacheDir,
        GITHUB_OFFLOAD_TOKEN: '',
        GITHUB_OFFLOAD_REPO: '',
        GITHUB_OFFLOAD_PASSPHRASE: '',
      });
      const uclient = createClient(unconfiguredServer.base);
      const status = await uclient.request('GET', '/api/github/status');
      expect(status.status === 200, `unconfigured status expected 200, got ${status.status}`, status.text);
      const body = status.json;
      expect(body.configured === false, `unconfigured configured expected false, got ${body.configured}`, body);
      expect(body.repo === null, `unconfigured repo expected null, got ${body.repo}`, body);
      expect(body.chunkBytes === DEFAULT_CHUNK_BYTES, `unconfigured chunkBytes expected ${DEFAULT_CHUNK_BYTES}, got ${body.chunkBytes}`, body);
      expect(body.maxChunkBytes === MAX_CHUNK_BYTES, `unconfigured maxChunkBytes expected ${MAX_CHUNK_BYTES}, got ${body.maxChunkBytes}`, body);
      expect(typeof body.reason === 'string' && body.reason.length > 0, 'unconfigured reason must name missing env vars', body);
      for (const envName of ['GITHUB_OFFLOAD_TOKEN', 'GITHUB_OFFLOAD_REPO', 'GITHUB_OFFLOAD_PASSPHRASE']) {
        expect(body.reason.includes(envName), `unconfigured reason should mention ${envName}: ${body.reason}`);
      }
      const offload = await uclient.request('POST', '/api/github/offload', { body: { id: A.id } });
      expect(offload.status === 400, `unconfigured offload expected 400, got ${offload.status}`, offload.text);
      const offloadAll = await uclient.request('POST', '/api/github/offload-all', { body: {} });
      expect(offloadAll.status === 400, `unconfigured offload-all expected 400, got ${offloadAll.status}`, offloadAll.text);
      const restore = await uclient.request('POST', '/api/github/restore', { body: { id: A.id } });
      expect(restore.status === 400, `unconfigured restore expected 400, got ${restore.status}`, restore.text);
      const unauth = await uclient.request('GET', '/api/github/status', { auth: false });
      expect(unauth.status === 401, `unconfigured unauth status expected 401, got ${unauth.status}`);
      extraResponses.push(...uclient.responses);

      const partialServer = await startServer({
        CACHE_DIR: path.join(tmpRoot, 'cache-partial'),
        GITHUB_OFFLOAD_TOKEN: OFFLOAD_TOKEN,
        GITHUB_OFFLOAD_REPO: '',
        GITHUB_OFFLOAD_PASSPHRASE: '',
      });
      try {
        const pclient = createClient(partialServer.base);
        const pstatus = await pclient.request('GET', '/api/github/status');
        expect(pstatus.status === 200, `partial status expected 200, got ${pstatus.status}`);
        expect(pstatus.json.configured === false, 'partial config must be unconfigured');
        expect(typeof pstatus.json.reason === 'string' && pstatus.json.reason.includes('GITHUB_OFFLOAD_REPO') && pstatus.json.reason.includes('GITHUB_OFFLOAD_PASSPHRASE'), `partial reason unexpected: ${pstatus.json.reason}`);
        expect(!pstatus.json.reason.includes('GITHUB_OFFLOAD_TOKEN'), `partial reason should not mention set token var: ${pstatus.json.reason}`);
        expect(!pstatus.text.includes(OFFLOAD_TOKEN), 'partial status leaked token value');
        extraResponses.push(...pclient.responses);
      } finally {
        await partialServer.stop();
      }

      const clampServer = await startServer({
        CACHE_DIR: path.join(tmpRoot, 'cache-clamp'),
        GITHUB_OFFLOAD_TOKEN: OFFLOAD_TOKEN,
        GITHUB_OFFLOAD_REPO: STORAGE_REPO,
        GITHUB_OFFLOAD_PASSPHRASE: PASSPHRASE,
        GITHUB_OFFLOAD_CHUNK_BYTES: '9999999999',
        GITHUB_OFFLOAD_API_URL: fake.apiBase,
        GITHUB_OFFLOAD_UPLOADS_URL: fake.apiBase,
      });
      try {
        const cclient = createClient(clampServer.base);
        const cstatus = await cclient.request('GET', '/api/github/status');
        expect(cstatus.status === 200, `clamp status expected 200, got ${cstatus.status}`);
        expect(cstatus.json.configured === true, 'clamp server should be configured');
        expect(cstatus.json.chunkBytes === MAX_CHUNK_BYTES, `chunkBytes expected clamp to ${MAX_CHUNK_BYTES}, got ${cstatus.json.chunkBytes}`);
        extraResponses.push(...cclient.responses);
      } finally {
        await clampServer.stop();
      }
    });

    await phase('secret redaction: token/passphrase never appear in server logs or API responses', async () => {
      const logs = `${server.getLog()}\n${unconfiguredServer?.getLog() || ''}`;
      const responses = [...client.responses, ...extraResponses];
      const secrets = [
        ['GITHUB_OFFLOAD_TOKEN', OFFLOAD_TOKEN],
        ['GITHUB_OFFLOAD_PASSPHRASE', PASSPHRASE],
        ['ACCESS_TOKEN', ACCESS_TOKEN],
      ];
      for (const [name, value] of secrets) {
        expect(!logs.includes(value), `${name} value leaked into server logs`);
        for (const response of responses) {
          expect(!response.text.includes(value), `${name} value leaked into ${response.method} ${response.pathname} response`);
        }
      }
      const scanDir = (dir) => {
        if (!fs.existsSync(dir)) return;
        for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, dirent.name);
          if (dirent.isDirectory()) {
            scanDir(full);
          } else if (dirent.isFile()) {
            const content = fs.readFileSync(full).toString('utf8');
            for (const [name, value] of secrets) {
              expect(!content.includes(value), `${name} value leaked into cache file ${full}`);
            }
          }
        }
      };
      scanDir(cacheDir);
      scanDir(unconfiguredCacheDir);
    });
  } finally {
    if (server) await server.stop().catch(() => {});
    if (unconfiguredServer) await unconfiguredServer.stop().catch(() => {});
    await fake.stop().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length}/${results.length} phases passed`);
  if (failed.length > 0) {
    console.log('Failed phases:');
    for (const result of failed) console.log(`  - ${result.name}: ${result.error?.message || result.error}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Harness crashed:', err);
  process.exitCode = 1;
});
