// Freakymagnets — Multi-box storage pool coordinator.
// Manages peer storage nodes (server/storage-node.js), adjustable per-box GB quotas,
// lossless file moves between local cache and peer boxes, and transparent HTTP Range proxying.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { GiB } from './config.js';
import { isValidJobId, safeFilename } from './torrent-parser.js';
import { DEFAULT_SIGNED_TTL_SECONDS, signPoolDownload } from './storage-node.js';

export const LOCAL_NODE_ID = 'local';
export const DEFAULT_NODE_QUOTA_GB = 25;
export const POOL_UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB (safe under Cloudflare 100 MB Free limit)
const CHUNK_RETRY_ATTEMPTS = 3;
const DEFAULT_POOL_CONFIG_FILENAME = 'pool-config.json';
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CACHE_TTL_MS = 10_000;
const LOCAL_SAFETY_HEADROOM_BYTES = 4 * GiB;

function httpError(statusCode, message, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function sanitizeNodeId(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned;
}

function normalizeNodeUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw httpError(400, 'Node URL is required');
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw httpError(400, 'Invalid node URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpError(400, 'Node URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw httpError(400, 'Node URL must not contain embedded credentials');
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
}

function toQuotaBytes({ quotaBytes, quotaGb }, fallback = DEFAULT_NODE_QUOTA_GB * GiB) {
  if (quotaBytes !== undefined && quotaBytes !== null && quotaBytes !== '') {
    const n = Number(quotaBytes);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, 'quotaBytes must be a non-negative number');
    return Math.floor(n);
  }
  if (quotaGb !== undefined && quotaGb !== null && quotaGb !== '') {
    const n = Number(quotaGb);
    if (!Number.isFinite(n) || n < 0) throw httpError(400, 'quotaGb must be a non-negative number');
    return Math.floor(n * GiB);
  }
  return fallback;
}

export function sanitizeStorageNodeRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const nodeId = sanitizeNodeId(raw.nodeId);
  if (!nodeId || nodeId === LOCAL_NODE_ID) return null;
  const sizeBytes = Number(raw.sizeBytes);
  return {
    nodeId,
    label: String(raw.label || nodeId).trim().slice(0, 64),
    filename: typeof raw.filename === 'string' && raw.filename ? raw.filename : '',
    sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? Math.floor(sizeBytes) : 0,
    movedAt: Number.isFinite(Number(raw.movedAt)) ? Math.max(0, Math.floor(Number(raw.movedAt))) : 0,
  };
}

function requestJson(urlString, { method = 'GET', secret = '', body = null, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? https : http;
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(payload !== null ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      } : {}),
    };
    const req = transport.request(url, { method, headers }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) {
          req.destroy(new Error('Response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // non-JSON response
        }
        resolve({ status: res.statusCode || 0, json, text });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function uploadChunkToNode({ urlString, secret, filePath, start, end }) {
  const length = end - start + 1;
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(length),
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    };
    const req = transport.request(url, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // ignore
        }
        if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
          resolve({ status: res.statusCode, json });
        } else {
          const msg = json?.error || `Peer chunk upload failed (HTTP ${res.statusCode})`;
          const err = httpError(res.statusCode === 507 ? 507 : 502, msg, json?.code || 'POOL_UPLOAD_FAILED');
          err.retryable = res.statusCode === 502 || res.statusCode === 503 || res.statusCode === 504 || res.statusCode === 429;
          reject(err);
        }
      });
    });
    req.setTimeout(120_000, () => {
      const err = new Error('Peer chunk upload timed out');
      err.retryable = true;
      req.destroy(err);
    });
    req.on('error', (err) => {
      const wrapped = httpError(502, `Peer upload error: ${err.message}`, 'POOL_UPLOAD_ERROR');
      wrapped.retryable = true;
      reject(wrapped);
    });

    const rs = fs.createReadStream(filePath, { start, end });
    rs.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    rs.pipe(req);
  });
}

async function uploadBufferChunkToNode({ urlString, secret, buffer }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(buffer.length),
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    };
    const req = transport.request(url, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // ignore
        }
        if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
          resolve({ status: res.statusCode, json });
        } else {
          const msg = json?.error || `Peer chunk upload failed (HTTP ${res.statusCode})`;
          const err = httpError(res.statusCode === 507 ? 507 : 502, msg, json?.code || 'POOL_UPLOAD_FAILED');
          err.retryable = res.statusCode === 502 || res.statusCode === 503 || res.statusCode === 504 || res.statusCode === 429;
          reject(err);
        }
      });
    });
    req.setTimeout(120_000, () => {
      const err = new Error('Peer chunk upload timed out');
      err.retryable = true;
      req.destroy(err);
    });
    req.on('error', (err) => {
      const wrapped = httpError(502, `Peer upload error: ${err.message}`, 'POOL_UPLOAD_ERROR');
      wrapped.retryable = true;
      reject(wrapped);
    });
    req.end(buffer);
  });
}

