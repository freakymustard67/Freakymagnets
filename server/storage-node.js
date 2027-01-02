// Freakymagnets — Standalone zero-dependency storage node daemon.
// Runs on peer boxes to contribute disk space to the unified Freakymagnets pool.
// Authenticated via Bearer POOL_SECRET. Never logs secrets.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const GiB = 1024 ** 3;
const DEFAULT_RESERVE_BYTES = 5 * GiB;
const JOB_ID_RE = /^(?:[a-f0-9]{40}-(?:auto|\d+)|[dh]-[a-f0-9]{40})$/;

function loadDotEnvIfPresent() {
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    if (typeof process.loadEnvFile === 'function' && fs.existsSync(envPath)) {
      process.loadEnvFile(envPath);
    }
  } catch {
    // ignore missing or unreadable .env
  }
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export const DEFAULT_SIGNED_TTL_SECONDS = 365 * 24 * 3600; // 365 days max TTL

export function signPoolDownload(secret, { id, filename, exp }) {
  return crypto
    .createHmac('sha256', String(secret || ''))
    .update(`${id}|${filename}|${exp}`)
    .digest('base64url');
}

export function verifyPoolDownload(secret, { id, filename, exp, sig }) {
  if (!secret || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= Math.floor(Date.now() / 1000)) return false;
  const expected = signPoolDownload(secret, { id, filename, exp: Math.floor(expNum) });
  return timingSafeEqualStr(String(sig), expected);
}

function buildContentDisposition(filename, download = false) {
  const safe = safeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe);
  const type = download ? 'attachment' : 'inline';
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function isValidJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id);
}

function safeFilename(raw, fallback = 'video.mkv') {
  const base = path.basename(String(raw || '').replace(/\\/g, '/'));
  const cleaned = [...base]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f && !'"<>|:*?'.includes(ch);
    })
    .join('')
    .trim()
    .replace(/^\.+/, '');
  return cleaned ? cleaned.slice(0, 200) : fallback;
}

function isPathInside(rootDir, candidatePath) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function mimeTypeForFilename(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  switch (ext) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.mkv':
      return 'video/x-matroska';
    case '.webm':
      return 'video/webm';
    case '.avi':
      return 'video/x-msvideo';
    case '.mov':
      return 'video/quicktime';
    case '.ts':
    case '.m2ts':
      return 'video/mp2t';
    default:
      return 'application/octet-stream';
  }
}

function detectDiskStats(dirPath) {
  const target = fs.existsSync(dirPath) ? dirPath : path.dirname(path.resolve(dirPath));
  if (typeof fs.statfsSync === 'function') {
    try {
      const stats = fs.statfsSync(target);
      const blockSize = Number(stats.bsize) || Number(stats.frsize) || 4096;
      const totalDiskBytes = Math.max(0, Math.floor(Number(stats.blocks) * blockSize));
      const freeDiskBytes = Math.max(0, Math.floor(Number(stats.bavail ?? stats.bfree) * blockSize));
      if (totalDiskBytes > 0) return { freeDiskBytes, totalDiskBytes };
    } catch {
      // fall through
    }
  }
  try {
    const out = execFileSync('df', ['-Pk', target], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
    const lines = out.trim().split('\n');
    if (lines.length >= 2) {
      const parts = lines[lines.length - 1].trim().split(/\s+/);
      const totalKb = Number(parts[1]);
      const availKb = Number(parts[3]);
      if (Number.isFinite(totalKb) && Number.isFinite(availKb) && totalKb > 0) {
        return {
          totalDiskBytes: Math.floor(totalKb * 1024),
          freeDiskBytes: Math.max(0, Math.floor(availKb * 1024)),
        };
      }
    }
  } catch {
    // ignore
  }
  return { freeDiskBytes: 0, totalDiskBytes: 0 };
}

function measureDirBytes(dirPath) {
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
    if (name === 'node-config.json' || name.endsWith('.tmp')) continue;
    const full = path.join(dirPath, name);
    if (dirent.isDirectory()) {
      total += measureDirBytes(full);
    } else if (dirent.isFile()) {
      try {
        const st = fs.statSync(full);
        total += st.blocks > 0 ? Math.min(st.size, st.blocks * 512) : st.size;
      } catch {
        // ignore concurrent removal
      }
    }
  }
  return total;
}

