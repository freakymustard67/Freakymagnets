import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import {
  GITHUB_OFFLOAD_DEFAULT_API_URL,
  GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES,
  GITHUB_OFFLOAD_DEFAULT_UPLOADS_URL,
  GITHUB_OFFLOAD_MAX_CHUNK_BYTES,
  clampGithubOffloadChunkBytes,
  normalizeGithubOffloadRepo,
} from './config.js';
import { OFFLOAD_STATES, isPathInside, sanitizeOffloadRecord } from './cache.js';
import { isValidJobId, safeFilename } from './torrent-parser.js';

const CHUNK_MAGIC = Buffer.from('FMOFF1', 'ascii');
const MANIFEST_MAGIC = Buffer.from('FMMAN1', 'ascii');
const FORMAT_VERSION = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CHUNK_HEADER_BYTES = CHUNK_MAGIC.length + 1 + 4 + 4 + IV_BYTES;
const MANIFEST_HEADER_BYTES = MANIFEST_MAGIC.length + 1 + SALT_BYTES + IV_BYTES;
const CHUNK_OVERHEAD_BYTES = CHUNK_HEADER_BYTES + TAG_BYTES;
const MANIFEST_OVERHEAD_BYTES = MANIFEST_HEADER_BYTES + TAG_BYTES;
const MANIFEST_ASSET_NAME = 'manifest.enc';
const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;
const JSON_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const UPLOAD_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
const JSON_TIMEOUT_MS = 30_000;
const UPLOAD_IDLE_TIMEOUT_MS = 10 * 60_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 5 * 60_000;
const UPLOAD_MAX_RETRIES = 2;
const UPLOAD_RETRY_DELAY_MS = 3_000;
const DELETE_TIMEOUT_MS = 10_000;
const PROGRESS_PERSIST_INTERVAL_MS = 1_000;
const MAX_REDIRECTS = 5;
const STREAM_CACHE_TTL_MS = 10 * 60_000;
const SIGNED_URL_TTL_MS = 3 * 60_000;
const STREAM_CACHE_MAX_ENTRIES = 50;
const USER_AGENT = 'freakymagnets-offload';
const GITHUB_API_VERSION = '2022-11-28';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const RESTORE_PART_FILENAME = 'restore.part';

export class OffloadError extends Error {
  constructor(message, { statusCode = 502, code = null } = {}) {
    super(message);
    this.name = 'OffloadError';
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

export function redactSecrets(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    if (text.includes(secret)) text = text.split(secret).join('[REDACTED]');
  }
  return text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]');
}

export function resolveOffloadConfig(config = {}) {
  const token = String(config.githubOffloadToken ?? '').trim();
  const repo = normalizeGithubOffloadRepo(config.githubOffloadRepo);
  const passphrase = String(config.githubOffloadPassphrase ?? '');
  const passphraseSet = passphrase.trim().length > 0;
  const chunkBytes = clampGithubOffloadChunkBytes(config.githubOffloadChunkBytes);
  const maxChunkBytes = GITHUB_OFFLOAD_MAX_CHUNK_BYTES;
  const apiUrl = String(config.githubOffloadApiUrl || GITHUB_OFFLOAD_DEFAULT_API_URL).trim().replace(/\/+$/, '')
    || GITHUB_OFFLOAD_DEFAULT_API_URL;
  const uploadsUrl = String(config.githubOffloadUploadsUrl || GITHUB_OFFLOAD_DEFAULT_UPLOADS_URL).trim().replace(/\/+$/, '')
    || GITHUB_OFFLOAD_DEFAULT_UPLOADS_URL;

  const missing = [];
  if (!token) missing.push('GITHUB_OFFLOAD_TOKEN');
  if (!repo) missing.push('GITHUB_OFFLOAD_REPO');
  if (!passphraseSet) missing.push('GITHUB_OFFLOAD_PASSPHRASE');

  let reason = null;
  if (missing.length > 0) {
    reason = `Missing environment variable${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`;
  } else if (!REPO_RE.test(repo)) {
    reason = 'GITHUB_OFFLOAD_REPO must be in owner/name format';
  }
  const configured = missing.length === 0 && REPO_RE.test(repo);

  return {
    token,
    repo,
    passphrase,
    chunkBytes,
    maxChunkBytes,
    apiUrl,
    uploadsUrl,
    configured,
    reason,
  };
}

export function chunkAssetName(index) {
  return `chunk-${String(index).padStart(4, '0')}.enc`;
}

export function planOffloadChunks(sizeBytes, chunkBytes = GITHUB_OFFLOAD_DEFAULT_CHUNK_BYTES) {
  const total = Math.max(0, Math.floor(Number(sizeBytes) || 0));
  const limit = clampGithubOffloadChunkBytes(chunkBytes);
  const chunkCount = Math.max(1, Math.ceil(total / limit));
  const chunks = [];
  let offset = 0;
  for (let index = 0; index < chunkCount; index += 1) {
    const plaintextBytes = Math.min(limit, total - offset);
    chunks.push({ index, offset, plaintextBytes });
    offset += plaintextBytes;
  }
  return { chunkBytes: limit, chunkCount, chunks };
}

export function deriveOffloadKey(passphrase, salt) {
  return crypto.scryptSync(passphrase, salt, 32);
}

export function chunkAad(id, chunkIndex, chunkCount) {
  return Buffer.from(`fm-offload:v1:${id}:${chunkIndex}:${chunkCount}`, 'utf8');
}

export function manifestAad(id) {
  return Buffer.from(`fm-offload:v1:${id}:manifest`, 'utf8');
}

export function buildChunkHeader({ chunkIndex, chunkCount, iv }) {
  const header = Buffer.alloc(CHUNK_HEADER_BYTES);
  CHUNK_MAGIC.copy(header, 0);
  header.writeUInt8(FORMAT_VERSION, 6);
  header.writeUInt32BE(chunkIndex, 7);
  header.writeUInt32BE(chunkCount, 11);
  iv.copy(header, 15);
  return header;
}

export function buildManifestHeader({ salt, iv }) {
  const header = Buffer.alloc(MANIFEST_HEADER_BYTES);
  MANIFEST_MAGIC.copy(header, 0);
  header.writeUInt8(FORMAT_VERSION, 6);
  salt.copy(header, 7);
  iv.copy(header, 7 + SALT_BYTES);
  return header;
}

export function encryptManifestBuffer({ key, id, salt, manifest, iv = crypto.randomBytes(IV_BYTES) }) {
  const header = buildManifestHeader({ salt, iv });
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(manifestAad(id));
  const plaintext = Buffer.from(JSON.stringify(manifest), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, ciphertext, cipher.getAuthTag()]);
}

function validateManifest(manifest, expectedId) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new OffloadError('Manifest payload is malformed');
  }
  if (manifest.v !== 1) throw new OffloadError(`Unsupported manifest version: ${manifest.v}`);
  if (manifest.id !== expectedId) throw new OffloadError('Manifest belongs to a different file');
  if (typeof manifest.filename !== 'string' || !manifest.filename) {
    throw new OffloadError('Manifest is missing filename');
  }
  const sizeBytes = Number(manifest.sizeBytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes < 0) throw new OffloadError('Manifest has an invalid sizeBytes');
  if (typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(manifest.sha256)) {
    throw new OffloadError('Manifest has an invalid sha256');
  }
  const chunkBytes = Number(manifest.chunkBytes);
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0) throw new OffloadError('Manifest has an invalid chunkBytes');
  if (typeof manifest.salt !== 'string' || !manifest.salt) throw new OffloadError('Manifest is missing salt');
  if (!Array.isArray(manifest.chunks) || manifest.chunks.length === 0) {
    throw new OffloadError('Manifest has no chunks');
  }
  if (manifest.chunks.length > 0xffffffff) throw new OffloadError('Manifest has too many chunks');
  let totalPlaintext = 0;
  for (let index = 0; index < manifest.chunks.length; index += 1) {
    const chunk = manifest.chunks[index];
    if (!chunk || typeof chunk !== 'object') throw new OffloadError('Manifest chunk entry is malformed');
    if (chunk.index !== index) throw new OffloadError('Manifest chunk indexes are not sequential');
    if (chunk.name !== chunkAssetName(index)) throw new OffloadError(`Manifest chunk name is invalid for index ${index}`);
    const plaintextBytes = Number(chunk.plaintextBytes);
    if (!Number.isInteger(plaintextBytes) || plaintextBytes < 0) {
      throw new OffloadError(`Manifest chunk ${index} has invalid plaintextBytes`);
    }
    if (Number(chunk.ciphertextBytes) !== plaintextBytes + CHUNK_OVERHEAD_BYTES) {
      throw new OffloadError(`Manifest chunk ${index} has invalid ciphertextBytes`);
    }
    if (typeof chunk.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(chunk.sha256)) {
      throw new OffloadError(`Manifest chunk ${index} has invalid sha256`);
    }
    totalPlaintext += plaintextBytes;
  }
  if (totalPlaintext !== sizeBytes) throw new OffloadError('Manifest chunk sizes do not add up to sizeBytes');
  return manifest;
}

