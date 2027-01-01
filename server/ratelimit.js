/**
 * In-memory token-bucket rate limiter keyed by client IP.
 * `max` tokens refill continuously over `windowMs` (burst capacity = max).
 */
export class RateLimiter {
  constructor({ windowMs = 60_000, max = 60, maxKeys = 10_000, now = Date.now } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.maxKeys = maxKeys;
    this.now = now;
    this.buckets = new Map();
  }

  _prune(now) {
    for (const [key, bucket] of this.buckets.entries()) {
      if (now - bucket.last >= this.windowMs * 2) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      this.buckets.delete(oldestKey);
    }
  }

  consume(key, cost = 1) {
    const now = this.now();
    if (this.buckets.size > this.maxKeys) this._prune(now);

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.max, last: now };
      this.buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.last);
      bucket.tokens = Math.min(this.max, bucket.tokens + (elapsed / this.windowMs) * this.max);
      bucket.last = now;
    }

    if (bucket.tokens < cost) {
      const retryAfterMs = ((cost - bucket.tokens) / this.max) * this.windowMs;
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      };
    }

    bucket.tokens -= cost;
    return {
      allowed: true,
      remaining: Math.floor(bucket.tokens),
      retryAfterSeconds: 0,
    };
  }
}

export function rateLimitKey(req) {
  return String(req.ip || req.socket?.remoteAddress || 'unknown');
}

export function createRateLimitMiddleware({
  windowMs = 60_000,
  max = 0,
  limiter = null,
  keyFn = rateLimitKey,
  message = 'Too many requests',
} = {}) {
  if (!limiter && !(max > 0)) {
    return (_req, _res, next) => next();
  }
  const bucket = limiter || new RateLimiter({ windowMs, max });
  return (req, res, next) => {
    const result = bucket.consume(keyFn(req));
    res.setHeader('RateLimit-Limit', String(bucket.max));
    res.setHeader('RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      res.status(429).json({ error: message, code: 'RATE_LIMITED' });
      return;
    }
    next();
  };
}