async function uploadSliceChunkedToNode({
  baseUrl,
  id,
  filename,
  secret,
  filePath,
  sliceStart,
  sliceEnd,
  chunkBytes = POOL_UPLOAD_CHUNK_BYTES,
  onProgress = null,
}) {
  const sliceSize = sliceEnd - sliceStart + 1;
  const encodedId = encodeURIComponent(id);
  const encodedName = encodeURIComponent(filename);
  const effChunk = Math.max(1024, Math.floor(chunkBytes));
  let relOffset = 0;

  while (relOffset < sliceSize) {
    const absStart = sliceStart + relOffset;
    const absEnd = Math.min(sliceEnd, absStart + effChunk - 1);
    const chunkUrl = `${baseUrl}/node/files/${encodedId}/${encodedName}/chunks/${relOffset}`;
    let lastErr = null;
    for (let attempt = 1; attempt <= CHUNK_RETRY_ATTEMPTS; attempt += 1) {
      try {
        await uploadChunkToNode({ urlString: chunkUrl, secret, filePath, start: absStart, end: absEnd });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!err.retryable || attempt >= CHUNK_RETRY_ATTEMPTS) break;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    if (lastErr) throw lastErr;
    relOffset += (absEnd - absStart + 1);
    if (typeof onProgress === 'function') {
      onProgress(relOffset, sliceSize);
    }
  }

  const commitUrl = `${baseUrl}/node/files/${encodedId}/${encodedName}/commit`;
  const resp = await requestJson(commitUrl, {
    method: 'POST',
    secret,
    body: { sizeBytes: sliceSize },
    timeoutMs: 30_000,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError(502, resp.json?.error || `Peer commit failed (HTTP ${resp.status})`, 'POOL_COMMIT_FAILED');
  }
  return { status: resp.status, json: resp.json };
}

async function uploadFileChunkedToNode({
  baseUrl,
  id,
  filename,
  secret,
  filePath,
  sizeBytes,
  chunkBytes = POOL_UPLOAD_CHUNK_BYTES,
  onProgress = null,
}) {
  if (sizeBytes <= 0) {
    return uploadFileToNode({
      urlString: `${baseUrl}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`,
      secret,
      filePath,
      sizeBytes,
    });
  }
  const encodedId = encodeURIComponent(id);
  const encodedName = encodeURIComponent(filename);
  const effChunk = Math.max(1024, Math.floor(chunkBytes));
  let offset = 0;

  while (offset < sizeBytes) {
    const end = Math.min(sizeBytes - 1, offset + effChunk - 1);
    const chunkUrl = `${baseUrl}/node/files/${encodedId}/${encodedName}/chunks/${offset}`;
    let lastErr = null;
    for (let attempt = 1; attempt <= CHUNK_RETRY_ATTEMPTS; attempt += 1) {
      try {
        await uploadChunkToNode({ urlString: chunkUrl, secret, filePath, start: offset, end });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!err.retryable || attempt >= CHUNK_RETRY_ATTEMPTS) break;
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    if (lastErr) throw lastErr;
    offset = end + 1;
    if (typeof onProgress === 'function') {
      onProgress(offset, sizeBytes);
    }
  }

  const commitUrl = `${baseUrl}/node/files/${encodedId}/${encodedName}/commit`;
  const resp = await requestJson(commitUrl, {
    method: 'POST',
    secret,
    body: { sizeBytes },
    timeoutMs: 30_000,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw httpError(502, resp.json?.error || `Peer commit failed (HTTP ${resp.status})`, 'POOL_COMMIT_FAILED');
  }
  return { status: resp.status, json: resp.json };
}

function uploadFileToNode({ urlString, secret, filePath, sizeBytes }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(sizeBytes),
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    };
    const req = transport.request(url, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          // ignore
        }
        if ((res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300) {
          resolve({ status: res.statusCode, json });
        } else {
          const msg = json?.error || `Peer upload failed (HTTP ${res.statusCode})`;
          reject(httpError(res.statusCode === 507 ? 507 : 502, msg, json?.code || 'POOL_UPLOAD_FAILED'));
        }
      });
    });
    // Allow large multi-GB streaming uploads without premature abort.
    req.setTimeout(0);
    req.on('error', (err) => reject(httpError(502, `Peer upload error: ${err.message}`, 'POOL_UPLOAD_ERROR')));

    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    rs.pipe(req);
  });
}

function downloadFileFromNodeToPath({ urlString, secret, destPath }) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'https:' ? https : http;
    const headers = secret ? { Authorization: `Bearer ${secret}` } : {};
    const req = transport.request(url, { method: 'GET', headers }, (res) => {
      if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
        res.resume();
        reject(httpError(502, `Peer download failed (HTTP ${res.statusCode})`, 'POOL_DOWNLOAD_FAILED'));
        return;
      }
      const expected = Number(res.headers['content-length']);
      let written = 0;
      const ws = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        written += chunk.length;
      });
      ws.on('error', (err) => {
        res.destroy(err);
        reject(err);
      });
      res.on('error', (err) => {
        ws.destroy(err);
        reject(err);
      });
      ws.on('finish', () => {
        if (Number.isFinite(expected) && expected >= 0 && written !== Math.floor(expected)) {
          reject(httpError(502, `Incomplete download from peer (${written} / ${expected} bytes)`));
          return;
        }
        resolve({ sizeBytes: written });
      });
      res.pipe(ws);
    });
    req.setTimeout(0);
    req.on('error', (err) => reject(httpError(502, `Peer download error: ${err.message}`)));
    req.end();
  });
}

export class PoolManager {
  constructor({
    cache,
    leecher = null,
    configPath = null,
    localLabel = 'Primary Box',
    logger = console,
  } = {}) {
    this.cache = cache;
    this.leecher = leecher;
    this.logger = logger;
    this.localLabel = localLabel;
    this.configPath = configPath || path.resolve(cache.cacheDir, '..', DEFAULT_POOL_CONFIG_FILENAME);
    this.nodes = [];
    this.localQuotaBytes = null;
    this.localEnabled = true;
    this.autoPool = true;
    this.preferredNodeIds = [];
    this.probeCache = new Map();
    this.movingIds = new Set();
    this.transferProgress = new Map();
    this.autoQueue = [];
    this.autoDraining = false;
    this.pendingCleanupIds = new Set();
    this.cleanupTimer = null;
    this.chunkBytes = POOL_UPLOAD_CHUNK_BYTES;
  }

  init() {
    this._loadConfig();
    if (this.localQuotaBytes !== null && this.localQuotaBytes > 0) {
      this._applyLocalCap(this.localQuotaBytes);
    }
    if (this.leecher && typeof this.leecher.setPoolManager === 'function') {
      this.leecher.setPoolManager(this);
    }
    return this;
  }

