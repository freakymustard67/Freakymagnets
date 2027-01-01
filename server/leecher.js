import fs from 'node:fs';
import path from 'node:path';
import {
  buildMagnet,
  isValidInfoHash,
  isValidJobId,
  isVideoFilename,
  jobIdFor,
  mimeTypeForFilename,
  normalizeInfoHash,
  parseMagnet,
  safeEncodeURIComponent,
  safeFilename,
} from './torrent-parser.js';
import { isPathInside } from './cache.js';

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

export class LeecherManager {
  constructor({
    cache,
    maxConns = 80,
    downloadLimit = -1,
    uploadLimit = -1,
    metadataTimeoutMs = 90_000,
    webTorrentFactory = null,
  }) {
    this.cache = cache;
    this.maxConns = maxConns;
    this.downloadLimit = downloadLimit;
    this.uploadLimit = uploadLimit;
    this.metadataTimeoutMs = metadataTimeoutMs;
    this.webTorrentFactory = webTorrentFactory;

    this.client = null;
    this.clientPromise = null;
    this.jobs = new Map();
    this.activeStreamCounts = new Map();
    this.torrentStreamCounts = new Map();
    this.closing = false;

    this.cache.getProtectedIds = () => this.getProtectedIds();
    this.cache.onEvict = (id) => {
      const job = this.jobs.get(id);
      if (job && !job.torrent && !this._hasActiveStreams(id)) {
        this.jobs.delete(id);
      }
    };
  }

  /**
   * Restore completed cached items into the job view on startup.
   */
  init() {
    for (const entry of this.cache.listEntries()) {
      const filePath = this.cache.resolveEntryFile(entry);
      if (entry.status === 'ready' && filePath && fs.existsSync(filePath)) {
        if (!isValidInfoHash(entry.infoHash)) {
          console.warn(`[leecher] skipping cached entry ${entry.id}: invalid or missing infoHash`);
          continue;
        }
        let magnet;
        try {
          magnet = buildMagnet({ infoHash: entry.infoHash, name: entry.title || entry.filename });
        } catch (err) {
          console.warn(`[leecher] skipping cached entry ${entry.id}: ${err.message}`);
          continue;
        }
        let size = entry.sizeBytes;
        try {
          size = fs.statSync(filePath).size;
        } catch {
          // keep recorded size
        }
        this.jobs.set(entry.id, {
          id: entry.id,
          infoHash: entry.infoHash,
          fileIdx: entry.fileIdx ?? null,
          magnet,
          title: entry.title || entry.filename || entry.id,
          filename: entry.filename || path.basename(filePath),
          relativeFilePath: entry.relativeFilePath,
          type: entry.type || '',
          imdbId: entry.imdbId || '',
          season: entry.season ?? null,
          episode: entry.episode ?? null,
          poster: entry.poster || '',
          status: 'ready',
          progress: 1,
          downloadedBytes: size,
          totalBytes: size,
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
        });
      }
    }
    return this;
  }

  async _getClient() {
    if (this.client) return this.client;
    if (this.clientPromise) return this.clientPromise;

    this.clientPromise = (async () => {
      let instance;
      if (this.webTorrentFactory) {
        instance = await this.webTorrentFactory();
      } else {
        const mod = await import('webtorrent');
        const WebTorrent = mod.default || mod;
        instance = new WebTorrent({
          dht: true,
          tracker: true,
          maxConns: this.maxConns,
          downloadLimit: this.downloadLimit,
          uploadLimit: this.uploadLimit,
        });
      }

      instance.on('error', (err) => {
        console.error('[leecher] WebTorrent client error:', err?.message || err);
      });

      this.client = instance;
      return instance;
    })();

    try {
      return await this.clientPromise;
    } catch (err) {
      this.clientPromise = null;
      throw err;
    }
  }

  _hasActiveStreams(id) {
    return (this.activeStreamCounts.get(id) || 0) > 0;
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
    return protectedSet;
  }

