import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { detectDiskStats, computeCacheCap, measureAllocatedDirBytes } from './config.js';
import { isDirectJobId, isHlsJobId, isValidInfoHash, isValidJobId, normalizeInfoHash } from './torrent-parser.js';

const META_FILENAME = 'cache-meta.json';
const MAINTENANCE_INTERVAL_MS = 30_000;
const SAVE_RETRY_INITIAL_MS = 1_000;
const SAVE_RETRY_MAX_MS = 60_000;

export const OFFLOAD_STATES = ['queued', 'uploading', 'offloaded', 'restoring', 'error'];

function toNonNegativeInt(value, fallback = 0) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.floor(parsed));
}

/**
 * Normalize a persisted offload record to the public 11-field shape.
 */
export function sanitizeOffloadRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (!OFFLOAD_STATES.includes(value.state)) return null;
  const progress = Number(value.progress);
  return {
    state: value.state,
    progress: Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0,
    uploadedBytes: toNonNegativeInt(value.uploadedBytes),
    totalBytes: toNonNegativeInt(value.totalBytes),
    chunkIndex: toNonNegativeInt(value.chunkIndex),
    chunkCount: toNonNegativeInt(value.chunkCount),
    releaseTag: typeof value.releaseTag === 'string' && value.releaseTag ? value.releaseTag : null,
    releaseUrl: typeof value.releaseUrl === 'string' && value.releaseUrl ? value.releaseUrl : null,
    error: typeof value.error === 'string' && value.error ? value.error : null,
    updatedAt: toNonNegativeInt(value.updatedAt),
  };
}

export function isPoolLocked(entry) {
  return Boolean(entry?.storageNode?.nodeId || (Array.isArray(entry?.storageParts) && entry.storageParts.length > 0));
}

function sanitizeStorageParts(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const parts = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const nodeId = typeof item.nodeId === 'string' ? item.nodeId.trim().toLowerCase() : '';
    const filename = typeof item.filename === 'string' ? item.filename : '';
    const start = Number(item.start);
    const end = Number(item.end);
    const sizeBytes = Number(item.sizeBytes);
    if (!nodeId || nodeId === 'local' || !filename) continue;
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) continue;
    parts.push({
      index: Number.isInteger(item.index) ? item.index : parts.length,
      nodeId,
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 64) : nodeId,
      filename,
      start: Number.isFinite(start) && start >= 0 ? Math.floor(start) : 0,
      end: Number.isFinite(end) && end >= 0 ? Math.floor(end) : Math.max(0, Math.floor(sizeBytes) - 1),
      sizeBytes: Math.floor(sizeBytes),
    });
  }
  return parts.length > 0 ? parts.sort((a, b) => a.start - b.start) : null;
}

/**
 * Entries with an active or completed offload record (or stored on a pool peer)
 * are locked against LRU eviction, purge, and missing-file maintenance pruning.
 */
export function isOffloadLocked(entry) {
  if (isPoolLocked(entry)) return true;
  const state = entry?.offload?.state;
  return state === 'offloaded' || state === 'restoring' || state === 'queued' || state === 'uploading';
}

function sanitizeStorageNode(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const nodeId = typeof value.nodeId === 'string' ? value.nodeId.trim().toLowerCase() : '';
  if (!nodeId || nodeId === 'local') return null;
  const sizeBytes = Number(value.sizeBytes);
  return {
    nodeId,
    label: typeof value.label === 'string' && value.label.trim() ? value.label.trim().slice(0, 64) : nodeId,
    filename: typeof value.filename === 'string' ? value.filename : '',
    sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? Math.floor(sizeBytes) : 0,
    movedAt: toNonNegativeInt(value.movedAt),
  };
}

/**
 * Check that `candidatePath` resides strictly inside `rootDir`.
 */