export function decryptManifestBuffer({ passphrase, id, buffer }) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MANIFEST_OVERHEAD_BYTES) {
    throw new OffloadError('Manifest asset is truncated or malformed');
  }
  if (!buffer.subarray(0, MANIFEST_MAGIC.length).equals(MANIFEST_MAGIC)) {
    throw new OffloadError('Manifest asset has an invalid magic header');
  }
  const version = buffer.readUInt8(MANIFEST_MAGIC.length);
  if (version !== FORMAT_VERSION) throw new OffloadError(`Unsupported offload manifest version: ${version}`);
  const salt = buffer.subarray(7, 7 + SALT_BYTES);
  const iv = buffer.subarray(7 + SALT_BYTES, MANIFEST_HEADER_BYTES);
  const tag = buffer.subarray(buffer.length - TAG_BYTES);
  const ciphertext = buffer.subarray(MANIFEST_HEADER_BYTES, buffer.length - TAG_BYTES);
  const key = deriveOffloadKey(passphrase, salt);
  let plaintext;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(manifestAad(id));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new OffloadError('Failed to decrypt manifest: wrong passphrase or tampered data');
  }
  let manifest;
  try {
    manifest = JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new OffloadError('Manifest payload is not valid JSON');
  }
  validateManifest(manifest, id);
  if (manifest.salt !== salt.toString('base64')) {
    throw new OffloadError('Manifest salt does not match its header');
  }
  return { manifest, salt, key };
}

/**
 * Streaming chunk encryption: header | AES-256-GCM ciphertext | tag.
 * Never buffers the whole chunk; `finalize()` yields the ciphertext sha256
 * once the stream has been fully consumed.
 */
export function buildEncryptedChunkStream({
  filePath,
  offset,
  plaintextBytes,
  key,
  id,
  chunkIndex,
  chunkCount,
  iv,
  onProgress = null,
  onPlaintext = null,
}) {
  const header = buildChunkHeader({ chunkIndex, chunkCount, iv });
  const hash = crypto.createHash('sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(chunkAad(id, chunkIndex, chunkCount));
  const fileStream = plaintextBytes > 0
    ? fs.createReadStream(filePath, { start: offset, end: offset + plaintextBytes - 1 })
    : null;
  let tag = null;
  let bytesRead = 0;
  let finalized = false;

  const stream = Readable.from((async function* generate() {
    try {
      hash.update(header);
      yield header;
      if (fileStream) {
        for await (const piece of fileStream) {
          bytesRead += piece.length;
          if (onPlaintext) onPlaintext(piece);
          if (onProgress) onProgress(bytesRead);
          const out = cipher.update(piece);
          if (out.length > 0) {
            hash.update(out);
            yield out;
          }
        }
      }
      const finalOut = cipher.final();
      if (finalOut.length > 0) {
        hash.update(finalOut);
        yield finalOut;
      }
      tag = cipher.getAuthTag();
      hash.update(tag);
      yield tag;
    } finally {
      if (fileStream && !fileStream.destroyed) fileStream.destroy();
    }
  })());

  return {
    stream,
    ciphertextBytes: plaintextBytes + CHUNK_OVERHEAD_BYTES,
    finalize() {
      if (finalized) throw new OffloadError('Chunk stream was already finalized');
      finalized = true;
      if (!tag) throw new OffloadError('Chunk stream did not complete');
      return { sha256: hash.digest('hex'), tag, bytesRead };
    },
  };
}

function wrapNetworkError(err) {
  if (err instanceof OffloadError) return err;
  const code = err?.code ? ` (${err.code})` : '';
  return new OffloadError(`GitHub request failed${code}: ${err?.message || err}`);
}

function githubHttpError(status, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed.message === 'string') detail = parsed.message;
  } catch {
    // non-JSON error body
  }
  const trimmedDetail = detail.replace(/\s+/g, ' ').trim().slice(0, 300);
  let message;
  if (status === 401) message = 'GitHub authentication failed (401)';
  else if (status === 403) message = 'GitHub request was forbidden (403)';
  else if (status === 404) message = 'GitHub resource was not found (404)';
  else if (status === 422) message = 'GitHub rejected the request (422)';
  else if (status === 429) message = 'GitHub rate limit exceeded (429)';
  else message = `GitHub request failed (${status})`;
  if (trimmedDetail) message += `: ${trimmedDetail}`;
  if (status === 401) message += '. Check GITHUB_OFFLOAD_TOKEN.';
  else if (status === 403 || status === 404) message += '. Check GITHUB_OFFLOAD_TOKEN permissions and GITHUB_OFFLOAD_REPO.';
  return new OffloadError(message, { statusCode: 502 });
}

function deleteHeaderCaseInsensitive(headers, name) {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

function stripSensitiveHeaders(headers) {
  const next = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') continue;
    next[key] = value;
  }
  return next;
}

function parseHttpUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OffloadError('Invalid GitHub URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OffloadError('Unsupported GitHub URL protocol');
  }
  return url;
}

function openRequest({ method, url, headers, body, timeoutMs = 0, idleTimeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = parseHttpUrl(url);
    } catch (err) {
      reject(err);
      return;
    }
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: false,
    });
    let settled = false;
    let timer = null;
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(wrapNetworkError(err));
    };
    req.on('error', fail);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        req.destroy(new OffloadError('GitHub request timed out'));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    }
    if (idleTimeoutMs > 0) {
      req.setTimeout(idleTimeoutMs, () => {
        req.destroy(new OffloadError('GitHub connection timed out'));
      });
    }
    req.on('response', (res) => {
      if (settled) return;
      settled = true;
      clearTimer();
      req.setTimeout(0);
      resolve({ req, res });
    });
    if (body === null || body === undefined) {
      req.end();
    } else if (typeof body === 'string' || Buffer.isBuffer(body)) {
      req.end(body);
    } else {
      body.on('error', (err) => {
        req.destroy(err);
      });
      body.pipe(req);
    }
  });
}

function readResponseBuffer(res, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value);
    };
    res.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        finish(new OffloadError('GitHub response was too large'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => finish(null, Buffer.concat(chunks)));
    res.on('error', (err) => finish(wrapNetworkError(err)));
    res.on('aborted', () => finish(new OffloadError('GitHub response was aborted')));
  });
}