function listStoredFiles(dataDir) {
  const files = [];
  let dirs;
  try {
    dirs = fs.readdirSync(dataDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const dirent of dirs) {
    if (!dirent.isDirectory() || !isValidJobId(dirent.name)) continue;
    const entryDir = path.join(dataDir, dirent.name);
    let children;
    try {
      children = fs.readdirSync(entryDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      if (!child.isFile() || child.name.endsWith('.tmp')) continue;
      const full = path.join(entryDir, child.name);
      try {
        const st = fs.statSync(full);
        files.push({
          id: dirent.name,
          filename: child.name,
          sizeBytes: st.size,
          updatedAt: Math.floor(st.mtimeMs),
        });
      } catch {
        // ignore
      }
    }
  }
  return files;
}

function parseByteRange(header, totalSize) {
  if (!header) return { ok: true, range: null };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!match) return { ok: false, range: null };
  const [, startStr, endStr] = match;
  if (totalSize === 0) return { ok: false, range: null };

  let start;
  let end;
  if (startStr === '' && endStr === '') return { ok: false, range: null };
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isFinite(suffix) || suffix <= 0) return { ok: false, range: null };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr === '' ? totalSize - 1 : Number(endStr);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return { ok: false, range: null };
  }
  return { ok: true, range: { start, end: Math.min(end, totalSize - 1) } };
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('Invalid JSON');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export function createStorageNodeServer({
  dataDir,
  secret,
  nodeId = 'node',
  label = 'Storage Node',
  quotaBytes = 25 * GiB,
  reserveBytes = DEFAULT_RESERVE_BYTES,
} = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  if (!secret || String(secret).trim().length < 8) {
    throw new Error('POOL_SECRET (at least 8 characters) is required');
  }
  const resolvedDir = path.resolve(dataDir);
  const configPath = path.join(resolvedDir, 'node-config.json');
  fs.mkdirSync(resolvedDir, { recursive: true });

  let currentQuotaBytes = Math.max(0, Math.floor(Number(quotaBytes) || 0));
  try {
    if (fs.existsSync(configPath)) {
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (Number.isFinite(saved?.quotaBytes) && saved.quotaBytes >= 0) {
        currentQuotaBytes = Math.floor(saved.quotaBytes);
      }
    }
  } catch {
    // ignore corrupt config
  }

  const persistQuota = (nextQuota) => {
    currentQuotaBytes = Math.max(0, Math.floor(Number(nextQuota) || 0));
    const tmp = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ quotaBytes: currentQuotaBytes, updatedAt: Date.now() }, null, 2));
    fs.renameSync(tmp, configPath);
  };

  const authOk = (req) => {
    const header = String(req.headers.authorization || '');
    if (!/^Bearer\s+/i.test(header)) return false;
    const provided = header.replace(/^Bearer\s+/i, '').trim();
    return Boolean(provided) && timingSafeEqualStr(provided, secret);
  };

  const getHealth = () => {
    const disk = detectDiskStats(resolvedDir);
    const usedBytes = measureDirBytes(resolvedDir);
    const files = listStoredFiles(resolvedDir);
    return {
      ok: true,
      nodeId,
      label,
      usedBytes,
      quotaBytes: currentQuotaBytes,
      freeDiskBytes: disk.freeDiskBytes,
      totalDiskBytes: disk.totalDiskBytes,
      reserveBytes,
      fileCount: files.length,
      uptimeSeconds: Math.floor(process.uptime()),
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = reqUrl.pathname;
      const method = String(req.method || 'GET').toUpperCase();

      // Public HMAC-signed 1-hop direct download & Range streaming route
      // (used by 302 redirects from coordinator — zero coordinator bandwidth/hop!)
      const dlMatch = /^\/dl\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (dlMatch && (method === 'GET' || method === 'HEAD')) {
        let id;
        let filename;
        try {
          id = decodeURIComponent(dlMatch[1]);
          filename = safeFilename(decodeURIComponent(dlMatch[2]));
        } catch {
          sendJson(res, 400, { error: 'Invalid path encoding' });
          return;
        }
        const exp = reqUrl.searchParams.get('exp');
        const sig = reqUrl.searchParams.get('sig');
        if (!isValidJobId(id) || !verifyPoolDownload(secret, { id, filename, exp, sig })) {
          sendJson(res, 403, { error: 'Invalid or expired signed link' });
          return;
        }
        const entryDir = path.resolve(resolvedDir, id);
        const targetPath = path.resolve(entryDir, filename);
        if (!isPathInside(resolvedDir, entryDir) || !isPathInside(entryDir, targetPath) || !fs.existsSync(targetPath)) {
          sendJson(res, 404, { error: 'File not found' });
          return;
        }
        const st = fs.statSync(targetPath);
        const totalSize = st.size;
        const parsed = parseByteRange(req.headers.range, totalSize);
        if (!parsed.ok) {
          res.writeHead(416, {
            'Content-Range': `bytes */${totalSize}`,
            'Access-Control-Allow-Origin': '*',
          });
          res.end();
          return;
        }
        const download = reqUrl.searchParams.get('download') === '1' || reqUrl.searchParams.get('download') === 'true';
        const headers = {
          'Accept-Ranges': 'bytes',
          'Content-Type': mimeTypeForFilename(filename),
          'Content-Disposition': buildContentDisposition(filename, download),
          'Cache-Control': 'private, max-age=3600',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
        };
        if (parsed.range) {
          res.writeHead(206, {
            ...headers,
            'Content-Range': `bytes ${parsed.range.start}-${parsed.range.end}/${totalSize}`,
            'Content-Length': String(parsed.range.end - parsed.range.start + 1),
          });
        } else {
          res.writeHead(200, {
            ...headers,
            'Content-Length': String(totalSize),
          });
        }
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const rs = parsed.range
          ? fs.createReadStream(targetPath, { start: parsed.range.start, end: parsed.range.end })
          : fs.createReadStream(targetPath);
        req.on('close', () => {
          if (!rs.destroyed) rs.destroy();
        });
        rs.on('error', () => {
          if (!res.headersSent) sendJson(res, 500, { error: 'Read error' });
          else res.destroy();
        });
        rs.pipe(res);
        return;
      }

      if (!authOk(req)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (pathname === '/node/health' && (method === 'GET' || method === 'HEAD')) {
        sendJson(res, 200, getHealth());
        return;
      }

      if (pathname === '/node/files' && method === 'GET') {
        sendJson(res, 200, {
          ...getHealth(),
          files: listStoredFiles(resolvedDir),
        });
        return;
      }

      if (pathname === '/node/quota' && method === 'POST') {
        const body = await readJsonBody(req);
        const nextQuota = Number(body?.quotaBytes);
        if (!Number.isFinite(nextQuota) || nextQuota < 0) {
          sendJson(res, 400, { error: 'quotaBytes must be a non-negative number' });
          return;
        }
        persistQuota(nextQuota);
        sendJson(res, 200, getHealth());
        return;
      }

      const chunkMatch = /^\/node\/files\/([^/]+)\/([^/]+)\/chunks\/(\d+)$/.exec(pathname);
      if (chunkMatch && method === 'PUT') {
        let id;
        let filename;
        try {
          id = decodeURIComponent(chunkMatch[1]);
          filename = safeFilename(decodeURIComponent(chunkMatch[2]));
        } catch {
          sendJson(res, 400, { error: 'Invalid path encoding' });
          return;
        }
        const offset = Number(chunkMatch[3]);
        if (!isValidJobId(id) || !Number.isSafeInteger(offset) || offset < 0) {
          sendJson(res, 400, { error: 'Invalid job ID or chunk offset' });
          return;
        }
        const entryDir = path.resolve(resolvedDir, id);
        if (!isPathInside(resolvedDir, entryDir)) {
          sendJson(res, 400, { error: 'Invalid path' });
          return;
        }
        const partPath = path.resolve(entryDir, `.${filename}.part`);
        if (!isPathInside(entryDir, partPath)) {
          sendJson(res, 400, { error: 'Invalid filename' });
          return;
        }
        const contentLength = req.headers['content-length'] !== undefined
          ? Number(req.headers['content-length'])
          : NaN;
        const expectedBytes = Number.isFinite(contentLength) && contentLength >= 0
          ? Math.floor(contentLength)
          : 0;
        const disk = detectDiskStats(resolvedDir);
        const usedBytes = measureDirBytes(resolvedDir);
        let existingPartSize = 0;
        try {
          if (fs.existsSync(partPath)) existingPartSize = fs.statSync(partPath).size;
        } catch {
          // ignore
        }
        const projectedPartSize = Math.max(existingPartSize, offset + expectedBytes);
        const projectedUsed = (usedBytes - existingPartSize) + projectedPartSize;
        if (currentQuotaBytes > 0 && expectedBytes > 0 && projectedUsed > currentQuotaBytes) {
          sendJson(res, 507, {
            error: 'Storage node quota exceeded',
            code: 'NODE_QUOTA_EXCEEDED',
            usedBytes,
            quotaBytes: currentQuotaBytes,
          });
          req.resume();
          return;
        }
        if (expectedBytes > 0 && disk.freeDiskBytes < expectedBytes + reserveBytes) {
          sendJson(res, 507, {
            error: 'Storage node disk free space below reserve',
            code: 'NODE_DISK_FULL',
            freeDiskBytes: disk.freeDiskBytes,
            reserveBytes,
          });
          req.resume();
          return;
        }
        fs.mkdirSync(entryDir, { recursive: true });
        if (offset === 0 && !fs.existsSync(partPath)) {
          fs.closeSync(fs.openSync(partPath, 'w'));
        }
        const flags = fs.existsSync(partPath) ? 'r+' : 'w';
        const fd = fs.openSync(partPath, flags);
        let pos = offset;
        let written = 0;
        try {
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let bufOff = 0;
            while (bufOff < buf.length) {
              const n = fs.writeSync(fd, buf, bufOff, buf.length - bufOff, pos);
              pos += n;
              bufOff += n;
              written += n;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
        if (Number.isFinite(contentLength) && contentLength >= 0 && written !== Math.floor(contentLength)) {
          sendJson(res, 400, { error: `Incomplete chunk: got ${written} of ${contentLength} bytes` });
          return;
        }
        const partSize = fs.statSync(partPath).size;
        sendJson(res, 200, { ok: true, id, filename, offset, written, partSize });
        return;
      }

      const commitMatch = /^\/node\/files\/([^/]+)\/([^/]+)\/commit$/.exec(pathname);
      if (commitMatch && method === 'POST') {
        let id;
        let filename;
        try {
          id = decodeURIComponent(commitMatch[1]);
          filename = safeFilename(decodeURIComponent(commitMatch[2]));
        } catch {
          sendJson(res, 400, { error: 'Invalid path encoding' });
          return;
        }
        if (!isValidJobId(id)) {
          sendJson(res, 400, { error: 'Invalid job ID' });
          return;
        }
        const body = await readJsonBody(req);
        const expectedSize = Number(body?.sizeBytes);
        const entryDir = path.resolve(resolvedDir, id);
        const partPath = path.resolve(entryDir, `.${filename}.part`);
        const targetPath = path.resolve(entryDir, filename);
        if (!isPathInside(resolvedDir, entryDir) || !isPathInside(entryDir, partPath) || !isPathInside(entryDir, targetPath)) {
          sendJson(res, 400, { error: 'Invalid path' });
          return;
        }
        if (!fs.existsSync(partPath)) {
          sendJson(res, 404, { error: 'No staged upload found to commit' });
          return;
        }
        const st = fs.statSync(partPath);
        if (Number.isFinite(expectedSize) && expectedSize >= 0 && st.size !== Math.floor(expectedSize)) {
          sendJson(res, 400, { error: `Size mismatch on commit: got ${st.size}, expected ${expectedSize}` });
          return;
        }
        fs.renameSync(partPath, targetPath);
        try {
          for (const other of fs.readdirSync(entryDir)) {
            if (other !== filename && !other.endsWith('.tmp')) {
              fs.rmSync(path.join(entryDir, other), { force: true });
            }
          }
        } catch {
          // ignore
        }
        sendJson(res, 201, { ok: true, id, filename, sizeBytes: st.size });
        return;
      }

      const fileMatch = /^\/node\/files\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (fileMatch) {
        let id;
        let filename;
        try {
          id = decodeURIComponent(fileMatch[1]);
          filename = safeFilename(decodeURIComponent(fileMatch[2]));
        } catch {
          sendJson(res, 400, { error: 'Invalid path encoding' });
          return;
        }
        if (!isValidJobId(id)) {
          sendJson(res, 400, { error: 'Invalid job ID' });
          return;
        }

        const entryDir = path.resolve(resolvedDir, id);
        if (!isPathInside(resolvedDir, entryDir)) {
          sendJson(res, 400, { error: 'Invalid path' });
          return;
        }
        const targetPath = path.resolve(entryDir, filename);
        if (!isPathInside(entryDir, targetPath)) {
          sendJson(res, 400, { error: 'Invalid filename' });
          return;
        }

        if (method === 'PUT') {
          const contentLength = req.headers['content-length'] !== undefined
            ? Number(req.headers['content-length'])
            : NaN;
          const expectedBytes = Number.isFinite(contentLength) && contentLength >= 0
            ? Math.floor(contentLength)
            : 0;
          const disk = detectDiskStats(resolvedDir);
          const usedBytes = measureDirBytes(resolvedDir);

          // If overwriting same file, credit its existing size back.
          let existingSize = 0;
          try {
            if (fs.existsSync(targetPath)) existingSize = fs.statSync(targetPath).size;
          } catch {
            // ignore
          }

          if (currentQuotaBytes > 0 && expectedBytes > 0) {
            if ((usedBytes - existingSize) + expectedBytes > currentQuotaBytes) {
              sendJson(res, 507, {
                error: 'Storage node quota exceeded',
                code: 'NODE_QUOTA_EXCEEDED',
                usedBytes,
                quotaBytes: currentQuotaBytes,
              });
              req.resume();
              return;
            }
          }
          if (expectedBytes > 0 && disk.freeDiskBytes + existingSize < expectedBytes + reserveBytes) {
            sendJson(res, 507, {
              error: 'Storage node disk free space below reserve',
              code: 'NODE_DISK_FULL',
              freeDiskBytes: disk.freeDiskBytes,
              reserveBytes,
            });
            req.resume();
            return;
          }

          fs.mkdirSync(entryDir, { recursive: true });
          const tmpPath = path.join(entryDir, `.${filename}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
          let written = 0;
          let aborted = false;
          const ws = fs.createWriteStream(tmpPath);

          const cleanupTmp = () => {
            try {
              if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
            } catch {
              // ignore
            }
          };

          req.on('aborted', () => {
            aborted = true;
            ws.destroy();
            cleanupTmp();
          });

          await new Promise((resolve, reject) => {
            req.on('data', (chunk) => {
              written += chunk.length;
              if (currentQuotaBytes > 0 && (usedBytes - existingSize) + written > currentQuotaBytes) {
                aborted = true;
                ws.destroy();
                cleanupTmp();
                const err = new Error('Storage node quota exceeded during upload');
                err.statusCode = 507;
                reject(err);
              }
            });
            ws.on('error', (err) => {
              cleanupTmp();
              reject(err);
            });
            req.on('error', (err) => {
              ws.destroy();
              cleanupTmp();
              reject(err);
            });
            ws.on('finish', resolve);
            req.pipe(ws);
          });

          if (aborted) {
            cleanupTmp();
            if (!res.headersSent) sendJson(res, 499, { error: 'Upload aborted' });
            return;
          }
          if (Number.isFinite(contentLength) && contentLength >= 0 && written !== Math.floor(contentLength)) {
            cleanupTmp();
            sendJson(res, 400, { error: `Incomplete upload: got ${written} of ${contentLength} bytes` });
            return;
          }

          // Replace any older file in this id dir after atomic rename.
          fs.renameSync(tmpPath, targetPath);
          try {
            for (const other of fs.readdirSync(entryDir)) {
              if (other !== filename && !other.endsWith('.tmp')) {
                fs.rmSync(path.join(entryDir, other), { force: true });
              }
            }
          } catch {
            // ignore
          }

          sendJson(res, 201, {
            ok: true,
            id,
            filename,
            sizeBytes: written,
          });
          return;
        }

        if (method === 'GET' || method === 'HEAD') {
          if (!fs.existsSync(targetPath)) {
            sendJson(res, 404, { error: 'File not found' });
            return;
          }
          const st = fs.statSync(targetPath);
          const totalSize = st.size;
          const parsed = parseByteRange(req.headers.range, totalSize);
          if (!parsed.ok) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }

          const headers = {
            'Accept-Ranges': 'bytes',
            'Content-Type': mimeTypeForFilename(filename),
            'Cache-Control': 'private, max-age=300',
          };
          if (parsed.range) {
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${parsed.range.start}-${parsed.range.end}/${totalSize}`,
              'Content-Length': String(parsed.range.end - parsed.range.start + 1),
            });
          } else {
            res.writeHead(200, {
              ...headers,
              'Content-Length': String(totalSize),
            });
          }
          if (method === 'HEAD') {
            res.end();
            return;
          }
          const rs = parsed.range
            ? fs.createReadStream(targetPath, { start: parsed.range.start, end: parsed.range.end })
            : fs.createReadStream(targetPath);
          req.on('close', () => {
            if (!rs.destroyed) rs.destroy();
          });
          rs.on('error', () => {
            if (!res.headersSent) sendJson(res, 500, { error: 'Read error' });
            else res.destroy();
          });
          rs.pipe(res);
          return;
        }
      }

      const delMatch = /^\/node\/files\/([^/]+)$/.exec(pathname);
      if (delMatch && method === 'DELETE') {
        let id;
        try {
          id = decodeURIComponent(delMatch[1]);
        } catch {
          sendJson(res, 400, { error: 'Invalid job ID' });
          return;
        }
        if (!isValidJobId(id)) {
          sendJson(res, 400, { error: 'Invalid job ID' });
          return;
        }
        const entryDir = path.resolve(resolvedDir, id);
        if (!isPathInside(resolvedDir, entryDir)) {
          sendJson(res, 400, { error: 'Invalid path' });
          return;
        }
        const existed = fs.existsSync(entryDir);
        if (existed) {
          fs.rmSync(entryDir, { recursive: true, force: true });
        }
        sendJson(res, 200, { ok: true, id, deleted: existed });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, code, { error: code >= 500 ? 'Internal server error' : (err?.message || 'Request failed') });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Allow long multi-GB uploads/streams between boxes.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return { server, dataDir: resolvedDir, getHealth };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(__filename);
}

if (isMainModule()) {
  loadDotEnvIfPresent();
  const host = (process.env.POOL_HOST || '127.0.0.1').trim();
  const port = Number.parseInt(process.env.POOL_PORT || '8089', 10) || 8089;
  const dataDir = path.resolve(process.cwd(), process.env.POOL_DATA_DIR || './data/pool');
  const secret = String(process.env.POOL_SECRET || '').trim();
  const nodeId = String(process.env.POOL_NODE_ID || 'node').trim();
  const label = String(process.env.POOL_NODE_LABEL || nodeId).trim();
  const quotaGb = Number(process.env.POOL_QUOTA_GB);
  const quotaBytes = Number.isFinite(quotaGb) && quotaGb >= 0 ? Math.floor(quotaGb * GiB) : 25 * GiB;
  const reserveGb = Number(process.env.POOL_RESERVE_GB);
  const reserveBytes = Number.isFinite(reserveGb) && reserveGb >= 0
    ? Math.floor(reserveGb * GiB)
    : DEFAULT_RESERVE_BYTES;

  const { server } = createStorageNodeServer({
    dataDir,
    secret,
    nodeId,
    label,
    quotaBytes,
    reserveBytes,
  });

  server.listen(port, host, () => {
    console.log(
      `[pool-node] ${label} (${nodeId}) listening on http://${host}:${port} ` +
      `(data: ${dataDir}, quota: ${(quotaBytes / GiB).toFixed(1)} GiB)`,
    );
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
