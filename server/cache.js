import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { detectDiskStats, computeCacheCap, measureAllocatedDirBytes } from './config.js';
import { isValidJobId } from './torrent-parser.js';

const META_FILENAME = 'cache-meta.json';
const MAINTENANCE_INTERVAL_MS = 30_000;

/**
 * Check that `candidatePath` resides strictly inside `rootDir`.
 */
export function isPathInside(rootDir, candidatePath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Recursively calculate actual file bytes inside `dirPath`.
 * Ignores symlinks, cache-meta.json, and *.tmp metadata temp files.
 */
function calculateDirBytes(dirPath, { ignoreMeta = false } = {}) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const dirent of entries) {
    if (dirent.isSymbolicLink()) continue;
    const name = dirent.name;
    if (ignoreMeta && (name === META_FILENAME || name.endsWith('.tmp'))) {
      continue;
    }
    const fullPath = path.join(dirPath, name);
    if (dirent.isDirectory()) {
      total += calculateDirBytes(fullPath, { ignoreMeta: false });
    } else if (dirent.isFile()) {
      try {
        total += fs.statSync(fullPath).size;
      } catch {
        // file may have been removed concurrently
      }
    }
  }
  return total;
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
    this.onEvict = onEvict;
    this.getProtectedIds = getProtectedIds;
    this.maintenanceIntervalMs = maintenanceIntervalMs;

    this.entries = new Map();
    this.saveTimer = null;
    this.maintenanceTimer = null;
    this.initialized = false;
  }

  init() {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this._loadMeta();
    this._cleanupOrphans();
    this._reconcileDiskSizes();
    this.saveSync();

    if (this.maintenanceIntervalMs > 0 && !this.maintenanceTimer) {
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
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saveSync();
    }
  }

  _loadMeta() {
    this.entries.clear();
    if (!fs.existsSync(this.metaPath)) return;

    try {
      const raw = fs.readFileSync(this.metaPath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed?.entries) ? parsed.entries : [];
      for (const item of list) {
        if (!item || !isValidJobId(item.id)) continue;
        const dirName = item.dirName && item.dirName === item.id ? item.dirName : item.id;
        this.entries.set(item.id, {
          id: item.id,
          infoHash: item.infoHash,
          fileIdx: item.fileIdx ?? null,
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
          createdAt: item.createdAt || Date.now(),
          lastAccessedAt: item.lastAccessedAt || item.createdAt || Date.now(),
        });
      }
    } catch (err) {
      console.warn('[cache] failed to load metadata index, starting fresh:', err.message);
      this.entries.clear();
    }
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
      const entryDir = this.resolveEntryDir(entry.id);
      if (!entryDir) continue;
      if (entry.status === 'ready') {
        const filePath = this.resolveEntryFile(entry);
        if (filePath && fs.existsSync(filePath)) {
          try {
            entry.sizeBytes = fs.statSync(filePath).size;
            continue;
          } catch {
            // fall back to dir size
          }
        }
      }
      entry.sizeBytes = calculateDirBytes(entryDir, { ignoreMeta: false });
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
    const entry = {
      id: data.id,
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
      sizeBytes: data.sizeBytes !== undefined
        ? Math.max(0, Math.floor(Number(data.sizeBytes) || 0))
        : (existing?.sizeBytes ?? 0),
      status: data.status ?? existing?.status ?? 'resolving',
      createdAt: existing?.createdAt ?? data.createdAt ?? now,
      lastAccessedAt: data.lastAccessedAt ?? existing?.lastAccessedAt ?? now,
    };

    this.entries.set(entry.id, entry);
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
    return measureAllocatedDirBytes(this.cacheDir, { ignoreMeta: true });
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
    const disk = detectDiskStats(this.cacheDir);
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
    };
    if (includeEntries) {
      const entries = this.listEntries();
      stats.entries = entries;
      stats.items = entries;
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
      usedBytes + neededIncoming > this.capBytes || freeDiskBytes < this.minFreeDiskBytes;

    if (!needsEviction()) {
      return { evicted: [], usedBytes, freeDiskBytes };
    }

    const candidates = [...this.entries.values()]
      .filter((entry) => !protectedSet.has(entry.id))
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
      usedBytes = Math.max(0, usedBytes - freedBytes);
      freeDiskBytes += freedBytes;
      evicted.push({ id: candidate.id, freedBytes, status: candidate.status });
    }

    if (evicted.length > 0) {
      this.saveSync();
    }

    return {
      evicted,
      usedBytes: this.getUsedBytes(),
      freeDiskBytes: detectDiskStats(this.cacheDir).freeDiskBytes,
    };
  }

  removeEntry(id, { notify = false } = {}) {
    if (!isValidJobId(id)) return 0;
    const entryDir = this.resolveEntryDir(id);
    let freedBytes = 0;

    if (entryDir && fs.existsSync(entryDir)) {
      freedBytes = calculateDirBytes(entryDir, { ignoreMeta: false });
      try {
        fs.rmSync(entryDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[cache] failed removing ${entryDir}:`, err.message);
      }
    }

    const existed = this.entries.delete(id);
    if (existed) {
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
      freedBytes += this.removeEntry(id, { notify: true });
      removed.push(id);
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

  saveSync() {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    const tmpName = `${META_FILENAME}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const tmpPath = path.join(this.cacheDir, tmpName);
    const payload = JSON.stringify(
      {
        version: 1,
        updatedAt: Date.now(),
        entries: [...this.entries.values()],
      },
      null,
      2,
    );

    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.renameSync(tmpPath, this.metaPath);
  }
}

export default DiskCacheManager;