async function httpJsonRequest({
  method,
  url,
  headers = {},
  body = null,
  bodyFactory = null,
  timeoutMs = JSON_TIMEOUT_MS,
  idleTimeoutMs = 0,
  maxResponseBytes = JSON_RESPONSE_MAX_BYTES,
}) {
  let currentUrl = url;
  let currentMethod = method;
  let currentHeaders = { ...headers };
  let currentBody = body;
  let useFactory = Boolean(bodyFactory);
  let redirects = 0;

  while (true) {
    let requestBody = null;
    if (useFactory) requestBody = bodyFactory();
    else if (currentBody !== null && currentBody !== undefined) requestBody = currentBody;
    try {
      const { req, res } = await openRequest({
        method: currentMethod,
        url: currentUrl,
        headers: currentHeaders,
        body: requestBody,
        timeoutMs,
        idleTimeoutMs,
      });
      const status = res.statusCode || 0;
      const location = res.headers.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && redirects < MAX_REDIRECTS) {
        redirects += 1;
        res.on('error', () => {});
        res.resume();
        if (requestBody && typeof requestBody.destroy === 'function') {
          try {
            requestBody.destroy();
          } catch {
            // ignore stream cleanup errors
          }
        }
        try {
          req.destroy();
        } catch {
          // ignore request cleanup errors
        }
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          throw new OffloadError('GitHub redirected to an unsupported URL');
        }
        if (nextUrl.origin !== new URL(currentUrl).origin) {
          currentHeaders = stripSensitiveHeaders(currentHeaders);
        }
        if (status === 303 || ((status === 301 || status === 302) && currentMethod !== 'GET' && currentMethod !== 'HEAD')) {
          currentMethod = 'GET';
          useFactory = false;
          currentBody = null;
          deleteHeaderCaseInsensitive(currentHeaders, 'content-type');
          deleteHeaderCaseInsensitive(currentHeaders, 'content-length');
        }
        currentUrl = nextUrl.toString();
        continue;
      }

      const buffer = await readResponseBuffer(res, maxResponseBytes);
      if (requestBody && typeof requestBody.destroy === 'function' && !requestBody.readableEnded) {
        try {
          requestBody.destroy();
        } catch {
          // ignore stream cleanup errors
        }
      }
      const text = buffer.toString('utf8');
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      return { status, headers: res.headers, text, json, url: currentUrl };
    } catch (err) {
      if (requestBody && typeof requestBody.destroy === 'function') {
        try {
          requestBody.destroy();
        } catch {
          // ignore stream cleanup errors
        }
      }
      throw wrapNetworkError(err);
    }
  }
}

async function httpStreamRequest({
  method = 'GET',
  url,
  headers = {},
  timeoutMs = 0,
  idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
}) {
  let currentUrl = url;
  let currentHeaders = { ...headers };
  let redirects = 0;
  while (true) {
    const { req, res } = await openRequest({
      method,
      url: currentUrl,
      headers: currentHeaders,
      body: null,
      timeoutMs,
      idleTimeoutMs,
    });
    const status = res.statusCode || 0;
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(status) && location && redirects < MAX_REDIRECTS) {
      redirects += 1;
      res.on('error', () => {});
      res.resume();
      try {
        req.destroy();
      } catch {
        // ignore request cleanup errors
      }
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new OffloadError('GitHub redirected to an unsupported URL');
      }
      if (nextUrl.origin !== new URL(currentUrl).origin) {
        currentHeaders = stripSensitiveHeaders(currentHeaders);
      }
      currentUrl = nextUrl.toString();
      continue;
    }
    if (status >= 400) {
      const buffer = await readResponseBuffer(res, JSON_RESPONSE_MAX_BYTES);
      throw githubHttpError(status, buffer.toString('utf8'));
    }
    if (status < 200 || status >= 300) {
      res.on('error', () => {});
      res.resume();
      throw new OffloadError(`Unexpected GitHub response status ${status}`);
    }
    return { res, req, url: currentUrl };
  }
}

export class OffloadManager {
  constructor({ cache, leecher = null, config = {}, logger = console } = {}) {
    this.cache = cache;
    this.leecher = leecher;
    this.config = config;
    this.logger = logger;
    this.queue = [];
    this.draining = false;
    this._lastPersistAt = 0;
    this._streamCache = new Map();
    if (this.leecher) {
      this.leecher.offloadManager = this;
    }
  }

  init() {
    const now = Date.now();
    let changed = false;
    for (const entry of this.cache.entries.values()) {
      const record = entry.offload;
      if (!record) continue;
      if (record.state === 'queued' || record.state === 'uploading') {
        entry.offload = this._makeRecord({
          ...record,
          state: 'error',
          progress: 0,
          uploadedBytes: 0,
          chunkIndex: 0,
          releaseTag: null,
          releaseUrl: null,
          error: 'Offload was interrupted by a server restart',
          updatedAt: now,
        });
        changed = true;
      } else if (record.state === 'restoring') {
        const entryDir = this.cache.resolveEntryDir(entry.id);
        if (entryDir) {
          try {
            fs.rmSync(path.join(entryDir, RESTORE_PART_FILENAME), { force: true });
          } catch {
            // ignore stale part cleanup failure
          }
        }
        entry.offload = this._makeRecord({
          ...record,
          state: 'offloaded',
          progress: 1,
          uploadedBytes: Math.max(0, Number(record.totalBytes) || 0),
          error: 'Restore was interrupted by a server restart',
          updatedAt: now,
        });
        changed = true;
      }
    }
    if (changed) {
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
    }
    return this;
  }

  _secrets() {
    return [
      this.config?.githubOffloadToken,
      this.config?.githubOffloadPassphrase,
    ].filter((value) => typeof value === 'string' && value.length > 0);
  }

  _redact(value) {
    return redactSecrets(value, this._secrets());
  }

  _logInfo(message) {
    try {
      this.logger?.log?.(`[github-offload] ${this._redact(message)}`);
    } catch {
      // ignore logger failures
    }
  }

  _logWarn(message) {
    try {
      this.logger?.warn?.(`[github-offload] ${this._redact(message)}`);
    } catch {
      // ignore logger failures
    }
  }

  _makeRecord(input = {}) {
    const state = OFFLOAD_STATES.includes(input.state) ? input.state : 'error';
    const progress = Number(input.progress);
    const totalBytes = Math.max(0, Math.floor(Number(input.totalBytes) || 0));
    let uploadedBytes = Math.max(0, Math.floor(Number(input.uploadedBytes) || 0));
    if (totalBytes > 0) uploadedBytes = Math.min(totalBytes, uploadedBytes);
    return {
      state,
      progress: Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0,
      uploadedBytes,
      totalBytes,
      chunkIndex: Math.max(0, Math.floor(Number(input.chunkIndex) || 0)),
      chunkCount: Math.max(0, Math.floor(Number(input.chunkCount) || 0)),
      releaseTag: typeof input.releaseTag === 'string' && input.releaseTag ? input.releaseTag : null,
      releaseUrl: typeof input.releaseUrl === 'string' && input.releaseUrl ? input.releaseUrl : null,
      error: typeof input.error === 'string' && input.error ? input.error : null,
      updatedAt: Number.isFinite(Number(input.updatedAt)) ? Math.floor(Number(input.updatedAt)) : Date.now(),
    };
  }

  _updateRecord(id, patch, { immediate = false } = {}) {
    const entry = this.cache.getEntry(id);
    if (!entry) return null;
    const current = entry.offload || {};
    const next = this._makeRecord({ ...current, ...patch, updatedAt: Date.now() });
    entry.offload = next;
    if (immediate) {
      this.cache.saveSync();
    } else {
      const now = Date.now();
      if (now - this._lastPersistAt >= PROGRESS_PERSIST_INTERVAL_MS) {
        this._lastPersistAt = now;
        this.cache.scheduleSave();
      }
    }
    return next;
  }

  getStatus() {
    const cfg = resolveOffloadConfig(this.config);
    return {
      configured: cfg.configured,
      repo: cfg.configured ? cfg.repo : null,
      chunkBytes: cfg.chunkBytes,
      maxChunkBytes: cfg.maxChunkBytes,
      reason: cfg.reason,
    };
  }

  _isConfiguredOrThrow() {
    const cfg = resolveOffloadConfig(this.config);
    if (!cfg.configured) {
      throw new OffloadError(cfg.reason || 'GitHub offload is not configured', {
        statusCode: 400,
        code: 'OFFLOAD_NOT_CONFIGURED',
      });
    }
    return cfg;
  }

