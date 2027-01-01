import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';

export const DEFAULT_TRACKERS = Object.freeze([
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'http://tracker.opentrackr.org:1337/announce',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.fastcast.nz',
]);

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const HEX_HASH_RE = /^[a-fA-F0-9]{40}$/;
const BASE32_HASH_RE = /^[A-Za-z2-7]{32}$/;
const JOB_ID_RE = /^(?:[a-f0-9]{40}-(?:auto|\d+)|[dh]-[a-f0-9]{40})$/;

const MIME_MAP = Object.freeze({
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt; charset=utf-8',
});

export const VIDEO_EXTENSIONS = new Set(['.mkv', '.mp4', '.m4v', '.webm', '.avi', '.mov', '.ts']);

export const MAX_TRACKERS = 20;

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip) {
  let addr = String(ip || '').toLowerCase().split('%')[0];
  if (!addr) return true;
  if (addr === '::1' || addr === '::') return true;
  if (addr.startsWith('::ffff:')) {
    const rest = addr.slice('::ffff:'.length);
    if (net.isIP(rest) === 4) return isPrivateIpv4(rest);
    const hextets = rest.split(':');
    if (hextets.length === 2) {
      const hi = Number.parseInt(hextets[0], 16);
      const lo = Number.parseInt(hextets[1], 16);
      if (Number.isInteger(hi) && Number.isInteger(lo)) {
        const ipv4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
        return isPrivateIpv4(ipv4);
      }
    }
  }
  if (/^f[cd]/.test(addr)) return true;
  if (/^fe[89ab]/.test(addr)) return true;
  if (addr.startsWith('ff')) return true;
  return false;
}

/**
 * True when a tracker hostname points at loopback, private, link-local,
 * unique-local, multicast, unspecified, or local-only names.
 */
export function isPrivateTrackerHost(hostname) {
  let host = String(hostname || '').toLowerCase().trim();
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    return true;
  }
  const ipType = net.isIP(host);
  if (ipType === 4) return isPrivateIpv4(host);
  if (ipType === 6) return isPrivateIpv6(host);
  return false;
}

/**
 * Validate a tracker URL against scheme, host safety, and an optional allowlist.
 * When `allowlist` is non-empty only entries matching its URLs/hosts are allowed.
 */
export function isAllowedTrackerUrl(raw, { allowlist = [] } = {}) {
  const candidate = String(raw || '').trim();
  if (!candidate || !/^(udp|http|https|wss|ws):\/\//i.test(candidate)) return false;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return false;
  }
  if (!parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  if (isPrivateTrackerHost(parsed.hostname)) return false;

  if (Array.isArray(allowlist) && allowlist.length > 0) {
    const allowed = allowlist.some((entry) => {
      const item = String(entry || '').trim();
      if (!item) return false;
      if (item.includes('://')) {
        try {
          const allowedUrl = new URL(item);
          return allowedUrl.protocol === parsed.protocol && allowedUrl.host.toLowerCase() === parsed.host.toLowerCase();
        } catch {
          return false;
        }
      }
      const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return item.toLowerCase() === bareHost;
    });
    if (!allowed) return false;
  }
  return true;
}

/**
 * Convert a 32-char RFC 4648 base32 string into a 40-char lowercase hex string.
 */
export function base32ToHex(input) {
  const clean = String(input || '').trim().toUpperCase().replace(/=+$/, '');
  if (!BASE32_HASH_RE.test(clean)) {
    throw new Error('Invalid base32 infoHash');
  }

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (let i = 0; i < clean.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) throw new Error('Invalid base32 character in infoHash');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  if (bytes.length !== 20) {
    throw new Error('Decoded base32 infoHash must be 20 bytes');
  }

  return Buffer.from(bytes).toString('hex');
}

/**
 * Normalize and validate an infoHash (40-char hex or 32-char base32).
 * Returns lowercase 40-char hex string or throws.
 */
export function normalizeInfoHash(input) {
  const raw = String(input || '').trim();
  if (HEX_HASH_RE.test(raw)) {
    return raw.toLowerCase();
  }
  if (BASE32_HASH_RE.test(raw)) {
    return base32ToHex(raw);
  }
  throw new Error('Invalid infoHash: expected 40-char hex or 32-char base32');
}

export function isValidInfoHash(input) {
  try {
    normalizeInfoHash(input);
    return true;
  } catch {
    return false;
  }
}

export const MAX_FILE_IDX = 1_000_000;

/**
 * Strictly validate a user-supplied fileIdx.
 * Accepts omitted values (null), safe non-negative integers, or decimal-digit strings.
 * Throws on booleans, floats, negatives, hex/exponent strings, or out-of-range values.
 */
export function parseFileIdx(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let value;
  if (typeof raw === 'number') {
    value = raw;
  } else if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    value = Number(raw);
  } else {
    throw new Error('Invalid fileIdx: expected a non-negative integer');
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_FILE_IDX) {
    throw new Error('Invalid fileIdx: expected a non-negative integer');
  }
  return value;
}

