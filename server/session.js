import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'fm_session';
export const DEFAULT_SESSION_TTL_HOURS = 168;
const TOKEN_VERSION = 'v1';
const SECRET_DERIVATION_LABEL = 'freakymagnets-session-secret-v1';
const MAX_NEXT_PATH_LENGTH = 2048;

export function timingSafeEqualStrings(a, b) {
  const left = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const right = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(left, right);
}

/**
 * Explicit SESSION_SECRET wins; otherwise derive a stable secret via HMAC from
 * ACCESS_TOKEN so sessions survive restarts without extra configuration.
 */
export function deriveSessionSecret({ sessionSecret = '', accessToken = '' } = {}) {
  const explicit = String(sessionSecret || '').trim();
  if (explicit) return explicit;
  const base = String(accessToken || '');
  if (!base) return '';
  return crypto.createHmac('sha256', base).update(SECRET_DERIVATION_LABEL).digest('base64url');
}

/**
 * Parse a Cookie header into a null-prototype map (first occurrence wins).
 */
export function parseCookies(header) {
  const cookies = Object.create(null);
  if (typeof header !== 'string' || !header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || Object.prototype.hasOwnProperty.call(cookies, name)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

/**
 * Validate a post-login redirect target: must be a same-origin relative path
 * starting with a single "/" (rejects //host, schemes, backslashes, control chars).
 */
export function sanitizeNextPath(value, fallback = '/') {
  if (typeof value !== 'string' || !value) return fallback;
  if (value.length > MAX_NEXT_PATH_LENGTH) return fallback;
  if (!value.startsWith('/') || value.startsWith('//')) return fallback;
  if (value.includes('\\')) return fallback;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return fallback;
  }
  try {
    const parsed = new URL(value, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return fallback;
    if (parsed.username || parsed.password) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

/**
 * Signed session tokens: `v1.<base64url payload>.<base64url HMAC-SHA256>`.
 * Payload carries expiry (ms epoch), issued-at, remember flag, and a random nonce.
 */
export function createSessionManager({
  accessToken = '',
  sessionSecret = '',
  ttlHours = DEFAULT_SESSION_TTL_HOURS,
  now = Date.now,
  cookieName = SESSION_COOKIE_NAME,
} = {}) {
  const enabled = Boolean(accessToken);
  const secret = enabled ? deriveSessionSecret({ sessionSecret, accessToken }) : '';
  const parsedTtl = Number(ttlHours);
  const normalizedTtlHours = Number.isFinite(parsedTtl) && parsedTtl > 0
    ? parsedTtl
    : DEFAULT_SESSION_TTL_HOURS;
  const ttlMs = Math.floor(normalizedTtlHours * 3600_000);

  function sign(payloadPart) {
    return crypto.createHmac('sha256', secret).update(`${TOKEN_VERSION}.${payloadPart}`).digest('base64url');
  }

  function createToken({ remember = false } = {}) {
    if (!enabled) return '';
    const issuedAt = now();
    const payload = {
      exp: issuedAt + ttlMs,
      iat: issuedAt,
      n: crypto.randomBytes(16).toString('base64url'),
      r: remember ? 1 : 0,
    };
    const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    return `${TOKEN_VERSION}.${payloadPart}.${sign(payloadPart)}`;
  }

  function verify(token) {
    if (!enabled) return null;
    if (typeof token !== 'string' || !token) return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;
    const payloadPart = parts[1];
    const signature = parts[2];
    if (!payloadPart || !signature) return null;
    const expected = Buffer.from(sign(payloadPart), 'utf8');
    const provided = Buffer.from(signature, 'utf8');
    if (expected.length !== provided.length) return null;
    if (!crypto.timingSafeEqual(expected, provided)) return null;

    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!payload || typeof payload !== 'object') return null;
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    if (typeof payload.n !== 'string' || !payload.n) return null;
    if (payload.exp <= now()) return null;
    return payload;
  }

  function serializeCookie(token, { remember = false, secure = false } = {}) {
    const parts = [
      `${cookieName}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
    ];
    if (remember) parts.push(`Max-Age=${Math.floor(ttlMs / 1000)}`);
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  function clearCookie({ secure = false } = {}) {
    const parts = [
      `${cookieName}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
      'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  function readCookie(req) {
    const cookies = parseCookies(req?.headers?.cookie || '');
    const value = cookies[cookieName];
    return typeof value === 'string' ? value : '';
  }

  function verifyRequest(req) {
    const token = readCookie(req);
    if (!token) return null;
    return verify(token);
  }

  return {
    enabled,
    cookieName,
    ttlHours: normalizedTtlHours,
    ttlMs,
    createToken,
    verify,
    serializeCookie,
    clearCookie,
    readCookie,
    verifyRequest,
  };
}