  _loadConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      if (typeof raw?.localLabel === 'string' && raw.localLabel.trim()) {
        this.localLabel = raw.localLabel.trim().slice(0, 64);
      }
      if (typeof raw?.localEnabled === 'boolean') {
        this.localEnabled = raw.localEnabled;
      }
      if (typeof raw?.autoPool === 'boolean') {
        this.autoPool = raw.autoPool;
      }
      if (Array.isArray(raw?.preferredNodeIds)) {
        this.preferredNodeIds = raw.preferredNodeIds
          .map((x) => sanitizeNodeId(x))
          .filter((x) => x && x !== LOCAL_NODE_ID);
      }
      if (Number.isFinite(raw?.localQuotaBytes) && raw.localQuotaBytes >= 0) {
        this.localQuotaBytes = Math.floor(raw.localQuotaBytes);
      }
      if (Array.isArray(raw?.nodes)) {
        const seen = new Set();
        this.nodes = [];
        for (const item of raw.nodes) {
          const id = sanitizeNodeId(item?.id);
          if (!id || id === LOCAL_NODE_ID || seen.has(id)) continue;
          let url = '';
          try {
            url = normalizeNodeUrl(item.url);
          } catch {
            continue;
          }
          seen.add(id);
          this.nodes.push({
            id,
            label: String(item.label || id).trim().slice(0, 64),
            url,
            secret: typeof item.secret === 'string' ? item.secret : '',
            quotaBytes: Math.max(0, Math.floor(Number(item.quotaBytes) || 0)),
            enabled: item.enabled !== false,
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now(),
          });
        }
      }
    } catch (err) {
      this.logger.warn?.('[pool] failed to load pool config:', err?.message || err);
    }
  }

  _saveConfig() {
    const dir = path.dirname(this.configPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.configPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const payload = JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      localLabel: this.localLabel,
      localEnabled: this.localEnabled,
      localQuotaBytes: this.localQuotaBytes,
      autoPool: this.autoPool,
      preferredNodeIds: this.preferredNodeIds,
      nodes: this.nodes.map((node) => ({
        id: node.id,
        label: node.label,
        url: node.url,
        secret: node.secret,
        quotaBytes: node.quotaBytes,
        enabled: node.enabled,
        createdAt: node.createdAt,
        updatedAt: node.updatedAt,
      })),
    }, null, 2);
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, this.configPath);
  }

  _applyLocalCap(requestedBytes) {
    const disk = this.cache.getDiskStats();
    const used = this.cache.getUsedBytes();
    const maxSafe = Math.max(0, (disk.freeDiskBytes + used) - LOCAL_SAFETY_HEADROOM_BYTES);
    const effective = Math.min(Math.max(0, Math.floor(requestedBytes)), maxSafe || requestedBytes);
    this.cache.capBytes = effective;
    this.cache.targetCapBytes = Math.max(0, Math.floor(requestedBytes));
    return effective;
  }

  _localNodeSnapshot() {
    const disk = this.cache.getDiskStats();
    const usedBytes = this.cache.getUsedBytes();
    const quotaBytes = this.localEnabled ? (this.cache.capBytes || 0) : 0;
    const maxAllocBytes = Math.max(0, (disk.freeDiskBytes + usedBytes) - LOCAL_SAFETY_HEADROOM_BYTES);
    const fileCount = this.cache.listEntries().filter((e) => !e.storageNode && e.offload?.state !== 'offloaded').length;
    return {
      id: LOCAL_NODE_ID,
      label: this.localLabel,
      url: null,
      isLocal: true,
      hasSecret: false,
      enabled: this.localEnabled,
      online: true,
      quotaBytes,
      requestedQuotaBytes: this.localQuotaBytes ?? this.cache.capBytes ?? 0,
      maxAllocBytes,
      usedBytes,
      freeQuotaBytes: Math.max(0, quotaBytes - usedBytes),
      freeDiskBytes: disk.freeDiskBytes,
      totalDiskBytes: disk.totalDiskBytes,
      fileCount,
      latencyMs: 0,
      lastCheckedAt: Date.now(),
      error: null,
    };
  }

  _peerNodeSnapshot(node) {
    const cached = this.probeCache.get(node.id);
    const online = Boolean(cached?.online);
    const usedBytes = cached?.usedBytes ?? this._trackedBytesOnNode(node.id);
    const freeDiskBytes = cached?.freeDiskBytes ?? 0;
    const totalDiskBytes = cached?.totalDiskBytes ?? 0;
    const maxAllocBytes = totalDiskBytes > 0
      ? Math.max(0, (freeDiskBytes + usedBytes) - LOCAL_SAFETY_HEADROOM_BYTES)
      : 0;
    const quotaBytes = node.enabled ? node.quotaBytes : 0;
    return {
      id: node.id,
      label: node.label,
      url: node.url,
      isLocal: false,
      hasSecret: Boolean(node.secret),
      enabled: node.enabled,
      online,
      quotaBytes,
      requestedQuotaBytes: node.quotaBytes,
      maxAllocBytes,
      usedBytes,
      freeQuotaBytes: Math.max(0, quotaBytes - usedBytes),
      freeDiskBytes,
      totalDiskBytes,
      fileCount: cached?.fileCount ?? this._trackedFileCountOnNode(node.id),
      latencyMs: cached?.latencyMs ?? null,
      lastCheckedAt: cached?.at ?? null,
      error: cached?.error ?? null,
    };
  }

  _trackedBytesOnNode(nodeId) {
    let total = 0;
    for (const entry of this.cache.listEntries()) {
      if (entry.storageNode?.nodeId === nodeId) {
        total += Math.max(0, Math.floor(Number(entry.storageNode.sizeBytes) || 0));
      }
      if (Array.isArray(entry.storageParts)) {
        for (const p of entry.storageParts) {
          if (p.nodeId === nodeId) total += Math.max(0, Math.floor(Number(p.sizeBytes) || 0));
        }
      }
    }
    return total;
  }

  _trackedFileCountOnNode(nodeId) {
    let count = 0;
    for (const entry of this.cache.listEntries()) {
      if (entry.storageNode?.nodeId === nodeId) {
        count += 1;
      } else if (Array.isArray(entry.storageParts) && entry.storageParts.some((p) => p.nodeId === nodeId)) {
        count += 1;
      }
    }
    return count;
  }

  getNode(id) {
    const norm = sanitizeNodeId(id);
    return this.nodes.find((n) => n.id === norm) || null;
  }

  async probeNode(id, { force = true } = {}) {
    const norm = sanitizeNodeId(id);
    if (norm === LOCAL_NODE_ID) return this._localNodeSnapshot();
    const node = this.getNode(norm);
    if (!node) throw httpError(404, `Pool node "${id}" not found`);
    const cached = this.probeCache.get(node.id);
    if (!force && cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS) {
      return this._peerNodeSnapshot(node);
    }

    const startedAt = Date.now();
    try {
      const resp = await requestJson(`${node.url}/node/health`, {
        method: 'GET',
        secret: node.secret,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      const latencyMs = Date.now() - startedAt;
      if (resp.status >= 200 && resp.status < 300 && resp.json?.ok) {
        this.probeCache.set(node.id, {
          at: Date.now(),
          online: true,
          latencyMs,
          usedBytes: Math.max(0, Math.floor(Number(resp.json.usedBytes) || 0)),
          freeDiskBytes: Math.max(0, Math.floor(Number(resp.json.freeDiskBytes) || 0)),
          totalDiskBytes: Math.max(0, Math.floor(Number(resp.json.totalDiskBytes) || 0)),
          fileCount: Math.max(0, Math.floor(Number(resp.json.fileCount) || 0)),
          error: null,
        });
      } else {
        this.probeCache.set(node.id, {
          at: Date.now(),
          online: false,
          latencyMs,
          usedBytes: cached?.usedBytes ?? this._trackedBytesOnNode(node.id),
          freeDiskBytes: cached?.freeDiskBytes ?? 0,
          totalDiskBytes: cached?.totalDiskBytes ?? 0,
          fileCount: cached?.fileCount ?? this._trackedFileCountOnNode(node.id),
          error: resp.json?.error || `HTTP ${resp.status}`,
        });
      }
    } catch (err) {
      this.probeCache.set(node.id, {
        at: Date.now(),
        online: false,
        latencyMs: null,
        usedBytes: cached?.usedBytes ?? this._trackedBytesOnNode(node.id),
        freeDiskBytes: cached?.freeDiskBytes ?? 0,
        totalDiskBytes: cached?.totalDiskBytes ?? 0,
        fileCount: cached?.fileCount ?? this._trackedFileCountOnNode(node.id),
        error: err?.message || 'Unreachable',
      });
    }
    return this._peerNodeSnapshot(node);
  }

  async probeAll({ force = true } = {}) {
    await Promise.allSettled(this.nodes.map((node) => this.probeNode(node.id, { force })));
    return this.getStatus();
  }

  getSummary() {
    const allNodes = [this._localNodeSnapshot(), ...this.nodes.map((n) => this._peerNodeSnapshot(n))];
    let totalCapBytes = 0;
    let totalUsedBytes = 0;
    let totalFreeDiskBytes = 0;
    let totalDiskBytes = 0;
    let onlineCount = 0;
    let enabledCount = 0;
    let peerCount = 0;

    for (const node of allNodes) {
      if (!node.isLocal) peerCount += 1;
      if (node.enabled) {
        enabledCount += 1;
        totalCapBytes += node.quotaBytes;
        totalUsedBytes += node.usedBytes;
        totalFreeDiskBytes += node.freeDiskBytes;
        totalDiskBytes += node.totalDiskBytes;
        if (node.online) onlineCount += 1;
      }
    }
    return {
      totalCapBytes,
      totalUsedBytes,
      totalFreeBytes: Math.max(0, totalCapBytes - totalUsedBytes),
      totalFreeDiskBytes,
      totalDiskBytes,
      onlineCount,
      enabledCount,
      peerCount,
      nodeCount: allNodes.length,
      autoPool: this.autoPool,
      preferredNodeIds: this.preferredNodeIds,
      maintenancePaused: this.movingIds.size > 0 || this.pendingCleanupIds.size > 0,
      movingIds: [...this.movingIds],
      queuedIds: [...this.autoQueue],
    };
  }

  getStatus() {
    const nodes = [this._localNodeSnapshot(), ...this.nodes.map((n) => this._peerNodeSnapshot(n))];
    const summary = this.getSummary();
    const transfers = [];
    for (const [id, info] of this.transferProgress.entries()) {
      transfers.push({ id, ...info });
    }
    return {
      ...summary,
      transfers,
      nodes,
    };
  }

  isBusy() {
    return this.movingIds.size > 0 || this.pendingCleanupIds.size > 0;
  }

  getTransferFor(id) {
    return this.transferProgress.get(id) || null;
  }

  setAutoPool(enabled) {
    this.autoPool = Boolean(enabled);
    this._saveConfig();
    return this.getStatus();
  }

  setPreferredNodes(nodeIds = []) {
    this.preferredNodeIds = Array.isArray(nodeIds)
      ? [...new Set(nodeIds.map((x) => sanitizeNodeId(x)).filter((x) => x && x !== LOCAL_NODE_ID && this.nodes.some((n) => n.id === x)))]
      : [];
    this._saveConfig();
    return this.getStatus();
  }

  _getCandidatePeers(requestedNodeIds = null) {
    const filterIds = Array.isArray(requestedNodeIds) && requestedNodeIds.length > 0
      ? new Set(requestedNodeIds.map((x) => sanitizeNodeId(x)))
      : (this.preferredNodeIds.length > 0 ? new Set(this.preferredNodeIds) : null);
    const list = [];
    for (const node of this.nodes) {
      if (!node.enabled) continue;
      if (filterIds && !filterIds.has(node.id)) continue;
      const snap = this._peerNodeSnapshot(node);
      if (!snap.online) continue;
      const diskAvail = snap.totalDiskBytes > 0
        ? Math.max(0, snap.freeDiskBytes - LOCAL_SAFETY_HEADROOM_BYTES)
        : snap.freeQuotaBytes;
      const allocAvail = Math.min(snap.freeQuotaBytes, diskAvail);
      if (allocAvail <= 0) continue;
      list.push({ node, snap, availBytes: allocAvail });
    }
    list.sort((a, b) => b.availBytes - a.availBytes);
    return list;
  }

  planSplitAcrossPeers(sizeBytes, requestedNodeIds = null) {
    const total = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    const candidates = this._getCandidatePeers(requestedNodeIds);
    // 1. Prefer a single box if it fits the entire file (enables 1-hop 302 redirect!)
    const single = candidates.find((c) => c.availBytes >= total);
    if (single) return [{ node: single.node, start: 0, end: total - 1, sizeBytes: total }];
    // 2. Otherwise split across multiple selected/online boxes (e.g. 100 GB across 4×25 GB!)
    let remaining = total;
    let cursor = 0;
    const plan = [];
    for (const cand of candidates) {
      if (remaining <= 0) break;
      const take = Math.min(remaining, cand.availBytes);
      if (take <= 0) continue;
      plan.push({
        node: cand.node,
        start: cursor,
        end: cursor + take - 1,
        sizeBytes: take,
      });
      cursor += take;
      remaining -= take;
    }
    if (remaining > 0) return null;
    return plan;
  }

  hasEnabledPeers() {
    return this.nodes.some((n) => n.enabled);
  }

  enqueueAutoMove(id) {
    if (!this.autoPool || !this.hasEnabledPeers() || !isValidJobId(id)) return false;
    if (this.movingIds.has(id) || this.autoQueue.includes(id)) return false;
    const entry = this.cache.getEntry(id);
    if (!entry || entry.status !== 'ready') return false;
    if (entry.storageNode?.nodeId || entry.offload?.state) return false;
    this.autoQueue.push(id);
    this._drainAutoQueue();
    return true;
  }

  _drainAutoQueue() {
    if (this.autoDraining) return;
    this.autoDraining = true;
    (async () => {
      try {
        while (this.autoQueue.length > 0) {
          const nextId = this.autoQueue.shift();
          try {
            await this.moveEntryToNode(nextId, null);
          } catch (err) {
            this.logger.warn?.(`[pool] auto-move failed for ${nextId}: ${err?.message || err}`);
          }
        }
      } finally {
        this.autoDraining = false;
      }
    })();
  }

  moveAllLocalToPool() {
    const queued = [];
    for (const entry of this.cache.listEntries()) {
      if (entry.status !== 'ready') continue;
      if (entry.storageNode?.nodeId) continue;
      if (entry.offload?.state === 'offloaded' || entry.offload?.state === 'uploading' || entry.offload?.state === 'restoring' || entry.offload?.state === 'queued') {
        continue;
      }
      if (this.enqueueAutoMove(entry.id)) {
        queued.push(entry.id);
      }
    }
    return { queued, status: this.getStatus() };
  }

  _scheduleDeferredCleanup(id) {
    this.pendingCleanupIds.add(id);
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => {
      for (const pendingId of [...this.pendingCleanupIds]) {
        const activeStreams = this.leecher?._hasActiveStreams?.(pendingId);
        if (activeStreams) continue;
        const entry = this.cache.getEntry(pendingId);
        if (entry?.storageNode?.nodeId) {
          const entryDir = this.cache.resolveEntryDir(pendingId);
          if (entryDir && fs.existsSync(entryDir)) {
            try {
              fs.rmSync(entryDir, { recursive: true, force: true });
            } catch {
              // retry next tick
              continue;
            }
          }
          this.cache.refreshUsedBytes();
          this.cache.saveSync();
        }
        this.pendingCleanupIds.delete(pendingId);
      }
      if (this.pendingCleanupIds.size === 0 && this.cleanupTimer) {
        clearInterval(this.cleanupTimer);
        this.cleanupTimer = null;
      }
    }, 3000);
    if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
  }

  async waitForIdle(timeoutMs = 120_000) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.movingIds.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return this.movingIds.size === 0;
  }

  async addNode({ id, label, url, secret = '', quotaBytes, quotaGb, enabled = true } = {}) {
    const normalizedUrl = normalizeNodeUrl(url);
    const derivedLabel = String(label || '').trim().slice(0, 64)
      || new URL(normalizedUrl).hostname.split('.')[0];
    const nodeId = sanitizeNodeId(id || derivedLabel);
    if (!nodeId || nodeId === LOCAL_NODE_ID) {
      throw httpError(400, 'Invalid node ID (cannot be empty or "local")');
    }
    if (this.nodes.some((n) => n.id === nodeId)) {
      throw httpError(409, `Pool node "${nodeId}" already exists`);
    }
    const now = Date.now();
    const node = {
      id: nodeId,
      label: derivedLabel || nodeId,
      url: normalizedUrl,
      secret: String(secret || '').trim(),
      quotaBytes: toQuotaBytes({ quotaBytes, quotaGb }),
      enabled: enabled !== false,
      createdAt: now,
      updatedAt: now,
    };
    this.nodes.push(node);
    this._saveConfig();
    if (node.secret) {
      requestJson(`${node.url}/node/quota`, {
        method: 'POST',
        secret: node.secret,
        body: { quotaBytes: node.quotaBytes },
        timeoutMs: PROBE_TIMEOUT_MS,
      }).catch(() => {});
    }
    await this.probeNode(node.id, { force: true });
    return this._peerNodeSnapshot(node);
  }

  async updateNode(id, patch = {}) {
    const norm = sanitizeNodeId(id);
    if (norm === LOCAL_NODE_ID) {
      if (typeof patch.label === 'string' && patch.label.trim()) {
        this.localLabel = patch.label.trim().slice(0, 64);
      }
      if (typeof patch.enabled === 'boolean') {
        this.localEnabled = patch.enabled;
      }
      if (patch.quotaBytes !== undefined || patch.quotaGb !== undefined) {
        const nextBytes = toQuotaBytes(patch, this.cache.capBytes);
        this.localQuotaBytes = nextBytes;
        this._applyLocalCap(nextBytes);
      }
      this._saveConfig();
      return this._localNodeSnapshot();
    }

    const node = this.getNode(norm);
    if (!node) throw httpError(404, `Pool node "${id}" not found`);

    if (typeof patch.label === 'string' && patch.label.trim()) {
      node.label = patch.label.trim().slice(0, 64);
    }
    if (patch.url !== undefined) {
      node.url = normalizeNodeUrl(patch.url);
    }
    if (typeof patch.secret === 'string' && patch.secret.trim()) {
      node.secret = patch.secret.trim();
    }
    if (typeof patch.enabled === 'boolean') {
      node.enabled = patch.enabled;
    }
    let quotaChanged = false;
    if (patch.quotaBytes !== undefined || patch.quotaGb !== undefined) {
      node.quotaBytes = toQuotaBytes(patch, node.quotaBytes);
      quotaChanged = true;
    }
    node.updatedAt = Date.now();
    this._saveConfig();

    if (quotaChanged && node.secret) {
      try {
        await requestJson(`${node.url}/node/quota`, {
          method: 'POST',
          secret: node.secret,
          body: { quotaBytes: node.quotaBytes },
          timeoutMs: PROBE_TIMEOUT_MS,
        });
      } catch {
        // node may be temporarily offline; quota is persisted here and enforced by coordinator
      }
    }
    if (quotaChanged || patch.url !== undefined || patch.secret !== undefined) {
      await this.probeNode(node.id, { force: true });
    }
    return this._peerNodeSnapshot(node);
  }

  async setBulkQuota({ quotaBytes, quotaGb, includeLocal = false } = {}) {
    const requested = toQuotaBytes({ quotaBytes, quotaGb });
    const updates = [];
    if (includeLocal) {
      this.localQuotaBytes = requested;
      this._applyLocalCap(requested);
      updates.push(this._localNodeSnapshot());
    }
    for (const node of this.nodes) {
      node.quotaBytes = requested;
      node.updatedAt = Date.now();
    }
    this._saveConfig();
    await Promise.allSettled(this.nodes.map(async (node) => {
      if (!node.secret) return;
      try {
        await requestJson(`${node.url}/node/quota`, {
          method: 'POST',
          secret: node.secret,
          body: { quotaBytes: node.quotaBytes },
          timeoutMs: PROBE_TIMEOUT_MS,
        });
      } catch {
        // ignore offline nodes
      }
    }));
    await this.probeAll({ force: true });
    return this.getStatus();
  }

  deleteNode(id, { force = false } = {}) {
    const norm = sanitizeNodeId(id);
    if (norm === LOCAL_NODE_ID) {
      throw httpError(400, 'Cannot remove the primary local box');
    }
    const idx = this.nodes.findIndex((n) => n.id === norm);
    if (idx === -1) throw httpError(404, `Pool node "${id}" not found`);
    const storedCount = this._trackedFileCountOnNode(norm);
    if (storedCount > 0 && !force) {
      throw httpError(
        409,
        `Box "${this.nodes[idx].label}" still holds ${storedCount} file${storedCount === 1 ? '' : 's'}. Move them back first or pass force=true.`,
        'NODE_NOT_EMPTY',
      );
    }
    const [removed] = this.nodes.splice(idx, 1);
    this.probeCache.delete(removed.id);
    this._saveConfig();
    return { ok: true, id: removed.id };
  }

  selectBestPeerForSize(sizeBytes) {
    const needed = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    const candidates = [];
    for (const node of this.nodes) {
      if (!node.enabled) continue;
      const snap = this._peerNodeSnapshot(node);
      if (!snap.online) continue;
      if (snap.freeQuotaBytes < needed) continue;
      if (snap.totalDiskBytes > 0 && snap.freeDiskBytes < needed + LOCAL_SAFETY_HEADROOM_BYTES) continue;
      candidates.push({ node, snap });
    }
    candidates.sort((a, b) => b.snap.freeQuotaBytes - a.snap.freeQuotaBytes);
    return candidates[0]?.node || null;
  }

  async moveEntryToNode(id, targetNodeId = null, { targetNodeIds = null } = {}) {
    if (!isValidJobId(id)) throw httpError(400, 'Invalid job ID');
    if (this.movingIds.has(id)) throw httpError(409, 'This file is already being moved');

    const entry = this.cache.getEntry(id);
    if (!entry) throw httpError(404, 'Cache entry not found');
    if (entry.status !== 'ready') throw httpError(409, 'Only completed files can be moved to the pool');
    if (entry.offload?.state === 'offloaded' || entry.offload?.state === 'uploading' || entry.offload?.state === 'restoring') {
      throw httpError(409, 'Cannot move a file that is on or transferring to GitHub');
    }
    if (entry.storageNode?.nodeId || (Array.isArray(entry.storageParts) && entry.storageParts.length > 0)) {
      throw httpError(409, `File is already stored in the pool`);
    }

    const filePath = this.cache.resolveEntryFile(entry);
    if (!filePath || !fs.existsSync(filePath)) {
      throw httpError(404, 'Local file not found on disk');
    }
    const stat = fs.statSync(filePath);
    const sizeBytes = stat.size;
    const filename = safeFilename(entry.filename || path.basename(filePath));

    await this.probeAll({ force: true });

    const requestedIds = Array.isArray(targetNodeIds) && targetNodeIds.length > 0
      ? targetNodeIds
      : (targetNodeId ? [targetNodeId] : null);

    const plan = this.planSplitAcrossPeers(sizeBytes, requestedIds);
    if (!plan) {
      throw httpError(
        507,
        `Not enough free quota across selected online boxes (${Math.ceil(sizeBytes / GiB)} GB needed). Enable or increase box quotas in Storage Pool.`,
        'POOL_NO_SPACE',
      );
    }

    const isSplit = plan.length > 1;
    const primaryTarget = plan[0].node;
    this.movingIds.add(id);
    this.transferProgress.set(id, {
      nodeId: isSplit ? 'split' : primaryTarget.id,
      label: isSplit ? `${plan.length} boxes` : primaryTarget.label,
      uploadedBytes: 0,
      totalBytes: sizeBytes,
      progress: 0,
    });

    const touchedNodes = [];
    try {
      if (!isSplit) {
        const result = await uploadFileChunkedToNode({
          baseUrl: primaryTarget.url,
          id,
          filename,
          secret: primaryTarget.secret,
          filePath,
          sizeBytes,
          chunkBytes: this.chunkBytes,
          onProgress: (uploadedBytes, totalBytes) => {
            this.transferProgress.set(id, {
              nodeId: primaryTarget.id,
              label: primaryTarget.label,
              uploadedBytes,
              totalBytes,
              progress: totalBytes > 0 ? Number((uploadedBytes / totalBytes).toFixed(4)) : 1,
            });
          },
        });
        if (Number(result.json?.sizeBytes) !== sizeBytes) {
          throw httpError(502, 'Byte count mismatch after peer upload');
        }
        const storageNode = {
          nodeId: primaryTarget.id,
          label: primaryTarget.label,
          filename,
          sizeBytes,
          movedAt: Date.now(),
        };
        this.cache.upsertEntry({ id, filename, sizeBytes: 0, storageNode, storageParts: null });
        this.cache.saveSync();
        if (this.leecher?._hasActiveStreams?.(id)) {
          this._scheduleDeferredCleanup(id);
        } else {
          const entryDir = this.cache.resolveEntryDir(id);
          if (entryDir && fs.existsSync(entryDir)) fs.rmSync(entryDir, { recursive: true, force: true });
          this.cache.refreshUsedBytes();
          this.cache.saveSync();
        }
        await this.probeNode(primaryTarget.id, { force: true });
        return { ok: true, id, storageNode, storageParts: null };
      }

      // Multi-box split upload (e.g. 100 GB across 4×25 GB boxes!)
      const storageParts = [];
      let completedBefore = 0;
      for (let i = 0; i < plan.length; i += 1) {
        const slice = plan[i];
        const partName = `part-${String(i).padStart(4, '0')}.bin`;
        touchedNodes.push(slice.node);
        const result = await uploadSliceChunkedToNode({
          baseUrl: slice.node.url,
          id,
          filename: partName,
          secret: slice.node.secret,
          filePath,
          sliceStart: slice.start,
          sliceEnd: slice.end,
          chunkBytes: this.chunkBytes,
          onProgress: (partUploaded) => {
            const totalUploaded = completedBefore + partUploaded;
            this.transferProgress.set(id, {
              nodeId: 'split',
              label: `${i + 1}/${plan.length}: ${slice.node.label}`,
              uploadedBytes: totalUploaded,
              totalBytes: sizeBytes,
              progress: sizeBytes > 0 ? Number((totalUploaded / sizeBytes).toFixed(4)) : 1,
            });
          },
        });
        if (Number(result.json?.sizeBytes) !== slice.sizeBytes) {
          throw httpError(502, `Byte count mismatch on part ${i} (${slice.node.label})`);
        }
        completedBefore += slice.sizeBytes;
        storageParts.push({
          index: i,
          nodeId: slice.node.id,
          label: slice.node.label,
          filename: partName,
          start: slice.start,
          end: slice.end,
          sizeBytes: slice.sizeBytes,
        });
      }

      this.cache.upsertEntry({ id, filename, sizeBytes: 0, storageNode: null, storageParts });
      this.cache.saveSync();
      if (this.leecher?._hasActiveStreams?.(id)) {
        this._scheduleDeferredCleanup(id);
      } else {
        const entryDir = this.cache.resolveEntryDir(id);
        if (entryDir && fs.existsSync(entryDir)) fs.rmSync(entryDir, { recursive: true, force: true });
        this.cache.refreshUsedBytes();
        this.cache.saveSync();
      }
      await Promise.allSettled(touchedNodes.map((n) => this.probeNode(n.id, { force: true })));
      return { ok: true, id, storageNode: null, storageParts };
    } catch (err) {
      if (touchedNodes.length > 0) {
        await Promise.allSettled(touchedNodes.map((n) =>
          requestJson(`${n.url}/node/files/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            secret: n.secret,
            timeoutMs: PROBE_TIMEOUT_MS,
          }).catch(() => {})
        ));
      }
      throw err;
    } finally {
      this.movingIds.delete(id);
      this.transferProgress.delete(id);
    }
  }

  async pullEntryToLocal(id) {
    if (!isValidJobId(id)) throw httpError(400, 'Invalid job ID');
    if (this.movingIds.has(id)) throw httpError(409, 'This file is already being moved');

    const entry = this.cache.getEntry(id);
    if (!entry) throw httpError(404, 'Cache entry not found');
    const sn = entry.storageNode;
    if (!sn?.nodeId) throw httpError(409, 'File is already stored locally');
    const node = this.getNode(sn.nodeId);
    if (!node) throw httpError(404, `Pool node "${sn.nodeId}" is no longer registered`);

    const filename = safeFilename(sn.filename || entry.filename || `${id}.mkv`);
    const entryDir = this.cache.ensureEntryDir(id);
    const destPath = path.join(entryDir, filename);
    const tmpPath = path.join(entryDir, `.${filename}.${process.pid}.tmp`);

    this.movingIds.add(id);
    try {
      const dlUrl = `${node.url}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`;
      const { sizeBytes } = await downloadFileFromNodeToPath({
        urlString: dlUrl,
        secret: node.secret,
        destPath: tmpPath,
      });
      fs.renameSync(tmpPath, destPath);
      this.cache.upsertEntry({
        id,
        filename,
        relativeFilePath: filename,
        sizeBytes,
        storageNode: null,
      });
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
      await this.deleteRemoteFile(sn, id);
      await this.probeNode(node.id, { force: true });
      return { ok: true, id, sizeBytes };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.movingIds.delete(id);
    }
  }

  async deleteEntryFromPool(entry, id) {
    const ids = new Set();
    if (entry?.storageNode?.nodeId) ids.add(entry.storageNode.nodeId);
    if (Array.isArray(entry?.storageParts)) {
      for (const part of entry.storageParts) {
        if (part?.nodeId) ids.add(part.nodeId);
      }
    }
    if (ids.size === 0 || !isValidJobId(id)) return false;
    await Promise.allSettled([...ids].map(async (nodeId) => {
      const node = this.getNode(nodeId);
      if (!node) return;
      await requestJson(`${node.url}/node/files/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        secret: node.secret,
        timeoutMs: PROBE_TIMEOUT_MS,
      }).catch(() => {});
      await this.probeNode(node.id, { force: true });
    }));
    return true;
  }

  buildDirectRedirectUrl(storageNode, id, { download = false, ttlSeconds = DEFAULT_SIGNED_TTL_SECONDS } = {}) {
    const node = this.getNode(storageNode?.nodeId);
    if (!node || !node.secret) return null;
    const filename = safeFilename(storageNode.filename || `${id}.mkv`);
    const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
    const sig = signPoolDownload(node.secret, { id, filename, exp });
    const params = new URLSearchParams({ exp: String(exp), sig });
    if (download) params.set('download', '1');
    return `${node.url}/dl/${encodeURIComponent(id)}/${encodeURIComponent(filename)}?${params.toString()}`;
  }

  openSplitRangeStream(parts, id, { start = 0, end = null } = {}) {
    const sorted = [...parts].sort((a, b) => a.start - b.start);
    const totalSize = sorted.reduce((acc, p) => acc + p.sizeBytes, 0);
    const rangeStart = Math.max(0, Math.floor(start));
    const rangeEnd = end !== null ? Math.min(totalSize - 1, Math.floor(end)) : (totalSize - 1);
    const out = new PassThrough();
    let aborted = false;
    let activeAbort = null;

    out.abort = () => {
      aborted = true;
      if (typeof activeAbort === 'function') activeAbort();
      if (!out.destroyed) out.destroy();
    };

    (async () => {
      try {
        for (const part of sorted) {
          if (aborted) break;
          if (part.end < rangeStart || part.start > rangeEnd) continue;
          const localStart = Math.max(0, rangeStart - part.start);
          const localEnd = Math.min(part.sizeBytes - 1, rangeEnd - part.start);
          const remote = await this.openRemoteStream(
            { nodeId: part.nodeId, label: part.label, filename: part.filename },
            id,
            { method: 'GET', range: `bytes=${localStart}-${localEnd}` },
          );
          activeAbort = remote.abort;
          if (remote.status < 200 || remote.status >= 300) {
            remote.stream.resume();
            throw httpError(502, `Pool box "${part.label}" returned HTTP ${remote.status}`);
          }
          await new Promise((resolve, reject) => {
            remote.stream.on('data', (chunk) => {
              if (aborted) {
                remote.abort();
                resolve();
                return;
              }
              if (!out.write(chunk)) {
                remote.stream.pause();
                out.once('drain', () => remote.stream.resume());
              }
            });
            remote.stream.on('end', resolve);
            remote.stream.on('error', reject);
          });
          activeAbort = null;
        }
        if (!aborted) out.end();
      } catch (err) {
        if (!aborted && !out.destroyed) out.destroy(err);
      }
    })();

    return { totalSize, stream: out };
  }

  /**
   * Stream a direct HTTP URL straight into the pool box(es) in 64 MiB chunks
   * without touching primary box disk. Automatically splits across multiple
   * selected/enabled boxes if the file exceeds one box's quota!
   */
  async streamUrlDirectToPool({ id, url, filename, targetNodeIds = null, onProgress = null, signal = null }) {
    const safeName = safeFilename(filename || `${id}.mkv`);
    await this.probeAll({ force: true });
    const candidates = this._getCandidatePeers(targetNodeIds);
    if (candidates.length === 0) {
      throw httpError(507, 'No online pool box available for direct download.', 'POOL_NO_SPACE');
    }

    const resp = await fetch(url, { signal, redirect: 'follow' });
    if (!resp.ok || !resp.body) {
      throw httpError(502, `Upstream returned HTTP ${resp.status}`);
    }
    const totalExpected = Number(resp.headers.get('content-length')) || 0;
    const effChunk = Math.max(1024, Math.floor(this.chunkBytes));

    let candIdx = 0;
    let curPartBytes = 0;
    let curPartIdx = 0;
    let totalWritten = 0;
    let curPartName = safeName; // single file unless split occurs
    let isMulti = false;
    const parts = [];
    const touchedNodes = [];

    const ensureTarget = () => {
      while (candIdx < candidates.length && curPartBytes >= candidates[candIdx].availBytes) {
        candIdx += 1;
        curPartBytes = 0;
      }
      if (candIdx >= candidates.length) {
        throw httpError(507, 'Pool ran out of free quota across selected boxes during download.', 'POOL_NO_SPACE');
      }
      return candidates[candIdx];
    };

    const commitCurrentPart = async (node, partFile, startAbs, size) => {
      const commitUrl = `${node.url}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(partFile)}/commit`;
      const cr = await requestJson(commitUrl, { method: 'POST', secret: node.secret, body: { sizeBytes: size }, timeoutMs: 30_000 });
      if (cr.status < 200 || cr.status >= 300) {
        throw httpError(502, cr.json?.error || `Peer commit failed (${cr.status})`);
      }
      parts.push({
        index: curPartIdx,
        nodeId: node.id,
        label: node.label,
        filename: partFile,
        start: startAbs,
        end: startAbs + size - 1,
        sizeBytes: size,
      });
      curPartIdx += 1;
    };

    // Determine upfront if we know it requires splitting
    if (totalExpected > candidates[0].availBytes) {
      isMulti = true;
      curPartName = `part-${String(0).padStart(4, '0')}.bin`;
    }

    let partStartAbs = 0;
    let pending = [];
    let pendingLen = 0;

    const flushChunk = async (buf) => {
      let target = ensureTarget();
      if (!touchedNodes.includes(target.node)) touchedNodes.push(target.node);
      const room = target.availBytes - curPartBytes;
      if (buf.length > room && room > 0) {
        // Fill current box up to quota, commit, switch to next box!
        const head = buf.subarray(0, room);
        const tail = buf.subarray(room);
        isMulti = true;
        await uploadBufferChunkToNode({
          urlString: `${target.node.url}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(curPartName)}/chunks/${curPartBytes}`,
          secret: target.node.secret,
          buffer: head,
        });
        curPartBytes += head.length;
        totalWritten += head.length;
        await commitCurrentPart(target.node, curPartName, partStartAbs, curPartBytes);
        partStartAbs = totalWritten;
        candIdx += 1;
        curPartBytes = 0;
        curPartName = `part-${String(curPartIdx).padStart(4, '0')}.bin`;
        await flushChunk(tail);
        return;
      }
      await uploadBufferChunkToNode({
        urlString: `${target.node.url}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(curPartName)}/chunks/${curPartBytes}`,
        secret: target.node.secret,
        buffer: buf,
      });
      curPartBytes += buf.length;
      totalWritten += buf.length;
      if (typeof onProgress === 'function') onProgress(totalWritten, totalExpected);
    };

    try {
      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        pending.push(chunk);
        pendingLen += chunk.length;
        while (pendingLen >= effChunk) {
          const combined = Buffer.concat(pending, pendingLen);
          await flushChunk(combined.subarray(0, effChunk));
          const rem = combined.subarray(effChunk);
          pending = rem.length > 0 ? [rem] : [];
          pendingLen = rem.length;
        }
      }
      if (pendingLen > 0) {
        await flushChunk(Buffer.concat(pending, pendingLen));
      }
      if (curPartBytes > 0) {
        const target = ensureTarget();
        await commitCurrentPart(target.node, curPartName, partStartAbs, curPartBytes);
      }

      await Promise.allSettled(touchedNodes.map((n) => this.probeNode(n.id, { force: true })));
      if (!isMulti && parts.length === 1) {
        const p = parts[0];
        return {
          totalBytes: totalWritten,
          filename: safeName,
          storageNode: { nodeId: p.nodeId, label: p.label, filename: p.filename, sizeBytes: totalWritten, movedAt: Date.now() },
          storageParts: null,
        };
      }
      return {
        totalBytes: totalWritten,
        filename: safeName,
        storageNode: null,
        storageParts: parts,
      };
    } catch (err) {
      await Promise.allSettled(touchedNodes.map((n) =>
        requestJson(`${n.url}/node/files/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          secret: n.secret,
          timeoutMs: PROBE_TIMEOUT_MS,
        }).catch(() => {})
      ));
      throw err;
    }
  }

  async deleteRemoteFile(storageNode, id) {
    if (!storageNode?.nodeId || !isValidJobId(id)) return false;
    const node = this.getNode(storageNode.nodeId);
    if (!node) return false;
    try {
      const resp = await requestJson(`${node.url}/node/files/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        secret: node.secret,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      await this.probeNode(node.id, { force: true });
      return resp.status >= 200 && resp.status < 300;
    } catch {
      return false;
    }
  }

  openRemoteStream(storageNode, id, { method = 'GET', range = null } = {}) {
    return new Promise((resolve, reject) => {
      const node = this.getNode(storageNode?.nodeId);
      if (!node) {
        reject(httpError(502, `Pool box "${storageNode?.label || storageNode?.nodeId}" is not configured`));
        return;
      }
      const filename = safeFilename(storageNode.filename || `${id}.mkv`);
      const url = new URL(`${node.url}/node/files/${encodeURIComponent(id)}/${encodeURIComponent(filename)}`);
      const transport = url.protocol === 'https:' ? https : http;
      const headers = {
        ...(node.secret ? { Authorization: `Bearer ${node.secret}` } : {}),
        ...(range ? { Range: range } : {}),
      };
      const req = transport.request(url, { method, headers }, (res) => {
        resolve({
          status: res.statusCode || 502,
          headers: res.headers,
          stream: res,
          abort: () => req.destroy(),
        });
      });
      req.setTimeout(15_000, () => {
        req.destroy(new Error('Pool box stream timed out'));
      });
      req.on('error', (err) => {
        reject(httpError(502, `Failed to reach pool box "${node.label}": ${err.message}`, 'POOL_STREAM_ERROR'));
      });
      req.end();
    });
  }
}

export default PoolManager;