/**
 * Build a deterministic, path-safe job ID for an infoHash + optional fileIdx.
 */
export function jobIdFor(infoHash, fileIdx = null) {
  const hash = normalizeInfoHash(infoHash);
  if (fileIdx === null || fileIdx === undefined || fileIdx === '' || fileIdx === 'auto') {
    return `${hash}-auto`;
  }
  const idx = Number(fileIdx);
  if (!Number.isSafeInteger(idx) || idx < 0 || idx > MAX_FILE_IDX) {
    return `${hash}-auto`;
  }
  const id = `${hash}-${idx}`;
  if (!isValidJobId(id)) {
    throw new Error('Failed to generate a valid job ID');
  }
  return id;
}

export function isValidJobId(id) {
  return typeof id === 'string' && JOB_ID_RE.test(id);
}

/**
 * Deterministic job ID for a direct HTTP(S) file URL.
 */
export function directJobIdFor(url) {
  const digest = crypto.createHash('sha256').update(String(url || '')).digest('hex').slice(0, 40);
  return `d-${digest}`;
}

export function isDirectJobId(id) {
  return typeof id === 'string' && id.startsWith('d-') && isValidJobId(id);
}

/**
 * Deterministic job ID for an HLS stream URL.
 */
export function hlsJobIdFor(url) {
  const digest = crypto.createHash('sha1').update(`hls:${String(url || '')}`).digest('hex');
  return `h-${digest}`;
}

export function isHlsJobId(id) {
  return typeof id === 'string' && id.startsWith('h-') && isValidJobId(id);
}

/**
 * Validate a direct download URL: public http(s) only (no credentials, no
 * loopback/private/link-local/metadata hosts).
 */
export function isSafeHttpUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (!parsed.hostname) return false;
  return !isPrivateTrackerHost(parsed.hostname);
}

function toWellFormedString(value) {
  const text = String(value ?? '');
  if (typeof text.toWellFormed === 'function') {
    return text.toWellFormed();
  }
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/**
 * encodeURIComponent that never throws on lone surrogates.
 */
export function safeEncodeURIComponent(value) {
  const wellFormed = toWellFormedString(value);
  try {
    return encodeURIComponent(wellFormed);
  } catch {
    return encodeURIComponent(wellFormed.replace(/[\uD800-\uDFFF]/g, '_'));
  }
}

/**
 * Strip path separators, traversal sequences, and control chars from a filename.
 * Truncation is code-point safe so surrogate pairs are never split.
 */
export function safeFilename(name, fallback = 'video.mkv') {
  const raw = toWellFormedString(name || '');
  // Remove path components first using both POSIX and Windows separators
  const base = raw.split(/[\\/]/).pop() || '';
  // Remove ASCII control characters, reserved filename chars, and quotes
  let cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip leading dots/spaces to avoid hidden files or ".."
  cleaned = cleaned.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  cleaned = toWellFormedString(cleaned);

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return toWellFormedString(fallback || 'video.mkv');
  }

  if (cleaned.length > 180) {
    const ext = path.extname(cleaned);
    const safeExt = ext.length <= 12 ? ext : '';
    const stemSource = safeExt ? cleaned.slice(0, cleaned.length - safeExt.length) : cleaned;
    const maxStemLength = Math.max(1, 180 - safeExt.length);
    const stemChars = [];
    let stemLength = 0;
    for (const ch of stemSource) {
      if (stemLength + ch.length > maxStemLength) break;
      stemChars.push(ch);
      stemLength += ch.length;
    }
    const stem = stemChars.join('').replace(/[.\s]+$/, '');
    return `${stem || 'file'}${safeExt}`;
  }

  return cleaned;
}

