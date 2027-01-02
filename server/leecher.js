import fs from 'node:fs';
import path from 'node:path';
import {
  buildMagnet,
  directJobIdFor,
  formatBytes,
  hlsJobIdFor,
  isDirectJobId,
  isHlsJobId,
  isSafeHttpUrl,
  isValidInfoHash,
  isValidJobId,
  isVideoFilename,
  jobIdFor,
  mimeTypeForFilename,
  normalizeInfoHash,
  parseFileIdx,
  parseMagnet,
  safeEncodeURIComponent,
  safeFilename,
} from './torrent-parser.js';
import { isPathInside, sanitizeOffloadRecord } from './cache.js';
import { downloadHlsStream } from './hls-downloader.js';

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || totalSize <= 0) return { ok: true, range: null };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim());
  if (!match) return { ok: false };

  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return { ok: false };

  let start;
  let end;
  if (startStr === '') {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr === '' ? totalSize - 1 : Number.parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false };
    if (start < 0 || start >= totalSize || end < start) return { ok: false };
    end = Math.min(end, totalSize - 1);
  }

  return { ok: true, range: { start, end } };
}

function buildContentDisposition(filename, download) {
  const safe = safeFilename(filename, 'video.mkv');
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = safeEncodeURIComponent(safe);
  const mode = download ? 'attachment' : 'inline';
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

const RESTART_INTERRUPTED_MESSAGE = 'Download was interrupted by a server restart; start the job again to resume.';

function httpError(statusCode, message, publicMessage = message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.publicMessage = publicMessage;
  return err;
}

export class LeecherManager {
  constructor({
    cache,
    maxConns = 80,
    downloadLimit = -1,
    uploadLimit = -1,
    metadataTimeoutMs = 90_000,
    stallTimeoutMs = 120_000,
    progressIntervalMs = 1000,
    maxConcurrentJobs = 4,
    maxJobBytes = 0,
    trackerAllowlist = [],
    maxConcurrentStreams = 16,
    streamIdleTimeoutMs = 120_000,
    webTorrentFactory = null,
    fetchImpl = globalThis.fetch,
    ffmpegPath = '',
  }) {
    this.cache = cache;
    this.maxConns = maxConns;
    this.downloadLimit = downloadLimit;
    this.uploadLimit = uploadLimit;
    this.metadataTimeoutMs = metadataTimeoutMs;
    this.stallTimeoutMs = stallTimeoutMs;
    this.progressIntervalMs = progressIntervalMs;
    this.maxConcurrentJobs = maxConcurrentJobs;
    this.maxJobBytes = maxJobBytes;
    this.trackerAllowlist = Array.isArray(trackerAllowlist) ? trackerAllowlist : [];
    this.maxConcurrentStreams = maxConcurrentStreams;
    this.streamIdleTimeoutMs = streamIdleTimeoutMs;
    this.webTorrentFactory = webTorrentFactory;
    this.fetchImpl = fetchImpl;
    this.ffmpegPath = ffmpegPath;

    this.clients = new Set();
    this.jobs = new Map();
    this.activeStreamCounts = new Map();
    this.torrentStreamCounts = new Map();
    this.closing = false;
    this.poolManager = null;

    this.cache.getProtectedIds = () => this.getProtectedIds();
    this.cache.onEvict = (id) => {
      const job = this.jobs.get(id);
      if (job && !job.torrent && !this._hasActiveStreams(id) && !job.abortController) {
        this.jobs.delete(id);
      }
    };
  }

  setPoolManager(poolManager) {
    this.poolManager = poolManager || null;
  }

  _restoredJob(entry, magnet, overrides = {}) {
    return {
      id: entry.id,
      kind: entry.kind || 'torrent',
      sourceUrl: entry.sourceUrl || '',
      infoHash: entry.infoHash || null,
      fileIdx: entry.fileIdx ?? null,
      magnet,
      title: entry.title || entry.filename || entry.id,
      filename: entry.filename || '',
      relativeFilePath: entry.relativeFilePath || null,
      type: entry.type || '',
      imdbId: entry.imdbId || '',
      season: entry.season ?? null,
      episode: entry.episode ?? null,
      poster: entry.poster || '',
      status: 'ready',
      progress: 1,
      downloadedBytes: entry.sizeBytes || 0,
      totalBytes: entry.sizeBytes || 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      peers: 0,
      etaSeconds: 0,
      error: null,
      createdAt: entry.createdAt,
      lastAccessedAt: entry.lastAccessedAt,
      torrent: null,
      targetFile: null,
      metadataTimer: null,
      progressTimer: null,
      pendingDestroy: false,
      finalized: true,
      client: null,
      lastProgressAt: 0,
      lastDownloadedBytes: 0,
      ...overrides,
    };
  }

  /**
   * Restore cached jobs into the job view on startup.
   * Completed entries with a file on disk become ready jobs; stale partials are
   * reconciled to error jobs with a persisted reason instead of lingering as
   * 202-forever cache-only entries.
   */
  init() {
    let changed = false;
    for (const entry of this.cache.listEntries()) {
      const hls = entry.kind === 'hls' || isHlsJobId(entry.id);
      const direct = hls || entry.kind === 'direct' || isDirectJobId(entry.id);
      let magnet = '';
      if (!direct) {
        if (!isValidInfoHash(entry.infoHash)) {
          console.warn(`[leecher] skipping cached entry ${entry.id}: invalid or missing infoHash`);
          continue;
        }
        try {
          magnet = buildMagnet({ infoHash: entry.infoHash, name: entry.title || entry.filename });
        } catch (err) {
          console.warn(`[leecher] skipping cached entry ${entry.id}: ${err.message}`);
          continue;
        }
      }

      if (entry.status === 'ready') {
        const offloadState = entry.offload?.state;
        const hasSplit = Array.isArray(entry.storageParts) && entry.storageParts.length > 0;
        if (offloadState === 'offloaded' || offloadState === 'restoring' || entry.storageNode?.nodeId || hasSplit) {
          const splitSize = hasSplit ? entry.storageParts.reduce((s, p) => s + (p.sizeBytes || 0), 0) : 0;
          const remoteSize = splitSize || entry.storageNode?.sizeBytes || entry.offload?.totalBytes || 0;
          this.jobs.set(entry.id, this._restoredJob(entry, magnet, {
            filename: entry.filename || entry.id,
            downloadedBytes: remoteSize,
            totalBytes: remoteSize,
          }));
          continue;
        }
        const filePath = this.cache.resolveEntryFile(entry);
        if (!filePath || !fs.existsSync(filePath)) continue;
        let size = entry.sizeBytes;
        try {
          size = fs.statSync(filePath).size;
        } catch {
          // keep recorded size
        }
        this.jobs.set(entry.id, this._restoredJob(entry, magnet, {
          filename: entry.filename || path.basename(filePath),
          downloadedBytes: size,
          totalBytes: size,
        }));
        continue;
      }

      if (entry.status === 'error') {
        const message = entry.error || 'Torrent download failed';
        this.jobs.set(entry.id, this._restoredJob(entry, magnet, {
          status: 'error',
          progress: 0,
          totalBytes: 0,
          etaSeconds: null,
          error: message,
        }));
        continue;
      }

      if (entry.status === 'resolving' || entry.status === 'downloading' || entry.status === 'partial') {
        const message = entry.error || RESTART_INTERRUPTED_MESSAGE;
        this.cache.upsertEntry({ id: entry.id, status: 'error', error: message });
        changed = true;
        this.jobs.set(entry.id, this._restoredJob(entry, magnet, {
          status: 'error',
          progress: 0,
          totalBytes: 0,
          etaSeconds: null,
          error: message,
        }));
      }
    }
    if (changed) this.cache.saveSync();
    return this;
  }

  async _createClient() {
    let instance;
    if (this.webTorrentFactory) {
      instance = await this.webTorrentFactory();
    } else {
      const mod = await import('webtorrent');
      const WebTorrent = mod.default || mod;
      instance = new WebTorrent({
        dht: true,
        tracker: true,
        utp: false,
        natUpnp: false,
        natPmp: false,
        maxConns: this.maxConns,
        downloadLimit: this.downloadLimit,
        uploadLimit: this.uploadLimit,
      });
    }
    if (!instance || typeof instance.add !== 'function') {
      throw new Error('Torrent engine factory returned an invalid client');
    }

    instance.on?.('error', (err) => {
      console.error('[leecher] WebTorrent client error:', err?.message || err);
    });

    this.clients.add(instance);
    return instance;
  }

  _destroyClientInstance(client) {
    if (!client) return;
    this.clients.delete(client);
    try {
      if (!client.destroyed) client.destroy(() => {});
    } catch {
      // ignore destroy errors
    }
  }

  _maybeDestroyClient(client) {
    if (!client) return;
    for (const job of this.jobs.values()) {
      if (job.client === client) return;
    }
    this._destroyClientInstance(client);
  }

  _hasActiveStreams(id) {
    return (this.activeStreamCounts.get(id) || 0) > 0;
  }

  _activeStreamTotal() {
    let total = 0;
    for (const count of this.activeStreamCounts.values()) total += count;
    return total;
  }

  _ensureStreamCapacity(res) {
    if (this.maxConcurrentStreams > 0 && this._activeStreamTotal() >= this.maxConcurrentStreams) {
      res.setHeader('Retry-After', '2');
      res.status(503).json({ error: 'Too many concurrent streams', code: 'STREAM_LIMIT' });
      return false;
    }
    return true;
  }

  _incrementStream(id) {
    this.activeStreamCounts.set(id, (this.activeStreamCounts.get(id) || 0) + 1);
  }

  _decrementStream(id) {
    const next = (this.activeStreamCounts.get(id) || 0) - 1;
    if (next <= 0) this.activeStreamCounts.delete(id);
    else this.activeStreamCounts.set(id, next);
  }

  _incrementTorrentStream(id) {
    this.torrentStreamCounts.set(id, (this.torrentStreamCounts.get(id) || 0) + 1);
  }

  _decrementTorrentStream(id) {
    const next = (this.torrentStreamCounts.get(id) || 0) - 1;
    if (next <= 0) {
      this.torrentStreamCounts.delete(id);
      const job = this.jobs.get(id);
      if (job?.pendingDestroy && job.torrent) {
        this._destroyTorrent(job, { destroyStore: false });
      }
    } else {
      this.torrentStreamCounts.set(id, next);
    }
  }

  getProtectedIds(extra = []) {
    const protectedSet = new Set(extra);
    for (const id of this.activeStreamCounts.keys()) {
      protectedSet.add(id);
    }
    for (const id of this.torrentStreamCounts.keys()) {
      protectedSet.add(id);
    }
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === 'resolving' || job.status === 'downloading') {
        protectedSet.add(id);
      }
    }
    if (this.poolManager?.movingIds) {
      for (const id of this.poolManager.movingIds) protectedSet.add(id);
    }
    if (this.poolManager?.pendingCleanupIds) {
      for (const id of this.poolManager.pendingCleanupIds) protectedSet.add(id);
    }
    return protectedSet;
  }

  _serializeJob(job, baseUrl = '') {
    const fallbackStem = (job.infoHash || job.id || 'stream').slice(0, 8);
    const safeName = safeFilename(job.filename || job.title || `${fallbackStem}.mkv`);
    const encodedName = safeEncodeURIComponent(safeName);
    const prefix = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
    const directUrl = `${prefix}/dl/${job.id}/${encodedName}`;
    const downloadUrl = `${directUrl}?download=1`;
    const cacheEntryRef = this.cache.getEntry(job.id);
    const offload = sanitizeOffloadRecord(cacheEntryRef?.offload);
    const storageNode = cacheEntryRef?.storageNode || null;
    const storageParts = Array.isArray(cacheEntryRef?.storageParts) && cacheEntryRef.storageParts.length > 0
      ? cacheEntryRef.storageParts
      : null;
    const offloadedTotal = offload?.state === 'offloaded' && offload.totalBytes > 0
      ? Math.max(0, Math.floor(offload.totalBytes))
      : 0;
    const splitTotal = storageParts
      ? storageParts.reduce((s, p) => s + Math.max(0, Math.floor(p.sizeBytes || 0)), 0)
      : 0;
    const poolTotal = splitTotal || (storageNode?.nodeId && storageNode.sizeBytes > 0
      ? Math.max(0, Math.floor(storageNode.sizeBytes))
      : 0);
    const remoteTotal = offloadedTotal || poolTotal;

    return {
      id: job.id,
      kind: job.kind || 'torrent',
      infoHash: job.infoHash || null,
      sourceUrl: (job.kind === 'direct' || job.kind === 'hls') ? (job.sourceUrl || '') : undefined,
      fileIdx: job.fileIdx,
      title: job.title,
      filename: safeName,
      type: job.type,
      imdbId: job.imdbId,
      season: job.season,
      episode: job.episode,
      poster: job.poster,
      status: job.status,
      progress: Number((job.progress || 0).toFixed(4)),
      downloadedBytes: remoteTotal || Math.max(0, Math.floor(job.downloadedBytes || 0)),
      totalBytes: remoteTotal || Math.max(0, Math.floor(job.totalBytes || 0)),
      downloadSpeed: Math.max(0, Math.floor(job.downloadSpeed || 0)),
      uploadSpeed: Math.max(0, Math.floor(job.uploadSpeed || 0)),
      peers: Math.max(0, Math.floor(job.peers || 0)),
      etaSeconds: job.etaSeconds === null || !Number.isFinite(job.etaSeconds)
        ? null
        : Math.max(0, Math.round(job.etaSeconds)),
      error: job.error || null,
      activeStreams: this.activeStreamCounts.get(job.id) || 0,
      createdAt: job.createdAt,
      lastAccessedAt: job.lastAccessedAt,
      directUrl,
      downloadUrl,
      offload,
      storageNode,
      storageParts,
      poolTransfer: this.poolManager?.getTransferFor?.(job.id) || null,
    };
  }

  onEntryOffloaded(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.downloadedBytes = 0;
    job.totalBytes = 0;
  }

  onEntryRestored(id, sizeBytes) {
    const job = this.jobs.get(id);
    const size = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    if (!job) return;
    job.status = 'ready';
    job.progress = 1;
    job.error = null;
    job.downloadedBytes = size;
    job.totalBytes = size;
    job.lastAccessedAt = Date.now();
  }

  listJobs(baseUrl = '') {
    return [...this.jobs.values()]
      .sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0))
      .map((job) => this._serializeJob(job, baseUrl));
  }

  getJob(id, baseUrl = '') {
    if (!isValidJobId(id)) return null;
    const job = this.jobs.get(id);
    return job ? this._serializeJob(job, baseUrl) : null;
  }

  _clearTimers(job) {
    if (job.metadataTimer) {
      clearTimeout(job.metadataTimer);
      job.metadataTimer = null;
    }
    if (job.progressTimer) {
      clearInterval(job.progressTimer);
      job.progressTimer = null;
    }
  }

  _notifyJobWaiters(job) {
    if (!job?.waiters || job.waiters.size === 0) return;
    const waiters = [...job.waiters];
    job.waiters.clear();
    for (const waiter of waiters) {
      try {
        waiter(job);
      } catch {
        // ignore waiter errors
      }
    }
  }

  /**
   * Resolve once `until(job)` is truthy, the job disappears, or the timeout elapses.
   */
  waitForJob(id, { timeoutMs = 30_000, until = (job) => job.status === 'ready' || job.status === 'error' } = {}) {
    const job = this.jobs.get(id);
    if (!job || until(job)) return Promise.resolve(job || null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        job.waiters?.delete(check);
        resolve(this.jobs.get(id) || job);
      };
      const check = () => {
        const current = this.jobs.get(id);
        if (!current || until(current)) finish();
      };
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      if (typeof timer.unref === 'function') timer.unref();
      if (!job.waiters) job.waiters = new Set();
      job.waiters.add(check);
    });
  }

  _clearMetadataTimer(job) {
    if (job.metadataTimer) {
      clearTimeout(job.metadataTimer);
      job.metadataTimer = null;
    }
  }

  _startMetadataTimer(job) {
    this._clearMetadataTimer(job);
    job.metadataTimer = setTimeout(() => {
      job.metadataTimer = null;
      if (job.finalized || job.status !== 'resolving') return;
      const seconds = Math.max(1, Math.round(this.metadataTimeoutMs / 1000));
      this._failJob(job, `Timed out waiting for torrent metadata after ${seconds}s.`);
    }, this.metadataTimeoutMs);
    if (typeof job.metadataTimer.unref === 'function') {
      job.metadataTimer.unref();
    }
  }

  _destroyTorrent(job, { destroyStore = false, destroyClient = true } = {}) {
    const torrent = job.torrent;
    job.torrent = null;
    job.targetFile = null;
    job.pendingDestroy = false;
    if (torrent) {
      try {
        torrent.destroy({ destroyStore }, () => {});
      } catch {
        // ignore destroy errors
      }
    }
    const client = job.client;
    if (client && destroyClient) {
      job.client = null;
      this._maybeDestroyClient(client);
    }
  }

  _selectTargetFile(torrent, requestedIdx) {
    const files = Array.isArray(torrent?.files) ? torrent.files : [];
    if (files.length === 0) return null;

    if (Number.isInteger(requestedIdx) && requestedIdx >= 0 && requestedIdx < files.length) {
      return files[requestedIdx];
    }

    const videoFiles = files.filter((f) => isVideoFilename(f.name));
    const pool = videoFiles.length > 0 ? videoFiles : files;
    return pool.reduce((best, candidate) => (candidate.length > best.length ? candidate : best), pool[0]);
  }

  _reservedBytesForOthers(excludeId) {
    let reserved = 0;
    for (const [id, job] of this.jobs.entries()) {
      if (id === excludeId) continue;
      if (job.status !== 'downloading' && job.status !== 'resolving') continue;
      const total = job.totalBytes || 0;
      if (total <= 0) continue;
      reserved += Math.max(0, total - (job.downloadedBytes || 0));
    }
    return reserved;
  }

  /**
   * Reject a target file before any piece is downloaded when it cannot fit in
   * the cache cap, the per-job limit, or free disk after LRU eviction and
   * reservations for other active downloads.
   */
  _admitTargetFile(job, targetFile) {
    const fileSize = targetFile.length || 0;
    if (fileSize <= 0) return true;

    if (this.maxJobBytes > 0 && fileSize > this.maxJobBytes) {
      this._failJob(
        job,
        `File is too large (${formatBytes(fileSize)}); maximum per-job size is ${formatBytes(this.maxJobBytes)}.`,
      );
      return false;
    }

    const cap = this.cache.capBytes;
    if (cap > 0 && fileSize > cap) {
      this._failJob(
        job,
        `File is too large to cache (${formatBytes(fileSize)}); cache cap is ${formatBytes(cap)}.`,
      );
      return false;
    }

    const remaining = Math.max(0, fileSize - (targetFile.downloaded || 0));
    const reservedOthers = this._reservedBytesForOthers(job.id);
    const minFree = this.cache.minFreeDiskBytes || 0;
    const result = this.cache.enforceCap({
      protectedIds: this.getProtectedIds([job.id]),
      incomingBytes: remaining + reservedOthers,
    });

    const deleteHint = this.cache.autoEvict ? '' : ' Delete an existing download to free space.';

    if (cap > 0 && result.usedBytes + reservedOthers + remaining > cap) {
      const poolSummary = this.poolManager?.hasEnabledPeers?.() ? this.poolManager.getSummary() : null;
      const fitsInPool = poolSummary && poolSummary.totalFreeBytes >= reservedOthers + remaining;
      if (!fitsInPool) {
        const available = poolSummary
          ? Math.max(0, poolSummary.totalFreeBytes - reservedOthers)
          : Math.max(0, cap - result.usedBytes - reservedOthers);
        const effCap = poolSummary ? poolSummary.totalCapBytes : cap;
        this._failJob(
          job,
          `File does not fit in the ${poolSummary ? 'pool' : 'cache'} cap (${formatBytes(fileSize)} needed, ${formatBytes(available)} available of ${formatBytes(effCap)}).${deleteHint}`,
        );
        return false;
      }
    }

    if (result.freeDiskBytes < minFree + reservedOthers + remaining) {
      this._failJob(
        job,
        `Not enough free disk space to cache this file (${formatBytes(fileSize)} needed, ${formatBytes(result.freeDiskBytes)} free, ${formatBytes(minFree)} reserved).${deleteHint}`,
      );
      return false;
    }

    return true;
  }

  _isOwnFileComplete(job) {
    const file = job.targetFile;
    if (!file) return false;
    const total = file.length || 0;
    if (total <= 0) return false;
    const downloaded = file.downloaded || 0;
    return downloaded >= total || (typeof file.progress === 'number' && file.progress >= 1);
  }

  _syncJobProgress(job) {
    if (!job || job.finalized || job.status === 'error') return;
    const torrent = job.torrent;
    const file = job.targetFile;
    if (!torrent) return;

    job.peers = torrent.numPeers || 0;
    job.downloadSpeed = torrent.downloadSpeed || 0;
    job.uploadSpeed = torrent.uploadSpeed || 0;

    if (!file) return;

    const total = file.length || 0;
    const downloaded = Math.min(total || Number.MAX_SAFE_INTEGER, file.downloaded || 0);
    job.totalBytes = total;
    job.downloadedBytes = downloaded;
    job.progress = total > 0 ? Math.min(1, downloaded / total) : (file.progress || 0);

    const remaining = Math.max(0, total - downloaded);
    job.etaSeconds = job.downloadSpeed > 0 && remaining > 0
      ? Math.ceil(remaining / job.downloadSpeed)
      : (remaining === 0 && total > 0 ? 0 : null);

    if (job.status === 'downloading') {
      if (
        total > 0 &&
        ((this.maxJobBytes > 0 && total > this.maxJobBytes) ||
          (this.cache.capBytes > 0 && total > this.cache.capBytes))
      ) {
        this._failJob(job, `File is too large to cache (${formatBytes(total)}); cache limit exceeded.`);
        return;
      }
      if (downloaded > (job.lastDownloadedBytes || 0)) {
        job.lastDownloadedBytes = downloaded;
        job.lastProgressAt = Date.now();
      } else if (
        this.stallTimeoutMs > 0 &&
        job.lastProgressAt &&
        Date.now() - job.lastProgressAt >= this.stallTimeoutMs
      ) {
        const seconds = Math.max(1, Math.round(this.stallTimeoutMs / 1000));
        this._failJob(job, `Download stalled: no data received for ${seconds}s.`);
        return;
      }
    }

    this.cache.upsertEntry({
      id: job.id,
      sizeBytes: downloaded,
      status: job.status,
      lastAccessedAt: job.lastAccessedAt,
    });

    if (this._isOwnFileComplete(job)) {
      this._finalizeJob(job);
    }
  }

  _finalizeJob(job) {
    if (job.finalized) return;
    job.finalized = true;
    this._clearTimers(job);

    const entryDir = this.cache.resolveEntryDir(job.id);
    const filePath = job.relativeFilePath && entryDir
      ? path.resolve(entryDir, job.relativeFilePath)
      : null;

    let finalSize = job.totalBytes || job.downloadedBytes || 0;
    if (filePath && isPathInside(entryDir, filePath) && fs.existsSync(filePath)) {
      try {
        finalSize = fs.statSync(filePath).size;
      } catch {
        // keep tracked size
      }
    }

    job.status = 'ready';
    job.progress = 1;
    job.downloadedBytes = finalSize;
    job.totalBytes = finalSize;
    job.downloadSpeed = 0;
    job.uploadSpeed = 0;
    job.peers = 0;
    job.etaSeconds = 0;
    job.error = null;
    job.lastAccessedAt = Date.now();

    this.cache.upsertEntry({
      id: job.id,
      kind: job.kind || 'torrent',
      sourceUrl: job.sourceUrl || '',
      infoHash: job.infoHash || '',
      fileIdx: job.fileIdx,
      relativeFilePath: job.relativeFilePath,
      filename: job.filename,
      title: job.title,
      poster: job.poster,
      type: job.type,
      imdbId: job.imdbId,
      season: job.season,
      episode: job.episode,
      sizeBytes: finalSize,
      status: 'ready',
      error: null,
      lastAccessedAt: job.lastAccessedAt,
    });
    this.cache.saveSync();
    this._notifyJobWaiters(job);
    this.poolManager?.enqueueAutoMove?.(job.id);
    // Defer destroy if an active HTTP stream is currently reading from the WebTorrent file stream.
    if ((this.torrentStreamCounts.get(job.id) || 0) > 0) {
      job.pendingDestroy = true;
    } else {
      this._destroyTorrent(job, { destroyStore: false });
    }
  }

  _failJob(job, message) {
    if (job.finalized || job.status === 'ready') return;
    this._clearTimers(job);
    job.finalized = true;
    job.status = 'error';
    job.error = message || 'Torrent failed';
    job.downloadSpeed = 0;
    job.uploadSpeed = 0;
    job.peers = 0;
    job.etaSeconds = null;
    this.cache.upsertEntry({
      id: job.id,
      status: 'error',
      error: job.error,
      lastAccessedAt: job.lastAccessedAt,
    });
    this._destroyTorrent(job, { destroyStore: false });
    this._notifyJobWaiters(job);
  }

  /**
   * Start (or deduplicate) a leeching job.
   * Each active job owns an isolated WebTorrent client/torrent instance and its
   * own store directory, so jobs sharing an infoHash can never reconfigure or
   * destroy each other's torrent.
   */
  async startJob(input = {}, baseUrl = '') {
    let infoHash;
    let magnet;
    let parsedName = '';

    try {
      if (input.magnet) {
        const parsed = parseMagnet(input.magnet, { allowlist: this.trackerAllowlist });
        infoHash = parsed.infoHash;
        magnet = parsed.magnet;
        parsedName = parsed.name;
      } else if (input.infoHash) {
        infoHash = normalizeInfoHash(input.infoHash);
        magnet = buildMagnet({
          infoHash,
          name: input.filename || input.title || '',
          allowlist: this.trackerAllowlist,
        });
      } else {
        throw new Error('Either magnet or infoHash is required');
      }
    } catch (err) {
      err.statusCode = 400;
      throw err;
    }

    let fileIdx;
    try {
      fileIdx = parseFileIdx(input.fileIdx);
    } catch (err) {
      err.statusCode = 400;
      throw err;
    }

    const id = jobIdFor(infoHash, fileIdx);
    const now = Date.now();

    // 1. Check in-memory active/completed jobs
    const existing = this.jobs.get(id);
    if (existing) {
      existing.lastAccessedAt = now;
      if (input.title && !existing.title) existing.title = String(input.title);
      if (input.poster && !existing.poster) existing.poster = String(input.poster);
      this.cache.touch(id);

      // If existing job is ready on disk, return immediately with zero network activity
      if (existing.status === 'ready') {
        const diskPath = this.cache.resolveEntryFile(id);
        if (diskPath && fs.existsSync(diskPath)) {
          return { job: this._serializeJob(existing, baseUrl), reused: true };
        }
        // Disk file vanished; fall through to re-download
        this.jobs.delete(id);
      } else if (existing.status === 'resolving' || existing.status === 'downloading') {
        return { job: this._serializeJob(existing, baseUrl), reused: true };
      } else if (existing.status === 'error') {
        // Retry cleanly on explicit user request
        this._clearTimers(existing);
        this.jobs.delete(id);
        this._destroyTorrent(existing, { destroyStore: false });
      }
    }

    // 2. Check persistent cache index (zero network activity if completed file exists)
    const cachedEntry = this.cache.getEntry(id);
    if (cachedEntry && cachedEntry.status === 'ready') {
      const diskPath = this.cache.resolveEntryFile(cachedEntry);
      if (diskPath && fs.existsSync(diskPath)) {
        const size = fs.statSync(diskPath).size;
        const restored = {
          id,
          infoHash,
          fileIdx: cachedEntry.fileIdx ?? fileIdx,
          magnet,
          title: cachedEntry.title || input.title || cachedEntry.filename || id,
          filename: cachedEntry.filename || path.basename(diskPath),
          relativeFilePath: cachedEntry.relativeFilePath,
          type: cachedEntry.type || input.type || '',
          imdbId: cachedEntry.imdbId || input.imdbId || '',
          season: cachedEntry.season ?? input.season ?? null,
          episode: cachedEntry.episode ?? input.episode ?? null,
          poster: cachedEntry.poster || input.poster || '',
          status: 'ready',
          progress: 1,
          downloadedBytes: size,
          totalBytes: size,
          downloadSpeed: 0,
          uploadSpeed: 0,
          peers: 0,
          etaSeconds: 0,
          error: null,
          createdAt: cachedEntry.createdAt || now,
          lastAccessedAt: now,
          torrent: null,
          targetFile: null,
          metadataTimer: null,
          progressTimer: null,
          pendingDestroy: false,
          finalized: true,
          client: null,
          lastProgressAt: 0,
          lastDownloadedBytes: 0,
        };
        this.jobs.set(id, restored);
        this.cache.touch(id);
        return { job: this._serializeJob(restored, baseUrl), reused: true };
      }
    }

    if (this.closing) {
      throw httpError(503, 'Server is shutting down');
    }

    const activeJobs = [...this.jobs.values()]
      .filter((candidate) => candidate.status === 'resolving' || candidate.status === 'downloading')
      .length;
    if (this.maxConcurrentJobs > 0 && activeJobs >= this.maxConcurrentJobs) {
      throw httpError(
        429,
        `Too many concurrent downloads (max ${this.maxConcurrentJobs}). Wait for an active download to finish.`,
      );
    }

    // 3. Evict LRU cache space (when autoEvict is enabled) or reject immediately if full
    this._checkCacheSpaceOrThrow([id]);

    // 4. Acquire an isolated client before persisting any job state so a
    //    torrent-engine failure can never leave a zombie `resolving` job.
    let client;
    try {
      client = await this._createClient();
    } catch (err) {
      throw httpError(
        503,
        `Torrent engine unavailable: ${err?.message || err}`,
        'Torrent engine unavailable',
      );
    }

    if (this.closing) {
      this._destroyClientInstance(client);
      throw httpError(503, 'Server is shutting down');
    }

    // Another request may have created the same job while the client was loading.
    const concurrent = this.jobs.get(id);
    if (concurrent) {
      this._destroyClientInstance(client);
      if (concurrent.status !== 'error') {
        concurrent.lastAccessedAt = Date.now();
        this.cache.touch(id);
        return { job: this._serializeJob(concurrent, baseUrl), reused: true };
      }
      this._clearTimers(concurrent);
      this.jobs.delete(id);
      this._destroyTorrent(concurrent, { destroyStore: false });
    }

    let entryDir;
    try {
      entryDir = this.cache.ensureEntryDir(id);
    } catch (err) {
      this._destroyClientInstance(client);
      throw err;
    }

    const filename = safeFilename(input.filename || parsedName || input.title, `${infoHash.slice(0, 8)}.mkv`);

    const job = {
      id,
      kind: 'torrent',
      sourceUrl: '',
      infoHash,
      fileIdx,
      magnet,
      title: String(input.title || parsedName || filename),
      filename,
      relativeFilePath: null,
      type: String(input.type || ''),
      imdbId: String(input.imdbId || ''),
      season: input.season ?? null,
      episode: input.episode ?? null,
      poster: String(input.poster || ''),
      status: 'resolving',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      peers: 0,
      etaSeconds: null,
      error: null,
      createdAt: now,
      lastAccessedAt: now,
      torrent: null,
      targetFile: null,
      metadataTimer: null,
      progressTimer: null,
      pendingDestroy: false,
      finalized: false,
      client,
      lastProgressAt: 0,
      lastDownloadedBytes: 0,
    };

    this.jobs.set(id, job);
    this.cache.upsertEntry({
      id,
      infoHash,
      fileIdx,
      filename,
      title: job.title,
      poster: job.poster,
      type: job.type,
      imdbId: job.imdbId,
      season: job.season,
      episode: job.episode,
      status: 'resolving',
      error: null,
      createdAt: now,
      lastAccessedAt: now,
    });

    // Unconditional wall-clock metadata timeout: one silent connected peer can
    // no longer keep a job resolving forever.
    this._startMetadataTimer(job);

    try {
      const torrent = client.add(magnet, {
        path: entryDir,
        deselect: true,
      });
      this._attachTorrent(job, torrent);
    } catch (err) {
      this._failJob(job, `Failed to start torrent: ${err?.message || err}`);
    }

    return { job: this._serializeJob(job, baseUrl), reused: false };
  }

  _activeJobCount() {
    let active = 0;
    for (const candidate of this.jobs.values()) {
      if (candidate.status === 'resolving' || candidate.status === 'downloading') active += 1;
    }
    return active;
  }

  /**
   * Admit a direct-URL download against maxJobBytes, cache cap, free disk, and
   * reservations for other active downloads.
   */
  _admitDirectSize(job, sizeBytes) {
    const size = Math.max(0, Math.floor(Number(sizeBytes) || 0));
    if (size <= 0) return true;

    if (this.maxJobBytes > 0 && size > this.maxJobBytes) {
      this._failJob(
        job,
        `File is too large (${formatBytes(size)}); maximum per-job size is ${formatBytes(this.maxJobBytes)}.`,
      );
      return false;
    }

    const cap = this.cache.capBytes;
    if (cap > 0 && size > cap) {
      this._failJob(
        job,
        `File is too large to cache (${formatBytes(size)}); cache cap is ${formatBytes(cap)}.`,
      );
      return false;
    }

    const reservedOthers = this._reservedBytesForOthers(job.id);
    const minFree = this.cache.minFreeDiskBytes || 0;
    const result = this.cache.enforceCap({
      protectedIds: this.getProtectedIds([job.id]),
      incomingBytes: size + reservedOthers,
    });

    const deleteHint = this.cache.autoEvict ? '' : ' Delete an existing download to free space.';

    if (cap > 0 && result.usedBytes + reservedOthers + size > cap) {
      const poolSummary = this.poolManager?.hasEnabledPeers?.() ? this.poolManager.getSummary() : null;
      const fitsInPool = poolSummary && poolSummary.totalFreeBytes >= reservedOthers + size;
      if (!fitsInPool) {
        const available = poolSummary
          ? Math.max(0, poolSummary.totalFreeBytes - reservedOthers)
          : Math.max(0, cap - result.usedBytes - reservedOthers);
        const effCap = poolSummary ? poolSummary.totalCapBytes : cap;
        this._failJob(
          job,
          `File does not fit in the ${poolSummary ? 'pool' : 'cache'} cap (${formatBytes(size)} needed, ${formatBytes(available)} available of ${formatBytes(effCap)}).${deleteHint}`,
        );
        return false;
      }
    }

    if (result.freeDiskBytes < minFree + reservedOthers + size) {
      this._failJob(
        job,
        `Not enough free disk space to cache this file (${formatBytes(size)} needed, ${formatBytes(result.freeDiskBytes)} free, ${formatBytes(minFree)} reserved).${deleteHint}`,
      );
      return false;
    }

    return true;
  }

  /**
   * Start (or reuse) a direct-URL download job. The server downloads the file
   * into the cache directory and serves it from /dl; only the URL-derived job
   * ID and source URL are stored.
   */
  _checkCacheSpaceOrThrow(extraProtected = []) {
    const cacheCheck = this.cache.enforceCap({ protectedIds: this.getProtectedIds(extraProtected) });
    if (this.cache.autoEvict) return;
    const cap = this.cache.capBytes;
    const minFree = this.cache.minFreeDiskBytes || 0;
    if (cap > 0 && cacheCheck.usedBytes >= cap) {
      const poolSummary = this.poolManager?.hasEnabledPeers?.() ? this.poolManager.getSummary() : null;
      if (!poolSummary || poolSummary.totalFreeBytes <= 0) {
        const effUsed = poolSummary ? poolSummary.totalUsedBytes : cacheCheck.usedBytes;
        const effCap = poolSummary ? poolSummary.totalCapBytes : cap;
        throw httpError(
          507,
          `${poolSummary ? 'Storage pool' : 'Cache'} is full (${formatBytes(effUsed)} used of ${formatBytes(effCap)}). Delete an existing download to free space.`,
        );
      }
    }
    if (cacheCheck.freeDiskBytes < minFree) {
      throw httpError(
        507,
        `Not enough free disk space (${formatBytes(cacheCheck.freeDiskBytes)} free, ${formatBytes(minFree)} reserved). Delete an existing download to free space.`,
      );
    }
  }

  async startDirectJob(input = {}, baseUrl = '') {
    const rawUrl = String(input.url || '').trim();
    if (!rawUrl) {
      throw httpError(400, 'url is required');
    }
    if (!isSafeHttpUrl(rawUrl)) {
      throw httpError(400, 'Invalid URL: expected a public http(s) file URL');
    }

    const id = directJobIdFor(rawUrl);
    const now = Date.now();

    const existing = this.jobs.get(id);
    if (existing) {
      existing.lastAccessedAt = now;
      if (input.title && !existing.title) existing.title = String(input.title);
      this.cache.touch(id);

      if (existing.status === 'ready') {
        const diskPath = this.cache.resolveEntryFile(id);
        if (diskPath && fs.existsSync(diskPath)) {
          return { job: this._serializeJob(existing, baseUrl), reused: true };
        }
        this.jobs.delete(id);
      } else if (existing.status === 'resolving' || existing.status === 'downloading') {
        return { job: this._serializeJob(existing, baseUrl), reused: true };
      } else if (existing.status === 'error') {
        this._clearTimers(existing);
        this.jobs.delete(id);
        this._notifyJobWaiters(existing);
      }
    }

    const cachedEntry = this.cache.getEntry(id);
    if (cachedEntry && cachedEntry.status === 'ready') {
      const diskPath = this.cache.resolveEntryFile(cachedEntry);
      if (diskPath && fs.existsSync(diskPath)) {
        const size = fs.statSync(diskPath).size;
        const restored = this._restoredJob(
          { ...cachedEntry, kind: 'direct', sourceUrl: cachedEntry.sourceUrl || rawUrl },
          '',
          {
            title: cachedEntry.title || input.title || cachedEntry.filename || id,
            filename: cachedEntry.filename || path.basename(diskPath),
            downloadedBytes: size,
            totalBytes: size,
            lastAccessedAt: now,
          },
        );
        this.jobs.set(id, restored);
        this.cache.touch(id);
        return { job: this._serializeJob(restored, baseUrl), reused: true };
      }
    }

    if (this.closing) {
      throw httpError(503, 'Server is shutting down');
    }

    if (this.maxConcurrentJobs > 0 && this._activeJobCount() >= this.maxConcurrentJobs) {
      throw httpError(
        429,
        `Too many concurrent downloads (max ${this.maxConcurrentJobs}). Wait for an active download to finish.`,
      );
    }

    this._checkCacheSpaceOrThrow([id]);
    this.cache.removeEntry(id);
    const entryDir = this.cache.ensureEntryDir(id);

    const urlBasename = (() => {
      try {
        const segment = new URL(rawUrl).pathname.split('/').filter(Boolean).pop() || '';
        return decodeURIComponent(segment);
      } catch {
        return '';
      }
    })();
    const fallbackName = `download-${id.slice(2, 10)}.mp4`;
    const filename = safeFilename(
      input.filename ? String(input.filename) : (urlBasename || input.title || fallbackName),
      fallbackName,
    );

    const job = {
      id,
      kind: 'direct',
      sourceUrl: rawUrl,
      infoHash: null,
      fileIdx: null,
      magnet: '',
      title: String(input.title || filename),
      filename,
      relativeFilePath: filename,
      type: String(input.type || ''),
      imdbId: String(input.imdbId || ''),
      season: input.season ?? null,
      episode: input.episode ?? null,
      poster: String(input.poster || ''),
      status: 'downloading',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: Math.max(0, Math.floor(Number(input.sizeBytes) || 0)),
      downloadSpeed: 0,
      uploadSpeed: 0,
      peers: 0,
      etaSeconds: null,
      error: null,
      createdAt: now,
      lastAccessedAt: now,
      torrent: null,
      targetFile: null,
      metadataTimer: null,
      progressTimer: null,
      pendingDestroy: false,
      finalized: false,
      client: null,
      lastProgressAt: now,
      lastDownloadedBytes: 0,
      abortController: new AbortController(),
      waiters: new Set(),
    };

    this.jobs.set(id, job);
    this.cache.upsertEntry({
      id,
      kind: 'direct',
      sourceUrl: rawUrl,
      infoHash: '',
      fileIdx: null,
      relativeFilePath: filename,
      filename,
      title: job.title,
      poster: job.poster,
      type: job.type,
      imdbId: job.imdbId,
      season: job.season,
      episode: job.episode,
      sizeBytes: 0,
      status: 'downloading',
      error: null,
      createdAt: now,
      lastAccessedAt: now,
    });

    job.downloadPromise = this._downloadDirect(job, entryDir).catch((err) => {
      if (!job.finalized && job.status !== 'ready') {
        this._failJob(job, err?.message || 'Direct download failed');
      }
    });

    if (Array.isArray(input.targetNodeIds) && input.targetNodeIds.length > 0) {
      job.targetNodeIds = input.targetNodeIds;
    }
    return { job: this._serializeJob(job, baseUrl), reused: false };
  }

  async _downloadDirect(job, entryDir) {
    // When Auto-Pool is active and peers exist, stream direct URLs straight into the
    // chosen free pool box(es) — splitting automatically if too big for one box!
    if (this.poolManager?.autoPool && this.poolManager?.hasEnabledPeers?.() && this.fetchImpl === globalThis.fetch) {
      const controller = job.abortController;
      const startedAt = Date.now();
      this.poolManager.movingIds.add(job.id);
      try {
        const res = await this.poolManager.streamUrlDirectToPool({
          id: job.id,
          url: job.sourceUrl,
          filename: job.filename,
          targetNodeIds: job.targetNodeIds || null,
          signal: controller.signal,
          onProgress: (uploadedBytes, totalBytes) => {
            const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
            job.downloadedBytes = uploadedBytes;
            job.totalBytes = totalBytes || uploadedBytes;
            job.progress = totalBytes > 0 ? Math.min(0.999, uploadedBytes / totalBytes) : 0;
            job.downloadSpeed = Math.floor(uploadedBytes / elapsedSec);
            job.lastAccessedAt = Date.now();
          },
        });
        job.status = 'ready';
        job.progress = 1;
        job.downloadedBytes = res.totalBytes;
        job.totalBytes = res.totalBytes;
        job.downloadSpeed = 0;
        job.etaSeconds = 0;
        job.error = null;
        job.lastAccessedAt = Date.now();
        job.finalized = true;
        this.cache.upsertEntry({
          id: job.id,
          kind: 'direct',
          sourceUrl: job.sourceUrl,
          infoHash: '',
          fileIdx: null,
          relativeFilePath: res.filename,
          filename: res.filename,
          title: job.title,
          poster: job.poster,
          type: job.type,
          imdbId: job.imdbId,
          season: job.season,
          episode: job.episode,
          sizeBytes: 0,
          status: 'ready',
          error: null,
          lastAccessedAt: job.lastAccessedAt,
          storageNode: res.storageNode,
          storageParts: res.storageParts,
        });
        this.cache.saveSync();
        this._notifyJobWaiters(job);
        return;
      } finally {
        this.poolManager.movingIds.delete(job.id);
      }
    }

    const finalPath = path.join(entryDir, job.relativeFilePath);
    const partPath = `${finalPath}.part`;
    const controller = job.abortController;
    let writer = null;
    let idleTimer = null;
    let idleTimedOut = false;
    let lastCacheUpdate = 0;
    let downloaded = 0;

    const clearIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armIdle = () => {
      clearIdle();
      if (!(this.stallTimeoutMs > 0)) return;
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        try {
          controller.abort();
        } catch {
          // ignore abort errors
        }
      }, this.stallTimeoutMs);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
    };

    const cleanupPartial = () => {
      try {
        if (writer && !writer.destroyed) writer.destroy();
      } catch {
        // ignore
      }
      writer = null;
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        // ignore
      }
    };

    try {
      armIdle();
      const response = await this.fetchImpl(job.sourceUrl, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'User-Agent': 'Freakymagnets/1.0' },
      });
      if (!response.ok) {
        throw new Error(`Direct download failed: upstream HTTP ${response.status}`);
      }

      const headerLength = Number(response.headers?.get?.('content-length'));
      if (Number.isFinite(headerLength) && headerLength > 0) {
        job.totalBytes = headerLength;
        if (!this._admitDirectSize(job, headerLength)) {
          cleanupPartial();
          return;
        }
      }

      writer = fs.createWriteStream(partPath);
      const reader = response.body?.getReader ? response.body.getReader() : null;
      const startedAt = Date.now();

      const onChunk = (chunk) => {
        downloaded += chunk.length;
        armIdle();
        if (this.maxJobBytes > 0 && downloaded > this.maxJobBytes) {
          throw new Error(`File is too large (${formatBytes(downloaded)}); maximum per-job size is ${formatBytes(this.maxJobBytes)}.`);
        }
        if (this.cache.capBytes > 0 && downloaded > this.cache.capBytes) {
          throw new Error(`File is too large to cache (${formatBytes(downloaded)}); cache cap is ${formatBytes(this.cache.capBytes)}.`);
        }
        job.downloadedBytes = downloaded;
        if (job.totalBytes > 0) job.progress = Math.min(1, downloaded / job.totalBytes);
        job.lastProgressAt = Date.now();
        job.downloadSpeed = Math.round(downloaded / Math.max(0.001, (Date.now() - startedAt) / 1000));
        const now = Date.now();
        if (now - lastCacheUpdate >= Math.max(250, this.progressIntervalMs)) {
          lastCacheUpdate = now;
          this.cache.upsertEntry({
            id: job.id,
            sizeBytes: downloaded,
            status: 'downloading',
            lastAccessedAt: job.lastAccessedAt,
          });
        }
      };

      const writeChunk = async (chunk) => {
        if (!writer.write(chunk)) {
          await new Promise((resolve, reject) => {
            writer.once('drain', resolve);
            writer.once('error', reject);
          });
        }
      };

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.closing || !this.jobs.has(job.id)) {
            throw new Error('Download cancelled');
          }
          const chunk = Buffer.from(value);
          onChunk(chunk);
          await writeChunk(chunk);
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const buffer = Buffer.from(await response.arrayBuffer());
        if (this.closing || !this.jobs.has(job.id)) {
          throw new Error('Download cancelled');
        }
        onChunk(buffer);
        await writeChunk(buffer);
      }

      await new Promise((resolve, reject) => {
        writer.end((err) => (err ? reject(err) : resolve()));
        writer.once('error', reject);
      });
      writer = null;
      clearIdle();

      if (this.closing || !this.jobs.has(job.id)) {
        throw new Error('Download cancelled');
      }

      fs.renameSync(partPath, finalPath);
      let finalSize = downloaded;
      try {
        finalSize = fs.statSync(finalPath).size;
      } catch {
        // keep downloaded count
      }

      job.status = 'ready';
      job.progress = 1;
      job.downloadedBytes = finalSize;
      job.totalBytes = finalSize;
      job.downloadSpeed = 0;
      job.etaSeconds = 0;
      job.error = null;
      job.lastAccessedAt = Date.now();
      job.finalized = true;

      this.cache.upsertEntry({
        id: job.id,
        kind: 'direct',
        sourceUrl: job.sourceUrl,
        infoHash: '',
        fileIdx: null,
        relativeFilePath: job.relativeFilePath,
        filename: job.filename,
        title: job.title,
        poster: job.poster,
        type: job.type,
        imdbId: job.imdbId,
        season: job.season,
        episode: job.episode,
        sizeBytes: finalSize,
        status: 'ready',
        error: null,
        lastAccessedAt: job.lastAccessedAt,
      });
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
      this._notifyJobWaiters(job);
      this.poolManager?.enqueueAutoMove?.(job.id);
    } catch (err) {
      clearIdle();
      cleanupPartial();
      if (this.closing || !this.jobs.has(job.id)) {
        this._notifyJobWaiters(job);
        return;
      }
      if (idleTimedOut) {
        const seconds = Math.max(1, Math.round(this.stallTimeoutMs / 1000));
        this._failJob(job, `Download stalled: no data received for ${seconds}s.`);
      } else {
        this._failJob(job, err?.message || 'Direct download failed');
      }
      this.cache.refreshUsedBytes();
    } finally {
      clearIdle();
      job.abortController = null;
    }
  }

  /**
   * Start (or reuse) an HLS stream download job. Remuxes video + audio into a
   * playable MP4 via ffmpeg when available (or concatenates muxed TS segments
   * directly when ffmpeg is absent), storing the result in cache for /dl.
   */
  async startHlsJob(input = {}, baseUrl = '') {
    const rawUrl = String(input.url || input.sourceUrl || '').trim();
    if (!rawUrl) {
      throw httpError(400, 'url is required');
    }
    if (!isSafeHttpUrl(rawUrl)) {
      throw httpError(400, 'Invalid URL: expected a public http(s) HLS playlist URL');
    }

    const id = hlsJobIdFor(rawUrl);
    const now = Date.now();

    const existing = this.jobs.get(id);
    if (existing) {
      existing.lastAccessedAt = now;
      if (input.title && !existing.title) existing.title = String(input.title);
      this.cache.touch(id);

      if (existing.status === 'ready') {
        const diskPath = this.cache.resolveEntryFile(id);
        if (diskPath && fs.existsSync(diskPath)) {
          return { job: this._serializeJob(existing, baseUrl), reused: true };
        }
        this.jobs.delete(id);
      } else if (existing.status === 'resolving' || existing.status === 'downloading') {
        return { job: this._serializeJob(existing, baseUrl), reused: true };
      } else if (existing.status === 'error') {
        this._clearTimers(existing);
        this.jobs.delete(id);
        this._notifyJobWaiters(existing);
      }
    }

    const cachedEntry = this.cache.getEntry(id);
    if (cachedEntry && cachedEntry.status === 'ready') {
      const diskPath = this.cache.resolveEntryFile(cachedEntry);
      if (diskPath && fs.existsSync(diskPath)) {
        const size = fs.statSync(diskPath).size;
        const restored = this._restoredJob(
          { ...cachedEntry, kind: 'hls', sourceUrl: cachedEntry.sourceUrl || rawUrl },
          '',
          {
            title: cachedEntry.title || input.title || cachedEntry.filename || id,
            filename: cachedEntry.filename || path.basename(diskPath),
            downloadedBytes: size,
            totalBytes: size,
            lastAccessedAt: now,
          },
        );
        this.jobs.set(id, restored);
        this.cache.touch(id);
        return { job: this._serializeJob(restored, baseUrl), reused: true };
      }
    }

    if (this.closing) {
      throw httpError(503, 'Server is shutting down');
    }

    if (this.maxConcurrentJobs > 0 && this._activeJobCount() >= this.maxConcurrentJobs) {
      throw httpError(
        429,
        `Too many concurrent downloads (max ${this.maxConcurrentJobs}). Wait for an active download to finish.`,
      );
    }

    this._checkCacheSpaceOrThrow([id]);
    this.cache.removeEntry(id);
    const entryDir = this.cache.ensureEntryDir(id);

    const rawBaseName = String(input.filename || input.title || `hls-${id.slice(2, 10)}`).trim();
    const stem = rawBaseName.replace(/\.(m3u8|css|png|html|jpg|js)$/i, '') || `hls-${id.slice(2, 10)}`;
    const initialFilename = safeFilename(/\.(mp4|mkv|ts)$/i.test(stem) ? stem : `${stem}.mp4`, `hls-${id.slice(2, 10)}.mp4`);

    const headers = {};
    if (input.headers && typeof input.headers === 'object') {
      if (typeof input.headers.Referer === 'string') headers.Referer = input.headers.Referer;
      if (typeof input.headers.Origin === 'string') headers.Origin = input.headers.Origin;
      if (typeof input.headers.referer === 'string' && !headers.Referer) headers.Referer = input.headers.referer;
      if (typeof input.headers.origin === 'string' && !headers.Origin) headers.Origin = input.headers.origin;
    }
    if (!headers.Referer && typeof input.referer === 'string' && input.referer) {
      headers.Referer = input.referer;
    }
    if (!headers.Origin && typeof input.origin === 'string' && input.origin) {
      headers.Origin = input.origin;
    }

    const job = {
      id,
      kind: 'hls',
      sourceUrl: rawUrl,
      headers,
      infoHash: null,
      fileIdx: null,
      magnet: '',
      title: String(input.title || stem),
      filename: initialFilename,
      relativeFilePath: initialFilename,
      type: String(input.type || ''),
      imdbId: String(input.imdbId || ''),
      season: input.season ?? null,
      episode: input.episode ?? null,
      poster: String(input.poster || ''),
      status: 'downloading',
      progress: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadSpeed: 0,
      uploadSpeed: 0,
      peers: 0,
      etaSeconds: null,
      error: null,
      createdAt: now,
      lastAccessedAt: now,
      torrent: null,
      targetFile: null,
      metadataTimer: null,
      progressTimer: null,
      pendingDestroy: false,
      finalized: false,
      client: null,
      lastProgressAt: now,
      lastDownloadedBytes: 0,
      abortController: new AbortController(),
      waiters: new Set(),
    };

    this.jobs.set(id, job);
    this.cache.upsertEntry({
      id,
      kind: 'hls',
      sourceUrl: rawUrl,
      infoHash: '',
      fileIdx: null,
      relativeFilePath: initialFilename,
      filename: initialFilename,
      title: job.title,
      poster: job.poster,
      type: job.type,
      imdbId: job.imdbId,
      season: job.season,
      episode: job.episode,
      sizeBytes: 0,
      status: 'downloading',
      error: null,
      createdAt: now,
      lastAccessedAt: now,
    });

    job.downloadPromise = this._downloadHls(job, entryDir).catch((err) => {
      if (!job.finalized && job.status !== 'ready') {
        this._failJob(job, err?.message || 'HLS download failed');
      }
    });

    return { job: this._serializeJob(job, baseUrl), reused: false };
  }

  async _downloadHls(job, entryDir) {
    const controller = job.abortController;
    const partPath = path.join(entryDir, `${job.id}.part`);
    const maxAllowedBytes = (() => {
      const caps = [];
      if (this.maxJobBytes > 0) caps.push(this.maxJobBytes);
      if (this.cache.capBytes > 0) caps.push(this.cache.capBytes);
      return caps.length > 0 ? Math.min(...caps) : 0;
    })();
    let lastCacheUpdate = 0;

    try {
      const result = await downloadHlsStream({
        sourceUrl: job.sourceUrl,
        headers: job.headers,
        partPath,
        signal: controller.signal,
        fetchImpl: this.fetchImpl,
        ffmpegPath: this.ffmpegPath,
        maxBytes: maxAllowedBytes,
        onProgress: ({ progress, downloadedBytes, totalBytes, downloadSpeed, etaSeconds }) => {
          job.progress = progress;
          job.downloadedBytes = downloadedBytes;
          if (totalBytes > 0) job.totalBytes = totalBytes;
          job.downloadSpeed = downloadSpeed;
          job.etaSeconds = etaSeconds;
          job.lastProgressAt = Date.now();
          const now = Date.now();
          if (now - lastCacheUpdate >= Math.max(250, this.progressIntervalMs)) {
            lastCacheUpdate = now;
            this.cache.upsertEntry({
              id: job.id,
              sizeBytes: downloadedBytes,
              status: 'downloading',
              lastAccessedAt: job.lastAccessedAt,
            });
          }
        },
      });

      if (this.closing || !this.jobs.has(job.id)) {
        throw new Error('Download cancelled');
      }

      const ext = result.extension || '.mp4';
      const baseStem = job.filename.replace(/\.(mp4|mkv|ts|m3u8)$/i, '') || `hls-${job.id.slice(2, 10)}`;
      const finalFilename = safeFilename(`${baseStem}${ext}`, `hls-${job.id.slice(2, 10)}${ext}`);
      const finalPath = path.join(entryDir, finalFilename);
      fs.renameSync(partPath, finalPath);

      let finalSize = result.bytes;
      try {
        finalSize = fs.statSync(finalPath).size;
      } catch {
        // keep reported byte count
      }

      job.filename = finalFilename;
      job.relativeFilePath = finalFilename;
      job.status = 'ready';
      job.progress = 1;
      job.downloadedBytes = finalSize;
      job.totalBytes = finalSize;
      job.downloadSpeed = 0;
      job.etaSeconds = 0;
      job.error = null;
      job.lastAccessedAt = Date.now();
      job.finalized = true;

      this.cache.upsertEntry({
        id: job.id,
        kind: 'hls',
        sourceUrl: job.sourceUrl,
        infoHash: '',
        fileIdx: null,
        relativeFilePath: finalFilename,
        filename: finalFilename,
        title: job.title,
        poster: job.poster,
        type: job.type,
        imdbId: job.imdbId,
        season: job.season,
        episode: job.episode,
        sizeBytes: finalSize,
        status: 'ready',
        error: null,
        lastAccessedAt: job.lastAccessedAt,
      });
      this.cache.refreshUsedBytes();
      this.cache.saveSync();
      this._notifyJobWaiters(job);
      this.poolManager?.enqueueAutoMove?.(job.id);
    } catch (err) {
      try {
        fs.rmSync(partPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      if (this.closing || !this.jobs.has(job.id)) {
        this._notifyJobWaiters(job);
        return;
      }
      this._failJob(job, err?.message || 'HLS download failed');
      this.cache.refreshUsedBytes();
    } finally {
      job.abortController = null;
    }
  }

  _attachTorrent(job, torrent) {
    job.torrent = torrent;

    const onError = (err) => {
      if (job.finalized || job.status === 'ready') return;
      if (job.torrent !== torrent) return;
      this._failJob(job, err?.message || 'Torrent error');
    };

    const onReady = () => {
      if (job.finalized || !this.jobs.has(job.id) || job.status === 'error') return;
      if (job.torrent !== torrent) return;
      this._clearMetadataTimer(job);

      // Deselect everything first to avoid downloading extra files from season packs
      try {
        if (typeof torrent.deselect === 'function') {
          torrent.deselect(0, torrent.pieces.length - 1, false);
        }
      } catch {
        // ignore if unavailable
      }
      for (const f of torrent.files || []) {
        try {
          if (typeof f.deselect === 'function') f.deselect();
        } catch {
          // ignore
        }
      }

      const targetFile = this._selectTargetFile(torrent, job.fileIdx);
      if (!targetFile) {
        this._failJob(job, 'Torrent contains no downloadable files.');
        return;
      }

      job.targetFile = targetFile;
      job.relativeFilePath = targetFile.path;
      job.filename = safeFilename(targetFile.name, job.filename);
      job.totalBytes = targetFile.length || 0;

      if (!this._admitTargetFile(job, targetFile)) return;

      job.status = 'downloading';
      job.lastProgressAt = Date.now();
      job.lastDownloadedBytes = targetFile.downloaded || 0;

      this.cache.upsertEntry({
        id: job.id,
        relativeFilePath: job.relativeFilePath,
        filename: job.filename,
        sizeBytes: targetFile.downloaded || 0,
        status: 'downloading',
        lastAccessedAt: job.lastAccessedAt,
      });

      // Select only the target file (WebTorrent prioritizes sequential streaming)
      if (typeof targetFile.select === 'function') targetFile.select();

      this._notifyJobWaiters(job);
      this._syncJobProgress(job);
      if (!job.finalized && !job.progressTimer) {
        job.progressTimer = setInterval(() => this._syncJobProgress(job), this.progressIntervalMs);
        if (typeof job.progressTimer.unref === 'function') {
          job.progressTimer.unref();
        }
      }
    };

    torrent.once('error', onError);
    if (torrent.ready) {
      onReady();
    } else {
      torrent.once('ready', onReady);
    }
    torrent.on('done', () => {
      if (job.finalized || job.status === 'error') return;
      if (job.torrent !== torrent) return;
      this._syncJobProgress(job);
      if (!job.finalized && this._isOwnFileComplete(job)) {
        this._finalizeJob(job);
      }
    });
  }

  /**
   * Stream a job directly over HTTP (supports HEAD, GET, Range/206, 416, inline & attachment).
   */
  async streamJob(id, req, res, { download = false } = {}) {
    if (!isValidJobId(id)) {
      res.status(400).json({ error: 'Invalid job ID' });
      return;
    }

    const job = this.jobs.get(id);
    const cacheEntry = this.cache.getEntry(id);

    if (!job && !cacheEntry) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const now = Date.now();
    if (job) job.lastAccessedAt = now;
    this.cache.touch(id);

    const status = job?.status || cacheEntry?.status || 'error';
    const filename = safeFilename(job?.filename || cacheEntry?.filename || `${id}.mkv`);
    const contentType = mimeTypeForFilename(filename);
    const disposition = buildContentDisposition(filename, download);

    if (status === 'error') {
      res.status(502).json({
        error: job?.error || cacheEntry?.error || 'Torrent download failed',
        status: 'error',
      });
      return;
    }

    // 1. Prefer serving directly from completed file on disk
    const diskPath = this.cache.resolveEntryFile(job?.relativeFilePath ? { id, relativeFilePath: job.relativeFilePath } : cacheEntry);
    const diskReady = status === 'ready' && diskPath && fs.existsSync(diskPath);

    // 1b. Multi-part split file across pool boxes (seamless virtual Range streaming)
    const storageParts = Array.isArray(cacheEntry?.storageParts) && cacheEntry.storageParts.length > 0
      ? cacheEntry.storageParts
      : null;
    if (!diskReady && storageParts && this.poolManager) {
      const totalSize = storageParts.reduce((s, p) => s + Math.max(0, Math.floor(p.sizeBytes || 0)), 0);
      const parsed = parseByteRange(req.headers.range, totalSize);
      if (!parsed.ok) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.end();
        return;
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'private, max-age=300');
      if (parsed.range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${parsed.range.start}-${parsed.range.end}/${totalSize}`);
        res.setHeader('Content-Length', String(parsed.range.end - parsed.range.start + 1));
      } else {
        res.status(200);
        res.setHeader('Content-Length', String(totalSize));
      }
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (!this._ensureStreamCapacity(res)) return;
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      const { stream } = this.poolManager.openSplitRangeStream(storageParts, id, {
        start: parsed.range?.start ?? 0,
        end: parsed.range?.end ?? null,
      });
      this._incrementStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._decrementStream(id);
      };
      req.on('close', () => {
        if (typeof stream.abort === 'function') stream.abort();
        release();
      });
      res.on('finish', release);
      res.on('close', release);
      stream.on('error', () => {
        release();
        if (!res.writableEnded) res.destroy();
      });
      stream.pipe(res);
      return;
    }

    // 1c. Single-box pool file: 1-hop HMAC-signed 302 redirect (365-day TTL).
    // Pass ?proxy=1 to force coordinator proxy fallback.
    const storageNode = cacheEntry?.storageNode;
    if (!diskReady && storageNode?.nodeId && this.poolManager) {
      const forceProxy = req.query?.proxy === '1' || req.query?.proxy === 'true';
      if (!forceProxy) {
        const redirectUrl = this.poolManager.buildDirectRedirectUrl(storageNode, id, { download });
        if (redirectUrl) {
          res.setHeader('Cache-Control', 'private, max-age=300');
          res.redirect(302, redirectUrl);
          return;
        }
      }
      let remote;
      try {
        remote = await this.poolManager.openRemoteStream(storageNode, id, {
          method: req.method === 'HEAD' ? 'HEAD' : 'GET',
          range: req.headers.range || null,
        });
      } catch (err) {
        if (!res.headersSent) {
          res.status(Number.isInteger(err?.statusCode) ? err.statusCode : 502).json({
            error: err?.message || 'Failed to stream file from storage pool box',
            code: 'POOL_STREAM_ERROR',
          });
        }
        return;
      }
      if (remote.status === 416) {
        res.status(416);
        if (remote.headers['content-range']) res.setHeader('Content-Range', remote.headers['content-range']);
        remote.abort();
        res.end();
        return;
      }
      if (remote.status < 200 || remote.status >= 300) {
        remote.stream.resume();
        res.status(remote.status >= 400 ? remote.status : 502).json({
          error: `Pool box "${storageNode.label}" returned HTTP ${remote.status}`,
          code: 'POOL_STREAM_ERROR',
        });
        return;
      }
      if (req.method !== 'HEAD' && !this._ensureStreamCapacity(res)) {
        remote.abort();
        return;
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.status(remote.status);
      if (remote.headers['content-range']) res.setHeader('Content-Range', remote.headers['content-range']);
      if (remote.headers['content-length']) res.setHeader('Content-Length', remote.headers['content-length']);
      if (req.method === 'HEAD') {
        remote.abort();
        res.end();
        return;
      }
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      this._incrementStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._decrementStream(id);
      };
      req.on('close', () => {
        remote.abort();
        release();
      });
      res.on('finish', release);
      res.on('close', release);
      remote.stream.on('error', () => {
        release();
        if (!res.writableEnded) res.destroy();
      });
      remote.stream.pipe(res);
      return;
    }

    const offloadState = cacheEntry?.offload?.state;
    if (!diskReady && offloadState === 'offloaded' && this.offloadManager?.canStreamOffloaded(id)) {
      const totalSize = Math.max(0, Math.floor(Number(cacheEntry.offload.totalBytes) || 0));
      let streamInfo;
      if (req.method === 'HEAD' && totalSize > 0) {
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', disposition);
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.status(200);
        res.setHeader('Content-Length', String(totalSize));
        res.end();
        return;
      }

      const preParsed = totalSize > 0 ? parseByteRange(req.headers.range, totalSize) : { ok: true, range: null };
      if (!preParsed.ok) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.end();
        return;
      }

      if (req.method !== 'HEAD' && !this._ensureStreamCapacity(res)) return;
      try {
        streamInfo = await this.offloadManager.openOffloadStream(id, {
          start: preParsed.range?.start ?? 0,
          end: preParsed.range?.end ?? null,
        });
      } catch (err) {
        if (!res.headersSent) {
          res.status(Number.isInteger(err?.statusCode) ? err.statusCode : 502).json({
            error: err?.message || 'Failed to stream file from GitHub',
            code: 'OFFLOAD_STREAM_ERROR',
          });
        }
        return;
      }

      const exactTotal = streamInfo.totalSize;
      const range = preParsed.range
        ? preParsed.range
        : (req.headers.range ? parseByteRange(req.headers.range, exactTotal).range : null);

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'private, max-age=300');
      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${exactTotal}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
      } else {
        res.status(200);
        res.setHeader('Content-Length', String(exactTotal));
      }
      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      this._incrementStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        this._decrementStream(id);
      };
      const stream = streamInfo.createReadable();
      if (this.streamIdleTimeoutMs > 0 && typeof res.setTimeout === 'function') {
        res.setTimeout(this.streamIdleTimeoutMs, () => {
          if (!stream.destroyed) stream.destroy();
          if (!res.writableEnded) res.destroy();
          release();
        });
      }
      stream.on('error', (err) => {
        release();
        if (!res.headersSent) {
          res.status(502).json({ error: err?.message || 'GitHub stream error' });
        } else {
          res.destroy(err);
        }
      });
      req.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        release();
      });
      res.on('finish', release);
      res.on('close', release);
      stream.pipe(res);
      return;
    }

    if (!diskReady && (offloadState === 'offloaded' || offloadState === 'restoring')) {
      res.status(409).json({
        error: offloadState === 'offloaded'
          ? 'File is stored on GitHub - restore it first'
          : 'File is currently being restored from GitHub',
        code: 'OFFLOADED',
      });
      return;
    }

    if (diskReady) {
      const stat = fs.statSync(diskPath);
      const totalSize = stat.size;
      const parsed = parseByteRange(req.headers.range, totalSize);
      if (!parsed.ok) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.end();
        return;
      }

      const range = parsed.range;
      if (req.method !== 'HEAD' && !this._ensureStreamCapacity(res)) return;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'private, max-age=3600');

      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
      } else {
        res.status(200);
        res.setHeader('Content-Length', String(totalSize));
      }

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      this._incrementStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        this._decrementStream(id);
      };

      const stream = fs.createReadStream(diskPath, range || undefined);
      if (this.streamIdleTimeoutMs > 0 && typeof res.setTimeout === 'function') {
        res.setTimeout(this.streamIdleTimeoutMs, () => {
          if (!stream.destroyed) stream.destroy();
          if (!res.writableEnded) res.destroy();
          release();
        });
      }
      stream.on('error', (err) => {
        release();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to read cached file' });
        } else {
          res.destroy(err);
        }
      });
      req.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        release();
      });
      res.on('finish', release);
      res.on('close', release);
      stream.pipe(res);
      return;
    }

    // 1b. Direct-URL download still in progress: ask the client to retry
    if (job?.kind === 'direct' && (job.status === 'downloading' || job.status === 'resolving')) {
      res.status(202);
      res.setHeader('Retry-After', '2');
      res.json({
        status: job.status,
        progress: Number((job.progress || 0).toFixed(4)),
        downloadedBytes: Math.max(0, Math.floor(job.downloadedBytes || 0)),
        totalBytes: Math.max(0, Math.floor(job.totalBytes || 0)),
        message: 'Downloading file into cache...',
      });
      return;
    }

    // 2. If still downloading and target WebTorrent file is available, stream progressively
    if (job?.status === 'downloading' && job.targetFile) {
      const file = job.targetFile;
      const totalSize = file.length || 0;
      const parsed = parseByteRange(req.headers.range, totalSize);
      if (!parsed.ok) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${totalSize}`);
        res.end();
        return;
      }

      const range = parsed.range;
      if (req.method !== 'HEAD' && !this._ensureStreamCapacity(res)) return;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Disposition', disposition);
      res.setHeader('Cache-Control', 'no-store');

      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${totalSize}`);
        res.setHeader('Content-Length', String(range.end - range.start + 1));
      } else {
        res.status(200);
        if (totalSize > 0) res.setHeader('Content-Length', String(totalSize));
      }

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      this._incrementStream(id);
      this._incrementTorrentStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        this._decrementStream(id);
        this._decrementTorrentStream(id);
      };

      const stream = file.createReadStream(range || undefined);
      if (this.streamIdleTimeoutMs > 0 && typeof res.setTimeout === 'function') {
        res.setTimeout(this.streamIdleTimeoutMs, () => {
          if (typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy();
          if (!res.writableEnded) res.destroy();
          release();
        });
      }
      stream.on('error', () => {
        release();
        if (!res.headersSent) {
          res.status(502).json({ error: 'Stream interrupted' });
        } else {
          res.end();
        }
      });
      req.on('close', () => {
        if (typeof stream.destroy === 'function' && !stream.destroyed) {
          stream.destroy();
        }
        release();
      });
      res.on('finish', release);
      res.on('close', release);
      stream.pipe(res);
      return;
    }

    // 3. Still resolving metadata (only while a live job owns the entry)
    if (status === 'resolving' && job) {
      res.status(202);
      res.setHeader('Retry-After', '2');
      res.json({
        status: 'resolving',
        message: 'Resolving torrent metadata...',
      });
      return;
    }

    // Stale cache-only entries (no live job) must not look like an active download.
    if (!job && (status === 'resolving' || status === 'downloading' || status === 'partial')) {
      res.status(409).json({
        error: 'Download is not active; start the job again',
        status: 'inactive',
      });
      return;
    }

    res.status(404).json({ error: 'Cached file not found' });
  }

  /**
   * Abort active torrent if running, delete cache entry & directory on disk.
   */
  removeJob(id) {
    if (!isValidJobId(id)) return false;
    const job = this.jobs.get(id);
    if (job) {
      this._clearTimers(job);
      if (job.abortController) {
        try {
          job.abortController.abort();
        } catch {
          // ignore abort errors
        }
      }
      this.jobs.delete(id);
      this._destroyTorrent(job, { destroyStore: false });
      this._notifyJobWaiters(job);
    }
    this.cache.removeEntry(id);
    this.cache.saveSync();
    return true;
  }

  async shutdown() {
    this.closing = true;
    const clients = new Set();
    for (const job of this.jobs.values()) {
      this._clearTimers(job);
      if (job.abortController) {
        try {
          job.abortController.abort();
        } catch {
          // ignore abort errors
        }
      }
      if (job.client) {
        clients.add(job.client);
        job.client = null;
      }
      if (job.torrent) {
        this._destroyTorrent(job, { destroyStore: false, destroyClient: false });
      }
      this._notifyJobWaiters(job);
    }
    for (const client of this.clients) {
      clients.add(client);
    }
    this.clients.clear();
    await Promise.all([...clients].map((client) => new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        if (client.destroyed) {
          clearTimeout(timer);
          resolve();
          return;
        }
        client.destroy(() => {
          clearTimeout(timer);
          resolve();
        });
      } catch {
        clearTimeout(timer);
        resolve();
      }
    })));
    this.cache.stop();
  }
}

export default LeecherManager;