export function isPathInside(rootDir, candidatePath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class DiskCacheManager {
  constructor({
    cacheDir,
    capBytes,
    targetCapBytes,
    minFreeDiskBytes,
    envCapBytes,
    envCapGb,
    forceCap = false,
    autoEvict = true,
    onEvict = null,
    getProtectedIds = null,
    maintenanceIntervalMs = MAINTENANCE_INTERVAL_MS,
  }) {
    this.cacheDir = path.resolve(cacheDir);
    this.metaPath = path.join(this.cacheDir, META_FILENAME);
    this.capBytes = capBytes;
    this.targetCapBytes = targetCapBytes ?? capBytes;
    this.minFreeDiskBytes = minFreeDiskBytes;
    this.envCapBytes = envCapBytes;
    this.envCapGb = envCapGb;
    this.forceCap = forceCap;
    this.autoEvict = Boolean(autoEvict);
    this.onEvict = onEvict;
    this.getProtectedIds = getProtectedIds;
    this.maintenanceIntervalMs = maintenanceIntervalMs;

    this.entries = new Map();
    this.usedBytes = 0;
    this.diskStatsCache = null;
    this.saveTimer = null;
    this.saveRetryTimer = null;
    this.saveRetryDelayMs = 0;
    this.maintenanceTimer = null;
    this.initialized = false;
    this.stopped = false;
  }

  init() {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const metaState = this._loadMeta();
    if (metaState.corrupted) {
      this._recoverEntriesFromDisk();
    } else {
      this._cleanupOrphans();
    }
    this._reconcileDiskSizes();
    this.usedBytes = measureAllocatedDirBytes(this.cacheDir, { ignoreMeta: true });
    this.saveSync();

    if (this.autoEvict && this.maintenanceIntervalMs > 0 && !this.maintenanceTimer) {
      this.maintenanceTimer = setInterval(() => {
        try {
          const protectedIds = this.getProtectedIds ? this.getProtectedIds() : new Set();
          this.enforceCap({ protectedIds, incomingBytes: 0 });
        } catch (err) {
          console.error('[cache] maintenance sweep error:', err.message);
        }
      }, this.maintenanceIntervalMs);
      if (typeof this.maintenanceTimer.unref === 'function') {
        this.maintenanceTimer.unref();
      }
    }

    this.initialized = true;
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.saveRetryTimer) {
      clearTimeout(this.saveRetryTimer);
      this.saveRetryTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saveSync();
    }
  }

  _quarantineMetaFile() {
    const stamp = Date.now();
    let target = `${this.metaPath}.corrupt-${stamp}`;
    let suffix = 1;
    while (fs.existsSync(target)) {
      target = `${this.metaPath}.corrupt-${stamp}-${suffix}`;
      suffix += 1;
    }
    try {
      fs.renameSync(this.metaPath, target);
      console.warn(`[cache] quarantined corrupt metadata index to ${path.basename(target)}`);
    } catch (err) {
      console.warn('[cache] failed to quarantine corrupt metadata index:', err.message);
    }
  }

  _recoverEntriesFromDisk() {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(this.cacheDir, { withFileTypes: true });
    } catch {
      return;
    }
    const now = Date.now();
    for (const dirent of dirEntries) {
      if (!dirent.isDirectory()) continue;
      const id = dirent.name;
      if (!isValidJobId(id) || this.entries.has(id)) continue;
      const direct = isDirectJobId(id);
      const hls = isHlsJobId(id);
      const nonTorrent = direct || hls;
      const suffix = nonTorrent ? '' : id.slice(41);
      const fileIdx = suffix === 'auto' ? null : Number(suffix);
      this.entries.set(id, {
        id,
        kind: hls ? 'hls' : (direct ? 'direct' : 'torrent'),
        sourceUrl: '',
        infoHash: nonTorrent ? '' : id.slice(0, 40),
        fileIdx: Number.isInteger(fileIdx) && fileIdx >= 0 ? fileIdx : null,
        dirName: id,
        relativeFilePath: null,
        filename: '',
        title: '',
        poster: '',
        type: '',
        imdbId: '',
        season: null,
        episode: null,
        sizeBytes: 0,
        status: 'partial',
        error: null,
        createdAt: now,
        lastAccessedAt: now,
        offload: null,
        storageNode: null,
        storageParts: null,
      });
    }
    if (this.entries.size > 0) {
      console.warn(`[cache] recovered ${this.entries.size} cache director${this.entries.size === 1 ? 'y' : 'ies'} from disk after metadata corruption`);
    }
  }

  _loadMeta() {
    this.entries.clear();
    if (!fs.existsSync(this.metaPath)) return { corrupted: false };

    let parsed;
    try {
      const raw = fs.readFileSync(this.metaPath, 'utf8');
      parsed = JSON.parse(raw);
    } catch (err) {
      console.warn('[cache] failed to parse metadata index; quarantining file and preserving cache directories:', err.message);
      this._quarantineMetaFile();
      return { corrupted: true };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.entries)) {
      console.warn('[cache] metadata index has invalid structure; quarantining file and preserving cache directories');
      this._quarantineMetaFile();
      return { corrupted: true };
    }

    for (const item of parsed.entries) {
      if (!item || !isValidJobId(item.id)) continue;

      const hls = item.kind === 'hls' || isHlsJobId(item.id);
      const direct = !hls && (item.kind === 'direct' || isDirectJobId(item.id));
      const nonTorrent = hls || direct;
      let infoHash = '';
      if (!nonTorrent) {
        if (item.infoHash !== undefined && item.infoHash !== null && item.infoHash !== '') {
          try {
            infoHash = normalizeInfoHash(item.infoHash);
          } catch {
            infoHash = '';
          }
        }
        if (!infoHash) {
          const derived = item.id.slice(0, 40);
          if (!isValidInfoHash(derived)) {
            console.warn(`[cache] skipping entry ${item.id}: missing or invalid infoHash`);
            continue;
          }
          infoHash = derived;
          console.warn(`[cache] entry ${item.id} has ${item.infoHash ? 'invalid' : 'missing'} infoHash; deriving from id`);
        }
      }

      const dirName = item.dirName && item.dirName === item.id ? item.dirName : item.id;
      this.entries.set(item.id, {
        id: item.id,
        kind: hls ? 'hls' : (direct ? 'direct' : 'torrent'),
        sourceUrl: nonTorrent && typeof item.sourceUrl === 'string' ? item.sourceUrl : '',
        infoHash,
        fileIdx: nonTorrent ? null : (item.fileIdx ?? null),
        dirName,
        relativeFilePath: typeof item.relativeFilePath === 'string' ? item.relativeFilePath : null,
        filename: item.filename || '',
        title: item.title || '',
        poster: item.poster || '',
        type: item.type || '',
        imdbId: item.imdbId || '',
        season: item.season ?? null,
        episode: item.episode ?? null,
        sizeBytes: Number.isFinite(item.sizeBytes) ? Math.max(0, Math.floor(item.sizeBytes)) : 0,
        status: item.status || 'partial',
        error: typeof item.error === 'string' && item.error ? item.error : null,
        createdAt: item.createdAt || Date.now(),
        lastAccessedAt: item.lastAccessedAt || item.createdAt || Date.now(),
        offload: sanitizeOffloadRecord(item.offload),
        storageNode: sanitizeStorageNode(item.storageNode),
        storageParts: sanitizeStorageParts(item.storageParts),
      });
    }
    return { corrupted: false };
  }

  /**
   * Remove directories inside cacheDir that are not tracked in metadata,
   * and stale temp metadata files.
   */
  _cleanupOrphans() {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(this.cacheDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const dirent of dirEntries) {
      const name = dirent.name;
      if (name === META_FILENAME) continue;

      const fullPath = path.join(this.cacheDir, name);
      if (!isPathInside(this.cacheDir, fullPath)) continue;

      if (dirent.isFile() && name.endsWith('.tmp')) {
        try {
          fs.rmSync(fullPath, { force: true });
        } catch {
          // ignore
        }
        continue;
      }

      if (dirent.isDirectory()) {
        if (!this.entries.has(name)) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
          } catch (err) {
            console.warn(`[cache] failed to remove orphan dir ${name}:`, err.message);
          }
        }
      }
    }

    // Remove metadata entries whose backing directory is missing if they were marked ready
    for (const [id, entry] of this.entries.entries()) {
      if (isOffloadLocked(entry)) continue;
      const entryDir = this.resolveEntryDir(id);
      if (!entryDir || !fs.existsSync(entryDir)) {
        this.entries.delete(id);
      } else if (entry.status === 'ready') {
        const filePath = this.resolveEntryFile(entry);
        if (!filePath || !fs.existsSync(filePath)) {
          this.entries.delete(id);
          try {
            fs.rmSync(entryDir, { recursive: true, force: true });
          } catch {
            // ignore
          }
        }
      }
    }
  }

  _reconcileDiskSizes() {
    for (const entry of this.entries.values()) {
      const offloadState = entry.offload?.state;
      if (offloadState === 'offloaded' || offloadState === 'restoring' || isPoolLocked(entry)) {
        entry.sizeBytes = 0;
        continue;
      }
      const entryDir = this.resolveEntryDir(entry.id);
      if (!entryDir) continue;
      entry.sizeBytes = measureAllocatedDirBytes(entryDir, { ignoreMeta: false });
    }
  }

  resolveEntryDir(id) {
    if (!isValidJobId(id)) return null;
    const candidate = path.resolve(this.cacheDir, id);
    if (!isPathInside(this.cacheDir, candidate)) return null;
    return candidate;
  }

  resolveEntryFile(entryOrId) {
    const entry = typeof entryOrId === 'string' ? this.entries.get(entryOrId) : entryOrId;
    if (!entry || !entry.relativeFilePath) return null;
    const entryDir = this.resolveEntryDir(entry.id);
    if (!entryDir) return null;
    const candidate = path.resolve(entryDir, entry.relativeFilePath);
    if (!isPathInside(entryDir, candidate)) return null;
    return candidate;
  }

  ensureEntryDir(id) {
    const dir = this.resolveEntryDir(id);
    if (!dir) throw new Error('Invalid cache entry ID');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  getEntry(id) {
    if (!isValidJobId(id)) return null;
    return this.entries.get(id) || null;
  }

  listEntries() {
    return [...this.entries.values()].sort((a, b) => (b.lastAccessedAt || 0) - (a.lastAccessedAt || 0));
  }

  upsertEntry(data) {
    if (!data || !isValidJobId(data.id)) {
      throw new Error('Cannot upsert cache entry with invalid id');
    }
    const now = Date.now();
    const existing = this.entries.get(data.id);
    const prevSize = existing?.sizeBytes ?? 0;

    let sizeBytes = data.sizeBytes !== undefined
      ? Math.max(0, Math.floor(Number(data.sizeBytes) || 0))
      : (existing?.sizeBytes ?? 0);
    if (!existing) {
      const entryDir = this.resolveEntryDir(data.id);
      if (entryDir) {
        sizeBytes = measureAllocatedDirBytes(entryDir, { ignoreMeta: false });
      }
    }

    const entry = {
      id: data.id,
      kind: data.kind ?? existing?.kind ?? (isHlsJobId(data.id) ? 'hls' : (isDirectJobId(data.id) ? 'direct' : 'torrent')),
      sourceUrl: data.sourceUrl ?? existing?.sourceUrl ?? '',
      infoHash: data.infoHash ?? existing?.infoHash ?? '',
      fileIdx: data.fileIdx !== undefined ? data.fileIdx : (existing?.fileIdx ?? null),
      dirName: data.id,
      relativeFilePath: data.relativeFilePath !== undefined
        ? data.relativeFilePath
        : (existing?.relativeFilePath ?? null),
      filename: data.filename !== undefined ? data.filename : (existing?.filename ?? ''),
      title: data.title !== undefined ? data.title : (existing?.title ?? ''),
      poster: data.poster !== undefined ? data.poster : (existing?.poster ?? ''),
      type: data.type !== undefined ? data.type : (existing?.type ?? ''),
      imdbId: data.imdbId !== undefined ? data.imdbId : (existing?.imdbId ?? ''),
      season: data.season !== undefined ? data.season : (existing?.season ?? null),
      episode: data.episode !== undefined ? data.episode : (existing?.episode ?? null),
      sizeBytes,
      status: data.status ?? existing?.status ?? 'resolving',
      error: data.error !== undefined
        ? (typeof data.error === 'string' && data.error ? data.error : null)
        : (existing?.error ?? null),
      createdAt: existing?.createdAt ?? data.createdAt ?? now,
      lastAccessedAt: data.lastAccessedAt ?? existing?.lastAccessedAt ?? now,
      offload: data.offload !== undefined
        ? sanitizeOffloadRecord(data.offload)
        : (existing?.offload ?? null),
      storageNode: data.storageNode !== undefined
        ? sanitizeStorageNode(data.storageNode)
        : (existing?.storageNode ?? null),
      storageParts: data.storageParts !== undefined
        ? sanitizeStorageParts(data.storageParts)
        : (existing?.storageParts ?? null),
    };

    this.entries.set(entry.id, entry);
    if (this.initialized) {
      const delta = entry.sizeBytes - prevSize;
      if (delta !== 0) this.usedBytes = Math.max(0, this.usedBytes + delta);
    }
    this.scheduleSave();
    return entry;
  }

  touch(id) {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.lastAccessedAt = Date.now();
    this.scheduleSave();
    return true;
  }

  getUsedBytes() {
    return this.usedBytes;
  }

  refreshUsedBytes() {
    this.usedBytes = measureAllocatedDirBytes(this.cacheDir, { ignoreMeta: true });
    return this.usedBytes;
  }

  _getDiskStatsCached(maxAgeMs = 5000) {
    const now = Date.now();
    if (this.diskStatsCache && now - this.diskStatsCache.at < maxAgeMs) {
      return this.diskStatsCache.value;
    }
    const value = detectDiskStats(this.cacheDir);
    this.diskStatsCache = { at: now, value };
    return value;
  }

  getDiskStats() {
    const disk = detectDiskStats(this.cacheDir);
    const computed = computeCacheCap({
      freeDiskBytes: disk.freeDiskBytes,
      totalDiskBytes: disk.totalDiskBytes,
      existingCacheBytes: this.getUsedBytes(),
      envCapBytes: this.envCapBytes,
      envCapGb: this.envCapGb,
      force: this.forceCap,
      envMinFreeBytes: this.minFreeDiskBytes,
    });
    return {
      freeDiskBytes: disk.freeDiskBytes,
      totalDiskBytes: disk.totalDiskBytes,
      capBytes: this.capBytes ?? computed.capBytes,
      targetCapBytes: this.targetCapBytes ?? computed.targetCapBytes,
      minFreeDiskBytes: this.minFreeDiskBytes ?? computed.minFreeDiskBytes,
    };
  }

  getStats({ includeEntries = false } = {}) {
    const disk = this._getDiskStatsCached();
    const usedBytes = this.getUsedBytes();
    const capBytes = this.capBytes;
    const stats = {
      cacheDir: this.cacheDir,
      usedBytes,
      capBytes,
      targetCapBytes: this.targetCapBytes,
      minFreeDiskBytes: this.minFreeDiskBytes,
      freeDiskBytes: disk.freeDiskBytes,
      totalDiskBytes: disk.totalDiskBytes,
      entryCount: this.entries.size,
      itemCount: this.entries.size,
      utilization: capBytes > 0 ? Math.min(1, Number((usedBytes / capBytes).toFixed(4))) : 0,
      autoEvict: this.autoEvict,
    };
    if (includeEntries) {
      stats.entries = this.listEntries().map((entry) => ({
        ...entry,
        offload: entry.offload ? sanitizeOffloadRecord(entry.offload) : null,
        storageNode: entry.storageNode ? sanitizeStorageNode(entry.storageNode) : null,
        storageParts: entry.storageParts ? sanitizeStorageParts(entry.storageParts) : null,
      }));
    }
    return stats;
  }

  /**
   * LRU eviction:
   * Evicts non-protected entries (completed/error first, then inactive partials),
   * oldest lastAccessedAt first, until:
   *   usedBytes + incomingBytes <= capBytes AND freeDiskBytes >= minFreeDiskBytes
   * or no evictable entries remain.
   */
  enforceCap({ protectedIds = new Set(), incomingBytes = 0 } = {}) {
    const protectedSet = protectedIds instanceof Set ? protectedIds : new Set(protectedIds);
    const neededIncoming = Math.max(0, Math.floor(Number(incomingBytes) || 0));

    let usedBytes = this.getUsedBytes();
    const disk = detectDiskStats(this.cacheDir);
    let freeDiskBytes = disk.freeDiskBytes;

    const needsEviction = () =>
      usedBytes + neededIncoming > this.capBytes ||
      freeDiskBytes < this.minFreeDiskBytes + neededIncoming;

    if (!this.autoEvict || !needsEviction()) {
      return { evicted: [], usedBytes, freeDiskBytes };
    }

    const candidates = [...this.entries.values()]
      .filter((entry) => !protectedSet.has(entry.id) && !isOffloadLocked(entry))
      .sort((a, b) => {
        // Tier 0: completed / error; Tier 1: inactive partials (resolving / downloading)
        const tierA = a.status === 'ready' || a.status === 'error' ? 0 : 1;
        const tierB = b.status === 'ready' || b.status === 'error' ? 0 : 1;
        if (tierA !== tierB) return tierA - tierB;

        const accessDiff = (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0);
        if (accessDiff !== 0) return accessDiff;

        // Break timestamp ties by evicting errored entries before completed ones
        if (a.status === 'error' && b.status !== 'error') return -1;
        if (b.status === 'error' && a.status !== 'error') return 1;
        return (a.createdAt || 0) - (b.createdAt || 0);
      });

    const evicted = [];
    for (const candidate of candidates) {
      if (!needsEviction()) break;
      const freedBytes = this.removeEntry(candidate.id, { notify: true });
      usedBytes = this.getUsedBytes();
      freeDiskBytes += Math.max(0, freedBytes);
      if (!this.entries.has(candidate.id)) {
        evicted.push({ id: candidate.id, freedBytes, status: candidate.status });
      }
    }

    if (evicted.length > 0) {
      this.saveSync();
    }

    return {
      evicted,
      usedBytes: this.getUsedBytes(),
      freeDiskBytes,
    };
  }

  removeEntry(id, { notify = false } = {}) {
    if (!isValidJobId(id)) return 0;
    const entryDir = this.resolveEntryDir(id);
    const entryBefore = this.entries.get(id);
    const trackedBefore = entryBefore?.sizeBytes ?? 0;
    let freedBytes = 0;

    if (entryDir && fs.existsSync(entryDir)) {
      const beforeBytes = measureAllocatedDirBytes(entryDir, { ignoreMeta: false });
      try {
        fs.rmSync(entryDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[cache] failed removing ${entryDir}:`, err.message);
      }
      const stillExists = fs.existsSync(entryDir);
      const remainingBytes = stillExists ? measureAllocatedDirBytes(entryDir, { ignoreMeta: false }) : 0;
      freedBytes = Math.max(0, beforeBytes - remainingBytes);
      if (stillExists) {
        if (entryBefore && entryBefore.sizeBytes !== remainingBytes) {
          entryBefore.sizeBytes = remainingBytes;
          this.usedBytes = Math.max(0, this.usedBytes + (remainingBytes - trackedBefore));
          this.scheduleSave();
        }
        return freedBytes;
      }
    }

    const existed = this.entries.delete(id);
    if (existed) {
      this.usedBytes = Math.max(0, this.usedBytes - trackedBefore);
      this.scheduleSave();
      if (notify && typeof this.onEvict === 'function') {
        try {
          this.onEvict(id);
        } catch {
          // ignore callback errors
        }
      }
    }
    return freedBytes;
  }

  purge({ protectedIds = new Set() } = {}) {
    const protectedSet = protectedIds instanceof Set ? protectedIds : new Set(protectedIds);
    const removed = [];
    let freedBytes = 0;

    for (const id of [...this.entries.keys()]) {
      if (protectedSet.has(id)) continue;
      const entry = this.entries.get(id);
      if (isOffloadLocked(entry)) continue;
      freedBytes += this.removeEntry(id, { notify: true });
      if (!this.entries.has(id)) removed.push(id);
    }

    this.saveSync();
    return { removed, freedBytes, stats: this.getStats({ includeEntries: true }) };
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 250);
    if (typeof this.saveTimer.unref === 'function') {
      this.saveTimer.unref();
    }
  }

  _scheduleSaveRetry() {
    if (this.stopped || this.saveRetryTimer) return;
    const delay = this.saveRetryDelayMs > 0
      ? Math.min(this.saveRetryDelayMs * 2, SAVE_RETRY_MAX_MS)
      : SAVE_RETRY_INITIAL_MS;
    this.saveRetryDelayMs = delay;
    this.saveRetryTimer = setTimeout(() => {
      this.saveRetryTimer = null;
      this.saveSync();
    }, delay);
    if (typeof this.saveRetryTimer.unref === 'function') {
      this.saveRetryTimer.unref();
    }
  }

  saveSync() {
    let tmpPath = null;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const tmpName = `${META_FILENAME}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      tmpPath = path.join(this.cacheDir, tmpName);
      const payload = JSON.stringify(
        {
          version: 1,
          updatedAt: Date.now(),
          entries: [...this.entries.values()],
        },
        null,
        2,
      );

      const fd = fs.openSync(tmpPath, 'w');
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        try {
          fs.fsyncSync(fd);
        } catch {
          // fsync is best-effort (some filesystems do not support it)
        }
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpPath, this.metaPath);
      tmpPath = null;
      this.saveRetryDelayMs = 0;
      if (this.saveRetryTimer) {
        clearTimeout(this.saveRetryTimer);
        this.saveRetryTimer = null;
      }
      return true;
    } catch (err) {
      console.warn('[cache] failed to persist metadata index:', err?.message || err);
      if (tmpPath) {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // ignore cleanup failure
        }
      }
      this._scheduleSaveRetry();
      return false;
    }
  }
}

export default DiskCacheManager;