export function mimeTypeForFilename(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

export function isVideoFilename(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return VIDEO_EXTENSIONS.has(ext);
}

/**
 * Build a magnet URI with validated infoHash, optional display name, and deduplicated trackers.
 */
export function buildMagnet({ infoHash, name = '', trackers = [], allowlist = [] } = {}) {
  const hash = normalizeInfoHash(infoHash);
  const parts = [`xt=urn:btih:${hash}`];

  const displayName = String(name || '').trim();
  if (displayName) {
    parts.push(`dn=${safeEncodeURIComponent(displayName)}`);
  }

  const seenTrackers = new Set();
  for (const tracker of [...trackers, ...DEFAULT_TRACKERS]) {
    const trimmed = String(tracker || '').trim();
    if (!trimmed || seenTrackers.has(trimmed)) continue;
    if (!isAllowedTrackerUrl(trimmed, { allowlist })) continue;
    seenTrackers.add(trimmed);
    parts.push(`tr=${safeEncodeURIComponent(trimmed)}`);
    if (seenTrackers.size >= MAX_TRACKERS) break;
  }

  return `magnet:?${parts.join('&')}`;
}

/**
 * Safely parse a user-supplied magnet: URI.
 * Extracts normalized lowercase hex infoHash, display name, and validated tracker URLs.
 * Private/loopback/link-local trackers are dropped; a non-empty allowlist restricts
 * which trackers survive.
 */
export function parseMagnet(magnetUri, { allowlist = [] } = {}) {
  const raw = String(magnetUri || '').trim();
  if (!/^magnet:\?/i.test(raw)) {
    throw new Error('Invalid magnet URI: must start with "magnet:?"');
  }

  const query = raw.slice(raw.indexOf('?') + 1);
  const params = new URLSearchParams(query);

  const xtValues = params.getAll('xt');
  let infoHash = null;
  for (const xt of xtValues) {
    const match = /^urn:btih:([a-zA-Z0-9]+)$/i.exec(xt.trim());
    if (match) {
      infoHash = normalizeInfoHash(match[1]);
      break;
    }
  }

  if (!infoHash) {
    throw new Error('Invalid magnet URI: missing or unsupported urn:btih infoHash');
  }

  const dn = params.get('dn') ? String(params.get('dn')).trim() : '';
  const trackers = [];
  const seen = new Set();
  for (const tr of params.getAll('tr')) {
    const cleaned = String(tr || '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    if (!isAllowedTrackerUrl(cleaned, { allowlist })) continue;
    seen.add(cleaned);
    trackers.push(cleaned);
    if (trackers.length >= MAX_TRACKERS) break;
  }

  return {
    infoHash,
    name: dn,
    trackers,
    magnet: buildMagnet({ infoHash, name: dn, trackers, allowlist }),
  };
}

export function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(num) / Math.log(1024)));
  const val = num / (1024 ** exp);
  return `${val >= 10 || exp === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[exp]}`;
}