  requestOffload(id) {
    const cfg = this._isConfiguredOrThrow();
    if (!isValidJobId(id)) throw new OffloadError('Invalid cache/job ID', { statusCode: 400 });
    const entry = this.cache.getEntry(id);
    const job = this.leecher?.jobs?.get(id) || null;
    if (!entry && !job) throw new OffloadError('Job not found', { statusCode: 404 });
    if (job && job.status !== 'ready') {
      throw new OffloadError(`Job is not ready to offload (status: ${job.status})`, { statusCode: 409 });
    }
    if (!entry) throw new OffloadError('Cache entry not found', { statusCode: 404 });
    if (entry.status !== 'ready') {
      throw new OffloadError(`Job is not ready to offload (status: ${entry.status})`, { statusCode: 409 });
    }
    const existing = entry.offload;
    if (existing) {
      if (existing.state === 'offloaded') {
        throw new OffloadError('File is already offloaded to GitHub', { statusCode: 409 });
      }
      if (existing.state === 'queued' || existing.state === 'uploading') {
        throw new OffloadError('File is already queued for offload', { statusCode: 409 });
      }
      if (existing.state === 'restoring') {
        throw new OffloadError('File is currently being restored', { statusCode: 409 });
      }
    }
    const filePath = this.cache.resolveEntryFile(entry);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new OffloadError('Local file is missing; cannot offload', { statusCode: 409 });
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      throw new OffloadError(`Cannot read local file: ${err.message}`, { statusCode: 409 });
    }
    const totalBytes = stat.size;
    const plan = planOffloadChunks(totalBytes, cfg.chunkBytes);
    const record = this._updateRecord(id, {
      state: 'queued',
      progress: 0,
      uploadedBytes: 0,
      totalBytes,
      chunkIndex: 0,
      chunkCount: plan.chunkCount,
      releaseTag: null,
      releaseUrl: null,
      error: null,
    }, { immediate: true });
    this._enqueue({ kind: 'offload', id });
    return sanitizeOffloadRecord(record);
  }

  requestOffloadAll() {
    const cfg = this._isConfiguredOrThrow();
    const queued = [];
    for (const entry of this.cache.listEntries()) {
      if (entry.status !== 'ready') continue;
      const existing = entry.offload;
      if (existing) {
        if (existing.state === 'offloaded' || existing.state === 'queued'
          || existing.state === 'uploading' || existing.state === 'restoring') {
          continue;
        }
      }
      const filePath = this.cache.resolveEntryFile(entry);
      if (!filePath || !fs.existsSync(filePath)) continue;
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      const plan = planOffloadChunks(stat.size, cfg.chunkBytes);
      this._updateRecord(entry.id, {
        state: 'queued',
        progress: 0,
        uploadedBytes: 0,
        totalBytes: stat.size,
        chunkIndex: 0,
        chunkCount: plan.chunkCount,
        releaseTag: null,
        releaseUrl: null,
        error: null,
      }, { immediate: true });
      this._enqueue({ kind: 'offload', id: entry.id });
      queued.push(entry.id);
    }
    return queued;
  }

  requestRestore(id) {
    this._isConfiguredOrThrow();
    if (!isValidJobId(id)) throw new OffloadError('Invalid cache/job ID', { statusCode: 400 });
    const entry = this.cache.getEntry(id);
    if (!entry) throw new OffloadError('Job not found', { statusCode: 404 });
    const record = entry.offload;
    if (!record) throw new OffloadError('File is not stored on GitHub', { statusCode: 409 });
    if (record.state !== 'offloaded') {
      if (record.state === 'error') {
        throw new OffloadError('Offload did not complete; nothing to restore from GitHub', { statusCode: 409 });
      }
      if (record.state === 'restoring') {
        throw new OffloadError('File is already being restored', { statusCode: 409 });
      }
      throw new OffloadError(`File cannot be restored while offload state is "${record.state}"`, { statusCode: 409 });
    }
    if (!record.releaseTag) {
      throw new OffloadError('Offload record has no GitHub release tag', { statusCode: 409 });
    }
    const next = this._updateRecord(id, {
      state: 'restoring',
      progress: 0,
      uploadedBytes: 0,
      chunkIndex: 0,
      error: null,
    }, { immediate: true });
    this._enqueue({ kind: 'restore', id });
    return sanitizeOffloadRecord(next);
  }

  _enqueue(task) {
    this.queue.push(task);
    if (this.draining) return;
    this.draining = true;
    void this._drainLoop();
  }

  async _drainLoop() {
    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        try {
          if (task.kind === 'offload') await this._runOffload(task.id);
          else if (task.kind === 'restore') await this._runRestore(task.id);
        } catch (err) {
          this._logWarn(`task ${task.kind} ${task.id} failed: ${this._redact(err?.message || err)}`);
        }
      }
    } finally {
      this.draining = false;
      if (this.queue.length > 0) {
        this.draining = true;
        void this._drainLoop();
      }
    }
  }

  _failOffload(id, message) {
    const entry = this.cache.getEntry(id);
    if (!entry) return;
    const current = entry.offload || {};
    entry.offload = this._makeRecord({
      ...current,
      state: 'error',
      progress: 0,
      uploadedBytes: 0,
      chunkIndex: 0,
      releaseTag: null,
      releaseUrl: null,
      error: this._redact(message),
      updatedAt: Date.now(),
    });
    this.cache.saveSync();
  }

  _failRestore(id, message) {
    const entry = this.cache.getEntry(id);
    if (!entry) return;
    const current = entry.offload || {};
    const totalBytes = Math.max(0, Math.floor(Number(current.totalBytes) || 0));
    entry.offload = this._makeRecord({
      ...current,
      state: 'offloaded',
      progress: 1,
      uploadedBytes: totalBytes,
      error: this._redact(message),
      updatedAt: Date.now(),
    });
    this.cache.saveSync();
  }

  _githubHeaders(cfg, extra = {}) {
    return {
      Authorization: `Bearer ${cfg.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': USER_AGENT,
      ...extra,
    };
  }

  async _createRelease({ tag, name, body }) {
    const cfg = resolveOffloadConfig(this.config);
    const url = `${cfg.apiUrl}/repos/${cfg.repo}/releases`;
    const payload = JSON.stringify({
      tag_name: tag,
      name,
      body,
      draft: false,
      prerelease: false,
    });
    const res = await httpJsonRequest({
      method: 'POST',
      url,
      headers: this._githubHeaders(cfg, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      }),
      body: payload,
      timeoutMs: JSON_TIMEOUT_MS,
    });
    if (res.status !== 201 && res.status !== 200) throw githubHttpError(res.status, res.text);
    if (!res.json || !Number.isFinite(Number(res.json.id))) {
      throw new OffloadError('GitHub did not return a release id');
    }
    return res.json;
  }

  async _uploadAsset({ releaseId, assetName, contentLength, bodyFactory }) {
    const cfg = resolveOffloadConfig(this.config);
    const url = `${cfg.uploadsUrl}/repos/${cfg.repo}/releases/${encodeURIComponent(releaseId)}/assets?name=${encodeURIComponent(assetName)}`;
    let lastErr = null;
    for (let attempt = 0; attempt <= UPLOAD_MAX_RETRIES; attempt += 1) {
      try {
        const res = await httpJsonRequest({
          method: 'POST',
          url,
          headers: this._githubHeaders(cfg, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(contentLength),
          }),
          bodyFactory,
          timeoutMs: 0,
          idleTimeoutMs: UPLOAD_IDLE_TIMEOUT_MS,
          maxResponseBytes: UPLOAD_RESPONSE_MAX_BYTES,
        });
        if (res.status === 201 || res.status === 200 || res.status === 202) {
          return res.json || {};
        }
        const err = githubHttpError(res.status, res.text);
        if ([502, 503, 504].includes(res.status) && attempt < UPLOAD_MAX_RETRIES) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, UPLOAD_RETRY_DELAY_MS * (attempt + 1)));
          continue;
        }
        throw err;
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof OffloadError
          && /timed out|connection reset|socket hang up|aborted/i.test(err.message);
        if (retryable && attempt < UPLOAD_MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, UPLOAD_RETRY_DELAY_MS * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new OffloadError(`Failed to upload ${assetName}`);
  }

  async _getReleaseByTag(tag) {
    const cfg = resolveOffloadConfig(this.config);
    const url = `${cfg.apiUrl}/repos/${cfg.repo}/releases/tags/${encodeURIComponent(tag)}`;
    const res = await httpJsonRequest({
      method: 'GET',
      url,
      headers: this._githubHeaders(cfg),
      timeoutMs: JSON_TIMEOUT_MS,
    });
    if (res.status === 404) {
      throw new OffloadError(`Remote release ${tag} was not found on GitHub`, { statusCode: 404 });
    }
    if (res.status !== 200) throw githubHttpError(res.status, res.text);
    if (!res.json || typeof res.json !== 'object') {
      throw new OffloadError('GitHub returned an invalid release payload');
    }
    return res.json;
  }

  async _deleteReleaseById(releaseId) {
    const cfg = resolveOffloadConfig(this.config);
    if (!cfg.configured || releaseId === null || releaseId === undefined) return false;
    const url = `${cfg.apiUrl}/repos/${cfg.repo}/releases/${encodeURIComponent(releaseId)}`;
    try {
      const res = await httpJsonRequest({
        method: 'DELETE',
        url,
        headers: this._githubHeaders(cfg),
        timeoutMs: DELETE_TIMEOUT_MS,
      });
      return res.status === 204 || res.status === 200 || res.status === 404;
    } catch (err) {
      this._logWarn(`failed to delete remote release ${releaseId}: ${this._redact(err?.message || err)}`);
      return false;
    }
  }

  async deleteRemoteRelease(record) {
    const cfg = resolveOffloadConfig(this.config);
    if (!cfg.configured || !record || typeof record.releaseTag !== 'string' || !record.releaseTag) return false;
    for (const [entryId, ctx] of this._streamCache.entries()) {
      if (ctx.releaseTag === record.releaseTag) this._streamCache.delete(entryId);
    }
    try {
      const release = await this._getReleaseByTag(record.releaseTag);
      if (!release || release.id === undefined || release.id === null) return false;
      return await this._deleteReleaseById(release.id);
    } catch (err) {
      this._logWarn(`remote release cleanup failed for ${record.releaseTag}: ${this._redact(err?.message || err)}`);
      return false;
    }
  }

  async _downloadAssetBuffer(asset, { maxBytes }) {
    if (!asset || asset.id === undefined || asset.id === null) {
      throw new OffloadError(`Remote asset ${asset?.name || ''} has no id`);
    }
    const cfg = resolveOffloadConfig(this.config);
    const url = `${cfg.apiUrl}/repos/${cfg.repo}/releases/assets/${encodeURIComponent(asset.id)}`;
    const { res } = await httpStreamRequest({
      url,
      headers: this._githubHeaders(cfg, { Accept: 'application/octet-stream' }),
      timeoutMs: 0,
      idleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
    });
    try {
      return await readResponseBuffer(res, maxBytes);
    } catch (err) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  async _downloadAndDecryptChunk({ asset, chunk, manifest, key, id, write }) {
    if (!asset || asset.id === undefined || asset.id === null) {
      throw new OffloadError(`Remote asset ${chunk.name} has no id`);
    }
    const remoteSize = Number(asset.size);
    if (!Number.isFinite(remoteSize) || remoteSize !== chunk.ciphertextBytes) {
      throw new OffloadError(
        `${chunk.name}: remote asset size ${asset.size} does not match manifest (${chunk.ciphertextBytes})`,
      );
    }
    const cfg = resolveOffloadConfig(this.config);
    const url = `${cfg.apiUrl}/repos/${cfg.repo}/releases/assets/${encodeURIComponent(asset.id)}`;
    const { res } = await httpStreamRequest({
      url,
      headers: this._githubHeaders(cfg, { Accept: 'application/octet-stream' }),
      timeoutMs: 0,
      idleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
    });

    const assetHash = crypto.createHash('sha256');
    let totalReceived = 0;
    let headerBuf = Buffer.alloc(0);
    let decipher = null;
    let pending = Buffer.alloc(0);
    let plaintextWritten = 0;

    const feedPlaintext = (out) => {
      if (out.length === 0) return;
      plaintextWritten += out.length;
      if (plaintextWritten > chunk.plaintextBytes) {
        throw new OffloadError(`${chunk.name}: decrypted data exceeds expected size`);
      }
      write(out);
    };

    try {
      await new Promise((resolve, reject) => {
        let done = false;
        const finish = (err) => {
          if (done) return;
          done = true;
          if (err) reject(err);
          else resolve();
        };
        res.on('data', (data) => {
          try {
            assetHash.update(data);
            totalReceived += data.length;
            if (totalReceived > chunk.ciphertextBytes) {
              throw new OffloadError(`${chunk.name}: received more bytes than expected`);
            }
            let buf = data;
            if (decipher === null) {
              headerBuf = headerBuf.length > 0 ? Buffer.concat([headerBuf, buf]) : buf;
              if (headerBuf.length < CHUNK_HEADER_BYTES) return;
              if (!headerBuf.subarray(0, CHUNK_MAGIC.length).equals(CHUNK_MAGIC)) {
                throw new OffloadError(`${chunk.name}: invalid chunk header`);
              }
              const version = headerBuf.readUInt8(CHUNK_MAGIC.length);
              if (version !== FORMAT_VERSION) {
                throw new OffloadError(`${chunk.name}: unsupported chunk version ${version}`);
              }
              const chunkIndex = headerBuf.readUInt32BE(7);
              const chunkCount = headerBuf.readUInt32BE(11);
              if (chunkIndex !== chunk.index || chunkCount !== manifest.chunks.length) {
                throw new OffloadError(`${chunk.name}: chunk index/count mismatch`);
              }
              const iv = Buffer.from(headerBuf.subarray(15, 15 + IV_BYTES));
              decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
              decipher.setAAD(chunkAad(id, chunk.index, manifest.chunks.length));
              buf = headerBuf.subarray(CHUNK_HEADER_BYTES);
              headerBuf = null;
              if (buf.length === 0) return;
            }
            pending = pending.length > 0 ? Buffer.concat([pending, buf]) : buf;
            if (pending.length > TAG_BYTES) {
              const feed = pending.subarray(0, pending.length - TAG_BYTES);
              pending = Buffer.from(pending.subarray(pending.length - TAG_BYTES));
              feedPlaintext(decipher.update(feed));
            }
          } catch (err) {
            finish(err);
            try {
              res.destroy();
            } catch {
              // ignore
            }
          }
        });
        res.on('end', () => finish(null));
        res.on('error', (err) => finish(wrapNetworkError(err)));
        res.on('aborted', () => finish(new OffloadError(`${chunk.name}: download was aborted`)));
      });

      if (!decipher) throw new OffloadError(`${chunk.name}: asset is too short`);
      if (totalReceived !== chunk.ciphertextBytes) {
        throw new OffloadError(
          `${chunk.name}: received ${totalReceived} bytes, expected ${chunk.ciphertextBytes}`,
        );
      }
      const digest = assetHash.digest('hex');
      if (digest !== chunk.sha256) {
        throw new OffloadError(`${chunk.name}: ciphertext checksum mismatch`);
      }
      let finalOut;
      try {
        decipher.setAuthTag(pending);
        finalOut = decipher.final();
      } catch {
        throw new OffloadError(`${chunk.name}: failed to decrypt (wrong passphrase or tampered data)`);
      }
      feedPlaintext(finalOut);
      if (plaintextWritten !== chunk.plaintextBytes) {
        throw new OffloadError(
          `${chunk.name}: decrypted ${plaintextWritten} bytes, expected ${chunk.plaintextBytes}`,
        );
      }
    } finally {
      if (!res.destroyed) res.destroy();
    }
  }

  async _runOffload(id) {
    const cfg = resolveOffloadConfig(this.config);
    const entry = this.cache.getEntry(id);
    if (!entry) return;
    if (entry.offload?.state === 'offloaded') return;
    if (!cfg.configured) {
      this._failOffload(id, cfg.reason || 'GitHub offload is not configured');
      return;
    }
    const filePath = this.cache.resolveEntryFile(entry);
    if (!filePath || !fs.existsSync(filePath)) {
      this._failOffload(id, 'Local file is missing; cannot offload');
      return;
    }
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      this._failOffload(id, `Cannot read local file: ${err.message}`);
      return;
    }
    const sizeBytes = stat.size;
    const filename = entry.filename || path.basename(filePath);
    const plan = planOffloadChunks(sizeBytes, cfg.chunkBytes);
    const salt = crypto.randomBytes(SALT_BYTES);
    const key = deriveOffloadKey(cfg.passphrase, salt);
    const createdAt = Date.now();
    const releaseTag = `offload-${id}-${createdAt}`;
    const releaseName = `offload ${id}`;
    const releaseBody = JSON.stringify({ fmOffload: 1, id, chunks: plan.chunkCount });
    let releaseId = null;

    try {
      this._updateRecord(id, {
        state: 'uploading',
        progress: 0,
        uploadedBytes: 0,
        totalBytes: sizeBytes,
        chunkIndex: 0,
        chunkCount: plan.chunkCount,
        releaseTag,
        releaseUrl: null,
        error: null,
      }, { immediate: true });

      const release = await this._createRelease({ tag: releaseTag, name: releaseName, body: releaseBody });
      releaseId = release.id;
      const releaseUrl = typeof release.html_url === 'string' && release.html_url ? release.html_url : null;
      this._updateRecord(id, { releaseUrl }, { immediate: true });

      const fileHash = crypto.createHash('sha256');
      const manifestChunks = [];
      for (const chunk of plan.chunks) {
        if (!this.cache.getEntry(id)) throw new OffloadError('Cache entry was removed during offload');
        const iv = crypto.randomBytes(IV_BYTES);
        const assetName = chunkAssetName(chunk.index);
        const ciphertextBytes = chunk.plaintextBytes + CHUNK_OVERHEAD_BYTES;
        let streamState = null;
        let hashedInChunk = 0;
        const asset = await this._uploadAsset({
          releaseId,
          assetName,
          contentLength: ciphertextBytes,
          bodyFactory: () => {
            let attemptOffset = 0;
            streamState = buildEncryptedChunkStream({
              filePath,
              offset: chunk.offset,
              plaintextBytes: chunk.plaintextBytes,
              key,
              id,
              chunkIndex: chunk.index,
              chunkCount: plan.chunkCount,
              iv,
              onPlaintext: (piece) => {
                const start = attemptOffset;
                attemptOffset += piece.length;
                if (attemptOffset <= hashedInChunk) return;
                const fresh = start < hashedInChunk ? piece.subarray(hashedInChunk - start) : piece;
                fileHash.update(fresh);
                hashedInChunk += fresh.length;
              },
              onProgress: (bytesRead) => {
                const uploadedBytes = chunk.offset + bytesRead;
                this._updateRecord(id, {
                  uploadedBytes,
                  progress: sizeBytes > 0
                    ? Math.min(1, uploadedBytes / sizeBytes)
                    : Math.min(1, chunk.index / plan.chunkCount),
                  chunkIndex: chunk.index,
                });
              },
            });
            return streamState.stream;
          },
        });
        const actualSize = Number(asset?.size);
        if (!Number.isFinite(actualSize) || actualSize !== ciphertextBytes) {
          throw new OffloadError(
            `GitHub stored ${assetName} with size ${asset?.size}, expected ${ciphertextBytes}`,
          );
        }
        if (!streamState) throw new OffloadError(`Upload of ${assetName} did not stream any data`);
        const { sha256 } = streamState.finalize();
        manifestChunks.push({
          index: chunk.index,
          name: assetName,
          plaintextBytes: chunk.plaintextBytes,
          ciphertextBytes,
          sha256,
        });
        this._updateRecord(id, {
          uploadedBytes: chunk.offset + chunk.plaintextBytes,
          progress: sizeBytes > 0
            ? Math.min(1, (chunk.offset + chunk.plaintextBytes) / sizeBytes)
            : (chunk.index + 1) / plan.chunkCount,
          chunkIndex: chunk.index,
        });
      }

      const plaintextSha256 = fileHash.digest('hex');
      const manifest = {
        v: 1,
        id,
        filename,
        sizeBytes,
        sha256: plaintextSha256,
        createdAt,
        chunkBytes: plan.chunkBytes,
        salt: salt.toString('base64'),
        chunks: manifestChunks,
      };
      const manifestBuffer = encryptManifestBuffer({ key, id, salt, manifest });
      const manifestAsset = await this._uploadAsset({
        releaseId,
        assetName: MANIFEST_ASSET_NAME,
        contentLength: manifestBuffer.length,
        bodyFactory: () => Readable.from([manifestBuffer]),
      });
      const manifestSize = Number(manifestAsset?.size);
      if (!Number.isFinite(manifestSize) || manifestSize !== manifestBuffer.length) {
        throw new OffloadError(
          `GitHub stored ${MANIFEST_ASSET_NAME} with size ${manifestAsset?.size}, expected ${manifestBuffer.length}`,
        );
      }

      const entryNow = this.cache.getEntry(id);
      if (!entryNow) throw new OffloadError('Cache entry was removed during offload');
      try {
        if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
      } catch (err) {
        throw new OffloadError(`Uploaded to GitHub but failed to delete local file: ${err.message}`);
      }

      this.cache.upsertEntry({ id, sizeBytes: 0, status: 'ready' });
      const updatedEntry = this.cache.getEntry(id);
      updatedEntry.offload = this._makeRecord({
        state: 'offloaded',
        progress: 1,
        uploadedBytes: sizeBytes,
        totalBytes: sizeBytes,
        chunkIndex: plan.chunkCount - 1,
        chunkCount: plan.chunkCount,
        releaseTag,
        releaseUrl,
        error: null,
        updatedAt: Date.now(),
      });
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
      this.leecher?.onEntryOffloaded?.(id);
      this._logInfo(`offloaded ${id} (${sizeBytes} bytes) to ${cfg.repo}@${releaseTag}`);
    } catch (err) {
      const message = this._redact(err?.message || err);
      if (releaseId !== null) {
        try {
          await this._deleteReleaseById(releaseId);
        } catch {
          // best-effort cleanup
        }
      }
      this._failOffload(id, message);
      this._logWarn(`offload failed for ${id}: ${message}`);
    }
  }

  _restoreTargetRelativePath(entry, manifest) {
    const existingRel = typeof entry.relativeFilePath === 'string' ? entry.relativeFilePath.trim() : '';
    if (existingRel) {
      const entryDir = this.cache.resolveEntryDir(entry.id);
      if (entryDir) {
        const candidate = path.resolve(entryDir, existingRel);
        if (isPathInside(entryDir, candidate)) return existingRel;
      }
    }
    return safeFilename(manifest.filename || entry.filename || `${entry.id}.bin`, `${entry.id}.bin`);
  }

  async _runRestore(id) {
    const cfg = resolveOffloadConfig(this.config);
    const entry = this.cache.getEntry(id);
    if (!entry) return;
    const record = entry.offload;
    if (!record || record.state !== 'restoring') return;
    if (!cfg.configured) {
      this._failRestore(id, cfg.reason || 'GitHub offload is not configured');
      return;
    }
    if (!record.releaseTag) {
      this._failRestore(id, 'Offload record has no GitHub release tag');
      return;
    }
    let partPath = null;
    let fd = null;
    try {
      const release = await this._getReleaseByTag(record.releaseTag);
      const assets = Array.isArray(release.assets) ? release.assets : [];
      const assetsByName = new Map();
      for (const asset of assets) {
        if (asset && typeof asset.name === 'string') assetsByName.set(asset.name, asset);
      }
      const manifestAsset = assetsByName.get(MANIFEST_ASSET_NAME);
      if (!manifestAsset) throw new OffloadError('Remote release is missing manifest.enc');
      const manifestBuffer = await this._downloadAssetBuffer(manifestAsset, { maxBytes: MANIFEST_MAX_BYTES });
      const { manifest, key } = decryptManifestBuffer({ passphrase: cfg.passphrase, id, buffer: manifestBuffer });

      const entryDir = this.cache.resolveEntryDir(id);
      if (!entryDir) throw new OffloadError('Invalid cache entry directory');
      fs.mkdirSync(entryDir, { recursive: true });
      const relativeFilePath = this._restoreTargetRelativePath(entry, manifest);
      const targetPath = path.resolve(entryDir, relativeFilePath);
      if (!isPathInside(entryDir, targetPath)) throw new OffloadError('Invalid restore target path');
      partPath = path.join(entryDir, RESTORE_PART_FILENAME);
      fs.rmSync(partPath, { force: true });
      fd = fs.openSync(partPath, 'w');

      this._updateRecord(id, {
        state: 'restoring',
        progress: 0,
        uploadedBytes: 0,
        totalBytes: manifest.sizeBytes,
        chunkIndex: 0,
        chunkCount: manifest.chunks.length,
        error: null,
      }, { immediate: true });

      const fileHash = crypto.createHash('sha256');
      let bytesWritten = 0;
      for (const chunk of manifest.chunks) {
        if (!this.cache.getEntry(id)) throw new OffloadError('Cache entry was removed during restore');
        const asset = assetsByName.get(chunk.name);
        if (!asset) throw new OffloadError(`Remote release is missing ${chunk.name}`);
        await this._downloadAndDecryptChunk({
          asset,
          chunk,
          manifest,
          key,
          id,
          write: (out) => {
            if (out.length === 0) return;
            fs.writeSync(fd, out);
            bytesWritten += out.length;
            fileHash.update(out);
            this._updateRecord(id, {
              uploadedBytes: bytesWritten,
              progress: manifest.sizeBytes > 0
                ? Math.min(1, bytesWritten / manifest.sizeBytes)
                : (chunk.index + 1) / manifest.chunks.length,
              chunkIndex: chunk.index,
            });
          },
        });
        this._updateRecord(id, {
          uploadedBytes: bytesWritten,
          progress: manifest.sizeBytes > 0
            ? Math.min(1, bytesWritten / manifest.sizeBytes)
            : (chunk.index + 1) / manifest.chunks.length,
          chunkIndex: chunk.index,
        });
      }
      try {
        fs.fsyncSync(fd);
      } catch {
        // fsync is best-effort
      }
      fs.closeSync(fd);
      fd = null;

      if (bytesWritten !== manifest.sizeBytes) {
        throw new OffloadError(`Restored ${bytesWritten} bytes, expected ${manifest.sizeBytes}`);
      }
      const plaintextSha256 = fileHash.digest('hex');
      if (plaintextSha256 !== manifest.sha256) {
        throw new OffloadError('Restored file checksum does not match manifest');
      }
      if (!this.cache.getEntry(id)) throw new OffloadError('Cache entry was removed during restore');

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.renameSync(partPath, targetPath);
      partPath = null;

      this.cache.upsertEntry({
        id,
        filename: entry.filename || manifest.filename,
        relativeFilePath: entry.relativeFilePath || relativeFilePath,
        sizeBytes: manifest.sizeBytes,
        status: 'ready',
        error: null,
        offload: null,
      });
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
      this.invalidateStreamCache(id);
      this.leecher?.onEntryRestored?.(id, manifest.sizeBytes);
      this._logInfo(`restored ${id} (${manifest.sizeBytes} bytes) from ${cfg.repo}@${record.releaseTag}`);
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (partPath) {
        try {
          fs.rmSync(partPath, { force: true });
        } catch {
          // ignore
        }
      }
      const message = this._redact(err?.message || err);
      this._failRestore(id, message);
      this._logWarn(`restore failed for ${id}: ${message}`);
    }
  }

  /**
   * True when an offloaded entry can be streamed/downloaded straight from GitHub.
   */
  canStreamOffloaded(id) {
    const cfg = resolveOffloadConfig(this.config);
    if (!cfg.configured) return false;
    const entry = this.cache.getEntry(id);
    return Boolean(entry?.offload?.state === 'offloaded' && entry.offload.releaseTag);
  }

  /**
   * Clear any cached stream manifest/signed URLs for an entry (e.g. on delete/restore).
   */
  invalidateStreamCache(id) {
    this._streamCache.delete(id);
  }

  async _loadStreamContext(id) {
    const cfg = resolveOffloadConfig(this.config);
    if (!cfg.configured) {
      throw new OffloadError(cfg.reason || 'GitHub offload is not configured', { statusCode: 409 });
    }
    const entry = this.cache.getEntry(id);
    const record = entry?.offload;
    if (!entry || !record || record.state !== 'offloaded' || !record.releaseTag) {
      throw new OffloadError('File is not stored on GitHub', { statusCode: 404 });
    }

    const cached = this._streamCache.get(id);
    if (
      cached
      && cached.releaseTag === record.releaseTag
      && cached.expiresAt > Date.now()
    ) {
      return cached;
    }

    const release = await this._getReleaseByTag(record.releaseTag);
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const assetsByName = new Map();
    for (const asset of assets) {
      if (asset && typeof asset.name === 'string') assetsByName.set(asset.name, asset);
    }
    const manifestAsset = assetsByName.get(MANIFEST_ASSET_NAME);
    if (!manifestAsset) {
      throw new OffloadError('Remote release is missing manifest.enc', { statusCode: 502 });
    }
    const manifestBuffer = await this._downloadAssetBuffer(manifestAsset, { maxBytes: MANIFEST_MAX_BYTES });
    const { manifest, key } = decryptManifestBuffer({
      passphrase: cfg.passphrase,
      id,
      buffer: manifestBuffer,
    });

    const chunks = [];
    let offset = 0;
    for (const chunk of manifest.chunks) {
      const asset = assetsByName.get(chunk.name);
      if (!asset || asset.id === undefined || asset.id === null) {
        throw new OffloadError(`Remote release is missing ${chunk.name}`, { statusCode: 502 });
      }
      chunks.push({
        index: chunk.index,
        name: chunk.name,
        offset,
        plaintextBytes: chunk.plaintextBytes,
        ciphertextBytes: chunk.ciphertextBytes,
        assetId: asset.id,
        iv: null,
      });
      offset += chunk.plaintextBytes;
    }

    if (this._streamCache.size >= STREAM_CACHE_MAX_ENTRIES) {
      const oldestKey = this._streamCache.keys().next().value;
      if (oldestKey !== undefined) this._streamCache.delete(oldestKey);
    }

    const ctx = {
      id,
      releaseTag: record.releaseTag,
      manifest,
      key,
      chunks,
      totalSize: manifest.sizeBytes,
      filename: entry.filename || manifest.filename,
      signedUrls: new Map(),
      expiresAt: Date.now() + STREAM_CACHE_TTL_MS,
    };
    this._streamCache.set(id, ctx);
    return ctx;
  }

  async _resolveAssetUrl(assetId, ctx, { forceRefresh = false } = {}) {
    const cached = ctx.signedUrls.get(assetId);
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      return cached;
    }
    const cfg = resolveOffloadConfig(this.config);
    const apiAssetUrl = `${cfg.apiUrl}/repos/${cfg.repo}/releases/assets/${encodeURIComponent(assetId)}`;
    const { req, res } = await openRequest({
      method: 'GET',
      url: apiAssetUrl,
      headers: this._githubHeaders(cfg, { Accept: 'application/octet-stream' }),
      body: null,
      timeoutMs: JSON_TIMEOUT_MS,
    });
    const status = res.statusCode || 0;
    const location = res.headers.location;
    res.on('error', () => {});
    res.resume();
    try { req.destroy(); } catch { /* ignore */ }

    if ([301, 302, 303, 307, 308].includes(status) && location) {
      const nextUrl = new URL(location, apiAssetUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new OffloadError('GitHub redirected to an unsupported URL', { statusCode: 502 });
      }
      const sameOrigin = nextUrl.origin === new URL(apiAssetUrl).origin;
      const resolved = {
        url: nextUrl.toString(),
        sameOrigin,
        expiresAt: Date.now() + SIGNED_URL_TTL_MS,
      };
      ctx.signedUrls.set(assetId, resolved);
      return resolved;
    }
    if (status >= 200 && status < 300) {
      const resolved = {
        url: apiAssetUrl,
        sameOrigin: true,
        expiresAt: Date.now() + SIGNED_URL_TTL_MS,
      };
      ctx.signedUrls.set(assetId, resolved);
      return resolved;
    }
    throw githubHttpError(status, '');
  }

  async _openAssetRange(chunk, ctx, byteStart, byteEnd, { retry = true } = {}) {
    const cfg = resolveOffloadConfig(this.config);
    const resolved = await this._resolveAssetUrl(chunk.assetId, ctx, { forceRefresh: !retry });
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/octet-stream',
      Range: `bytes=${byteStart}-${byteEnd}`,
    };
    if (resolved.sameOrigin) {
      headers.Authorization = `Bearer ${cfg.token}`;
      headers['X-GitHub-Api-Version'] = GITHUB_API_VERSION;
    }
    const { req, res } = await openRequest({
      method: 'GET',
      url: resolved.url,
      headers,
      body: null,
      timeoutMs: 0,
      idleTimeoutMs: DOWNLOAD_IDLE_TIMEOUT_MS,
    });
    const status = res.statusCode || 0;
    if (retry && (status === 403 || status === 404)) {
      res.on('error', () => {});
      res.resume();
      try { req.destroy(); } catch { /* ignore */ }
      return this._openAssetRange(chunk, ctx, byteStart, byteEnd, { retry: false });
    }
    if (status !== 200 && status !== 206) {
      const buf = await readResponseBuffer(res, JSON_RESPONSE_MAX_BYTES).catch(() => Buffer.alloc(0));
      try { req.destroy(); } catch { /* ignore */ }
      throw githubHttpError(status, buf.toString('utf8'));
    }
    return { req, res, status };
  }

  async _ensureChunkIv(chunk, ctx) {
    if (chunk.iv) return chunk.iv;
    const { req, res, status } = await this._openAssetRange(chunk, ctx, 0, CHUNK_HEADER_BYTES - 1);
    let headerBuf;
    try {
      headerBuf = await readResponseBuffer(res, status === 206 ? CHUNK_HEADER_BYTES : chunk.ciphertextBytes);
    } finally {
      try { req.destroy(); } catch { /* ignore */ }
    }
    const slice = headerBuf.subarray(0, CHUNK_HEADER_BYTES);
    if (slice.length < CHUNK_HEADER_BYTES || !slice.subarray(0, CHUNK_MAGIC.length).equals(CHUNK_MAGIC)) {
      throw new OffloadError(`${chunk.name}: invalid chunk header`);
    }
    if (slice.readUInt8(CHUNK_MAGIC.length) !== FORMAT_VERSION) {
      throw new OffloadError(`${chunk.name}: unsupported chunk version`);
    }
    chunk.iv = Buffer.from(slice.subarray(15, 15 + IV_BYTES));
    return chunk.iv;
  }

  /**
   * Prepare a direct, random-access decrypted byte stream over GitHub release
   * assets using AES-256-CTR (matching the inner keystream of AES-256-GCM).
   * Only the chunk bytes covering `[start, end]` are fetched from GitHub.
   */
  async openOffloadStream(id, { start = 0, end = null } = {}) {
    const ctx = await this._loadStreamContext(id);
    const totalSize = ctx.totalSize;
    const rangeStart = Math.max(0, Math.floor(Number(start) || 0));
    const rangeEnd = end === null || end === undefined
      ? totalSize - 1
      : Math.min(totalSize - 1, Math.floor(Number(end)));

    const createReadable = () => {
      let aborted = false;
      let activeReq = null;
      let activeRes = null;

      const stream = Readable.from((async function* generate(manager) {
        if (totalSize === 0 || rangeStart > rangeEnd) return;
        for (const chunk of ctx.chunks) {
          if (aborted) return;
          const chunkEnd = chunk.offset + chunk.plaintextBytes - 1;
          if (chunkEnd < rangeStart) continue;
          if (chunk.offset > rangeEnd) break;

          const relStart = Math.max(0, rangeStart - chunk.offset);
          const relEnd = Math.min(chunk.plaintextBytes - 1, rangeEnd - chunk.offset);
          const iv = await manager._ensureChunkIv(chunk, ctx);
          if (aborted) return;

          // AES-256-GCM with 12-byte IV uses J0 = IV || 1, payload block k uses counter k + 2.
          const blockIdx = Math.floor(relStart / 16);
          const alignedStart = blockIdx * 16;
          let toSkip = relStart - alignedStart;
          let remaining = relEnd - relStart + 1;

          const counterBlock = Buffer.alloc(16);
          iv.copy(counterBlock, 0);
          counterBlock.writeUInt32BE((blockIdx + 2) >>> 0, 12);

          const cipherStart = CHUNK_HEADER_BYTES + alignedStart;
          const cipherEnd = CHUNK_HEADER_BYTES + relEnd;
          const { req, res, status } = await manager._openAssetRange(chunk, ctx, cipherStart, cipherEnd);
          activeReq = req;
          activeRes = res;

          // If an upstream ignored Range and returned 200 from byte 0, skip header + alignedStart manually.
          let rawSkip = status === 200 ? cipherStart : 0;
          const decipher = crypto.createDecipheriv('aes-256-ctr', ctx.key, counterBlock);

          try {
            for await (const rawPiece of res) {
              if (aborted) return;
              let piece = rawPiece;
              if (rawSkip > 0) {
                if (piece.length <= rawSkip) {
                  rawSkip -= piece.length;
                  continue;
                }
                piece = piece.subarray(rawSkip);
                rawSkip = 0;
              }
              if (piece.length === 0) continue;
              let plain = decipher.update(piece);
              if (toSkip > 0) {
                if (plain.length <= toSkip) {
                  toSkip -= plain.length;
                  continue;
                }
                plain = plain.subarray(toSkip);
                toSkip = 0;
              }
              if (plain.length > remaining) {
                plain = plain.subarray(0, remaining);
              }
              if (plain.length > 0) {
                remaining -= plain.length;
                yield plain;
              }
              if (remaining <= 0) break;
            }
          } finally {
            if (activeRes && !activeRes.destroyed) activeRes.destroy();
            if (activeReq) {
              try { activeReq.destroy(); } catch { /* ignore */ }
            }
            activeReq = null;
            activeRes = null;
          }
        }
      })(this));

      const origDestroy = stream.destroy.bind(stream);
      stream.destroy = (err) => {
        aborted = true;
        if (activeRes && !activeRes.destroyed) activeRes.destroy();
        if (activeReq) {
          try { activeReq.destroy(); } catch { /* ignore */ }
        }
        return origDestroy(err);
      };
      return stream;
    };

    return {
      totalSize,
      filename: ctx.filename,
      start: rangeStart,
      end: rangeEnd,
      createReadable,
    };
  }
}

export default OffloadManager;