  _serializeJob(job, baseUrl = '') {
    const safeName = safeFilename(job.filename || job.title || `${job.infoHash.slice(0, 8)}.mkv`);
    const encodedName = safeEncodeURIComponent(safeName);
    const prefix = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
    const directUrl = `${prefix}/dl/${job.id}/${encodedName}`;
    const downloadUrl = `${directUrl}?download=1`;

    return {
      id: job.id,
      infoHash: job.infoHash,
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
      downloadedBytes: Math.max(0, Math.floor(job.downloadedBytes || 0)),
      totalBytes: Math.max(0, Math.floor(job.totalBytes || 0)),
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
    };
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

  _destroyTorrent(job, { destroyStore = false } = {}) {
    const torrent = job.torrent;
    if (!torrent) return;
    job.torrent = null;
    job.targetFile = null;
    job.pendingDestroy = false;
    try {
      torrent.destroy({ destroyStore }, () => {});
    } catch {
      // ignore destroy errors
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

    this.cache.upsertEntry({
      id: job.id,
      sizeBytes: downloaded,
      status: job.status,
      lastAccessedAt: job.lastAccessedAt,
    });

    if (total > 0 && (downloaded >= total || file.progress >= 1 || torrent.done)) {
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
      infoHash: job.infoHash,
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
      lastAccessedAt: job.lastAccessedAt,
    });
    this.cache.saveSync();

    // Stop seeding after completion to preserve upload bandwidth while keeping files on disk.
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
    job.status = 'error';
    job.error = message || 'Torrent failed';
    job.downloadSpeed = 0;
    job.uploadSpeed = 0;
    job.peers = 0;
    job.etaSeconds = null;
    this.cache.upsertEntry({
      id: job.id,
      status: 'error',
      lastAccessedAt: job.lastAccessedAt,
    });
    this._destroyTorrent(job, { destroyStore: false });
  }

  /**
   * Start (or deduplicate) a leeching job.
   */
  async startJob(input = {}, baseUrl = '') {
    let infoHash;
    let magnet;
    let parsedName = '';

    if (input.magnet) {
      const parsed = parseMagnet(input.magnet);
      infoHash = parsed.infoHash;
      magnet = parsed.magnet;
      parsedName = parsed.name;
    } else if (input.infoHash) {
      infoHash = normalizeInfoHash(input.infoHash);
      magnet = buildMagnet({ infoHash, name: input.filename || input.title || '' });
    } else {
      throw new Error('Either magnet or infoHash is required');
    }

    const rawIdx = input.fileIdx;
    const fileIdx = rawIdx !== undefined && rawIdx !== null && rawIdx !== '' && Number.isInteger(Number(rawIdx)) && Number(rawIdx) >= 0
      ? Number(rawIdx)
      : null;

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
        this._destroyTorrent(existing, { destroyStore: false });
        this.jobs.delete(id);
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
        };
        this.jobs.set(id, restored);
        this.cache.touch(id);
        return { job: this._serializeJob(restored, baseUrl), reused: true };
      }
    }

    // 3. Evict LRU cache space before starting a new download
    this.cache.enforceCap({ protectedIds: this.getProtectedIds([id]) });

    const entryDir = this.cache.ensureEntryDir(id);
    const filename = safeFilename(input.filename || parsedName || input.title, `${infoHash.slice(0, 8)}.mkv`);

    const job = {
      id,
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
      sizeBytes: 0,
      status: 'resolving',
      createdAt: now,
      lastAccessedAt: now,
    });

    const client = await this._getClient();
    if (this.closing || !this.jobs.has(id)) {
      return { job: this._serializeJob(job, baseUrl), reused: false };
    }

    // Avoid duplicate infoHash collisions inside WebTorrent client
    const existingTorrent = typeof client.get === 'function' ? await client.get(infoHash) : null;
    if (existingTorrent) {
      // Reuse existing torrent handle cleanly by selecting target file on it
      this._attachTorrent(job, existingTorrent);
      return { job: this._serializeJob(job, baseUrl), reused: true };
    }

    job.metadataTimer = setTimeout(() => {
      if (job.status === 'resolving' && (!job.torrent || (job.torrent.numPeers || 0) === 0)) {
        this._failJob(job, 'Timed out waiting for torrent metadata (0 peers found).');
      }
    }, this.metadataTimeoutMs);
    if (typeof job.metadataTimer.unref === 'function') {
      job.metadataTimer.unref();
    }

    try {
      const torrent = client.add(magnet, {
        path: entryDir,
        deselect: true,
      });
      this._attachTorrent(job, torrent);
    } catch (err) {
      this._failJob(job, `Failed to start torrent: ${err.message}`);
    }

    return { job: this._serializeJob(job, baseUrl), reused: false };
  }

  _attachTorrent(job, torrent) {
    job.torrent = torrent;

    const onError = (err) => {
      if (job.finalized || job.status === 'ready') return;
      this._failJob(job, err?.message || 'Torrent error');
    };

    const onReady = () => {
      if (job.finalized || !this.jobs.has(job.id) || job.status === 'error') return;
      if (job.metadataTimer) {
        clearTimeout(job.metadataTimer);
        job.metadataTimer = null;
      }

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
      job.status = 'downloading';

      // Evict LRU cache now that exact file size is known
      this.cache.enforceCap({
        protectedIds: this.getProtectedIds([job.id]),
        incomingBytes: targetFile.length || 0,
      });

      this.cache.upsertEntry({
        id: job.id,
        relativeFilePath: job.relativeFilePath,
        filename: job.filename,
        sizeBytes: targetFile.downloaded || 0,
        status: 'downloading',
        lastAccessedAt: job.lastAccessedAt,
      });

      // Select only the target file (WebTorrent prioritizes sequential streaming)
      targetFile.select();

      this._syncJobProgress(job);
      if (!job.finalized && !job.progressTimer) {
        job.progressTimer = setInterval(() => this._syncJobProgress(job), 1000);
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
      if (!job.finalized) {
        this._syncJobProgress(job);
        if (job.targetFile && (job.targetFile.downloaded >= job.targetFile.length || torrent.done)) {
          this._finalizeJob(job);
        }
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
      res.status(502).json({ error: job?.error || 'Torrent download failed', status: 'error' });
      return;
    }

    // 1. Prefer serving directly from completed file on disk
    const diskPath = this.cache.resolveEntryFile(job?.relativeFilePath ? { id, relativeFilePath: job.relativeFilePath } : cacheEntry);
    const diskReady = status === 'ready' && diskPath && fs.existsSync(diskPath);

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

      this._incrementStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._decrementStream(id);
      };

      const stream = fs.createReadStream(diskPath, range || undefined);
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

      this._incrementStream(id);
      this._incrementTorrentStream(id);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this._decrementStream(id);
        this._decrementTorrentStream(id);
      };

      const stream = file.createReadStream(range || undefined);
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

    // 3. Still resolving metadata
    if (status === 'resolving') {
      res.status(202);
      res.setHeader('Retry-After', '2');
      res.json({
        status: 'resolving',
        message: 'Resolving torrent metadata...',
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
      this._destroyTorrent(job, { destroyStore: false });
      this.jobs.delete(id);
    }
    this.cache.removeEntry(id);
    this.cache.saveSync();
    return true;
  }

  async shutdown() {
    this.closing = true;
    for (const job of this.jobs.values()) {
      this._clearTimers(job);
      if (job.torrent) {
        this._destroyTorrent(job, { destroyStore: false });
      }
    }
    if (this.client) {
      const client = this.client;
      this.client = null;
      await new Promise((resolve) => {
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
      });
    }
    this.cache.stop();
  }
}

export default LeecherManager;