export function parseSizeToBytes(text) {
  const match = /(\d+(?:[.,]\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB|B)\b/i.exec(String(text || ''));
  if (!match) return { sizeBytes: 0, sizeLabel: '' };
  const amount = Number.parseFloat(match[1].replace(',', '.'));
  if (!Number.isFinite(amount) || amount < 0) return { sizeBytes: 0, sizeLabel: '' };
  const unit = match[2].toUpperCase();
  const multipliers = {
    B: 1,
    KB: 1024,
    KIB: 1024,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
    TB: 1024 ** 4,
    TIB: 1024 ** 4,
  };
  const bytes = Math.round(amount * (multipliers[unit] || 1));
  return { sizeBytes: bytes, sizeLabel: `${match[1].replace(',', '.')} ${unit.replace('IB', 'B')}` };
}

function parseQuality(text) {
  const t = String(text || '');
  if (/\b(2160p|4k|uhd)\b/i.test(t)) return '4K';
  if (/\b1440p\b/i.test(t)) return '1440p';
  if (/\b1080p\b/i.test(t)) return '1080p';
  if (/\b720p\b/i.test(t)) return '720p';
  if (/\b480p\b/i.test(t)) return '480p';
  if (/\b(360p|sd|dvdrip|hdcam|camrip|cam|ts)\b/i.test(t)) return 'SD';
  return 'Unknown';
}

function parseHdr(text) {
  const t = String(text || '');
  const tags = [];
  if (/\b(dv|dovi|dolby[\s._-]*vision)\b/i.test(t)) tags.push('DV');
  if (/\bhdr10\+/i.test(t)) tags.push('HDR10+');
  else if (/\bhdr10\b/i.test(t)) tags.push('HDR10');
  else if (/\bhdr\b/i.test(t)) tags.push('HDR');
  if (/\bhlg\b/i.test(t)) tags.push('HLG');
  return tags.length ? tags.join(' / ') : '';
}

function parseCodec(text) {
  const t = String(text || '');
  if (/\bav1\b/i.test(t)) return 'AV1';
  if (/\b(hevc|h\.?265|x265)\b/i.test(t)) return 'HEVC';
  if (/\b(avc|h\.?264|x264)\b/i.test(t)) return 'H.264';
  if (/\bxvid\b/i.test(t)) return 'XviD';
  if (/\bremux\b/i.test(t)) return 'REMUX';
  return '';
}

/**
 * Classify the release source ("tier") from a filename/title text.
 * CAM/telesync recordings are deliberately detected early: many fake
 * "2160p WEB-DL CAM" releases would otherwise be ranked as proper releases.
 * Returns one of: remux | bluray | cam | web | hdtv | dvdrip | unknown.
 */
export function streamSourceTier(text) {
  const t = String(text || '');
  if (/\bremux\b/i.test(t)) return 'remux';
  if (/\b(blu-?ray|bdrip|brrip|uhd-?bd)\b/i.test(t)) return 'bluray';
  if (/\b(camrip|hdcam|hdts|telesync|telecine|cam|ts)\b/i.test(t)) return 'cam';
  if (/\b(web-?dl|webrip|web)\b/i.test(t)) return 'web';
  if (/\bhdtv\b/i.test(t)) return 'hdtv';
  if (/\b(dvdrip|dvdscr|screener)\b/i.test(t)) return 'dvdrip';
  return 'unknown';
}

function streamText(stream) {
  if (!stream || typeof stream !== 'object') return String(stream || '');
  return [
    stream.filename,
    stream.title,
    stream.name,
    stream.rawTitle,
    stream.rawName,
  ].filter(Boolean).join('\n');
}

/**
 * Broad delivery category of a merged stream, across all providers:
 * 'hls' (signed HLS proxy, instant), 'direct' (direct HTTP file, instant),
 * or 'torrent' (needs leeching). Derived from kind/providerId so objects
 * built by any provider (incl. older payloads) classify consistently.
 */
export function streamCategory(stream) {
  if (!stream || typeof stream !== 'object') return 'torrent';
  const providerId = String(stream.providerId || '').toLowerCase();
  if (stream.kind === 'hls' || stream.isHls || stream.format === 'hls' || providerId === 'hdplay4u') {
    return 'hls';
  }
  if (stream.kind === 'direct') return 'direct';
  return 'torrent';
}

const TIER_SCORE = Object.freeze({
  remux: 120,
  bluray: 100,
  web: 80,
  hdtv: 10,
  dvdrip: -40,
  cam: -500,
  unknown: 0,
});

const RESOLUTION_SCORE = Object.freeze({
  '4K': 600,
  '1440p': 500,
  '1080p': 350,
  '720p': 200,
  '480p': 100,
  SD: 40,
});

/**
 * Composite ranking score for `sortStreams` (higher is better):
 * resolution + source tier (CAM heavily demoted regardless of seeds/size,
 * REMUX/BluRay/WEB-DL boosted) + HDR/codec + proper/repack + instant-play
 * bonus (HLS/direct need no leech wait) + language fit, with seeders/size
 * as capped bonuses so a high-seed CAM can never outrank a proper release.
 */
export function streamScore(stream) {
  if (!stream || typeof stream !== 'object') return 0;
  const text = streamText(stream);
  const quality = RESOLUTION_SCORE[stream.quality] !== undefined
    ? stream.quality
    : parseQuality(text);
  let score = RESOLUTION_SCORE[quality] || 0;

  const tier = TIER_SCORE[stream.sourceTier] !== undefined && stream.sourceTier
    ? String(stream.sourceTier).toLowerCase()
    : streamSourceTier(text);
  score += TIER_SCORE[tier] || 0;

  const category = streamCategory(stream);
  if (category === 'hls') score += 50;
  else if (category === 'direct') score += 30;

  const hdrText = `${stream.hdr || ''} ${text}`;
  if (/\b(dv|dovi|dolby[\s._-]*vision)\b/i.test(hdrText)) score += 45;
  else if (/\bhdr10\+/i.test(hdrText)) score += 35;
  else if (/\bhdr10?\b|\bhdr\b/i.test(hdrText)) score += 25;
  else if (/\bhlg\b/i.test(hdrText)) score += 15;

  const codec = String(stream.codec || parseCodec(text) || '').toUpperCase();
  if (codec === 'AV1') score += 15;
  else if (codec === 'HEVC') score += 12;
  else if (codec === 'REMUX') score += 10;
  else if (codec === 'H.264') score += 5;

  if (/\b(proper|repack|rerip)\b/i.test(text)) score += 20;
  if (/\bimax\b/i.test(text)) score += 10;

  const languages = (Array.isArray(stream.languages) ? stream.languages : [])
    .map((l) => String(l).toLowerCase());
  if (languages.length > 0) {
    const hasEnglishFit = languages.some(
      (l) => l.includes('english') || l.includes('multi') || l.includes('dual'),
    );
    score += hasEnglishFit ? 15 : -15;
  }

  const seeds = Math.max(0, Number(stream.seeders) || 0);
  score += Math.min(140, Math.log10(seeds + 1) * 35);

  const sizeBytes = Math.max(0, Number(stream.sizeBytes) || 0);
  if (sizeBytes > 0) score += Math.min(25, Math.log10(sizeBytes / 1e9 + 1) * 12);

  return score;
}

function parseSeeders(text) {
  const t = String(text || '');
  const patterns = [
    /👤\s*(\d+)/u,
    /\bseeders?\s*[:\-]?\s*(\d+)/i,
    /\bseeds?\s*[:\-]?\s*(\d+)/i,
    /\bS:\s*(\d+)/i,
  ];
  for (const re of patterns) {
    const match = re.exec(t);
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  }
  return 0;
}

function parseProvider(rawName, rawTitle) {
  const t = String(rawTitle || '');
  const gearMatch = /⚙️\s*([^\n\r|]+)/u.exec(t);
  if (gearMatch) return gearMatch[1].trim();
  const indexerMatch = /🔎\s*([^\n\r|]+)/u.exec(t);
  if (indexerMatch) return indexerMatch[1].trim();

  const firstLine = String(rawName || '').split('\n')[0].trim();
  if (firstLine) {
    return firstLine.replace(/\s*(4k|2160p|1440p|1080p|720p|480p|hdr|dv).*/i, '').trim() || firstLine;
  }
  return 'Unknown';
}

const LANG_FLAG_MAP = Object.freeze({
  '🇬🇧': 'English',
  '🇺🇸': 'English',
  '🇪🇸': 'Spanish',
  '🇲🇽': 'Spanish',
  '🇫🇷': 'French',
  '🇩🇪': 'German',
  '🇮🇹': 'Italian',
  '🇵🇹': 'Portuguese',
  '🇧🇷': 'Portuguese',
  '🇷🇺': 'Russian',
  '🇯🇵': 'Japanese',
  '🇰🇷': 'Korean',
  '🇨🇳': 'Chinese',
  '🇮🇳': 'Hindi',
  '🇵🇱': 'Polish',
  '🇳🇱': 'Dutch',
  '🇸🇪': 'Swedish',
  '🇹🇷': 'Turkish',
  '🇸🇦': 'Arabic',
});

function parseLanguages(text) {
  const t = String(text || '');
  const found = new Set();
  for (const [flag, lang] of Object.entries(LANG_FLAG_MAP)) {
    if (t.includes(flag)) found.add(lang);
  }
  if (/\bmulti\b/i.test(t)) found.add('Multi');
  if (/\bdual[\s._-]?audio\b/i.test(t)) found.add('Dual Audio');
  if (/\beng(lish)?\b/i.test(t) && found.size === 0) found.add('English');
  return [...found];
}

function extractTrackersFromSources(sources) {
  if (!Array.isArray(sources)) return [];
  const trackers = [];
  for (const entry of sources) {
    if (typeof entry === 'string' && entry.startsWith('tracker:')) {
      trackers.push(entry.slice('tracker:'.length).trim());
    }
  }
  return trackers;
}

function filenameFromUrl(url) {
  try {
    const segment = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(segment);
  } catch {
    return '';
  }
}

/**
 * Parse a Stremio stream entry (torrent infoHash or direct HTTP url) into a
 * normalized stream object. Returns null if neither is present/valid.
 */
export function parseStreamEntry(raw, { defaultTitle = '', providerId = '', providerLabel = '' } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  let infoHash;
  try {
    infoHash = normalizeInfoHash(raw.infoHash);
  } catch {
    infoHash = null;
  }

  const candidateUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
  const directUrl = !infoHash && candidateUrl && isSafeHttpUrl(candidateUrl) ? candidateUrl : null;
  if (!infoHash && !directUrl) return null;

  const rawName = String(raw.name || '');
  const rawTitle = String(raw.title || raw.description || '');
  const combined = `${rawName}\n${rawTitle}`;

  const rawFileIdx = raw.fileIdx;
  const fileIdx = infoHash && Number.isInteger(rawFileIdx) && rawFileIdx >= 0 ? rawFileIdx : null;

  const titleLines = rawTitle.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstTitleLine = titleLines[0] || defaultTitle || rawName.replace(/\n/g, ' ').trim();

  const behaviorFilename = raw.behaviorHints?.filename
    ? String(raw.behaviorHints.filename).trim()
    : '';
  const urlFilename = directUrl ? filenameFromUrl(directUrl) : '';
  const fallbackName = directUrl
    ? (urlFilename || `${directUrl.slice(0, 8)}.mp4`)
    : `${infoHash.slice(0, 8)}.mkv`;
  let filename;
  if (behaviorFilename) {
    filename = safeFilename(behaviorFilename);
  } else if (directUrl) {
    filename = safeFilename(urlFilename || firstTitleLine || fallbackName, fallbackName);
  } else {
    filename = safeFilename(firstTitleLine, fallbackName);
  }

  const sizeInfo = (() => {
    if (Number.isFinite(raw.behaviorHints?.videoSize) && raw.behaviorHints.videoSize > 0) {
      return {
        sizeBytes: Math.round(raw.behaviorHints.videoSize),
        sizeLabel: formatBytes(raw.behaviorHints.videoSize),
      };
    }
    const parsed = parseSizeToBytes(rawTitle);
    if (parsed.sizeBytes > 0) return parsed;
    return parseSizeToBytes(rawName);
  })();

  const quality = parseQuality(combined);
  const hdr = parseHdr(combined);
  const codec = parseCodec(combined);
  const seeders = parseSeeders(rawTitle) || parseSeeders(rawName);
  const provider = parseProvider(rawName, rawTitle);
  const languages = parseLanguages(combined);
  const extraTrackers = extractTrackersFromSources(raw.sources).filter((t) => isAllowedTrackerUrl(t));

  const magnet = infoHash
    ? buildMagnet({
      infoHash,
      name: behaviorFilename || firstTitleLine || defaultTitle,
      trackers: extraTrackers,
    })
    : '';

  return {
    kind: infoHash ? 'torrent' : 'direct',
    category: infoHash ? 'torrent' : 'direct',
    sourceTier: streamSourceTier(`${combined}\n${filename}`),
    infoHash,
    fileIdx,
    url: directUrl || '',
    jobId: infoHash ? jobIdFor(infoHash, fileIdx) : directJobIdFor(directUrl),
    magnet,
    quality,
    hdr,
    codec,
    seeders,
    sizeBytes: sizeInfo.sizeBytes,
    sizeLabel: sizeInfo.sizeLabel || (sizeInfo.sizeBytes > 0 ? formatBytes(sizeInfo.sizeBytes) : ''),
    provider,
    providerId,
    providerLabel,
    languages,
    filename,
    name: rawName.replace(/\s+/g, ' ').trim(),
    title: firstTitleLine,
    rawName,
    rawTitle,
  };
}

/**
 * Sort parsed streams by composite score (see streamScore): resolution and
 * source tier dominate, then HDR/codec/proper/instant-play bonuses, with
 * seeders and size as capped bonuses/tie-breakers.
 */
export function sortStreams(streams) {
  return [...streams].sort((a, b) => {
    const scoreDiff = streamScore(b) - streamScore(a);
    if (scoreDiff !== 0) return scoreDiff;
    const sDiff = (b.seeders || 0) - (a.seeders || 0);
    if (sDiff !== 0) return sDiff;
    return (b.sizeBytes || 0) - (a.sizeBytes || 0);
  });
}
