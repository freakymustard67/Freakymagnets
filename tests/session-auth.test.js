import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { loadConfig } from '../server/config.js';
import { createApp } from '../server/index.js';
import {
  createSessionManager,
  deriveSessionSecret,
  parseCookies,
  sanitizeNextPath,
} from '../server/session.js';

function makeTempDir(prefix = 'fm-session-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePublicDir(tmpDir, { includeLoginPage = true } = {}) {
  const publicDir = path.join(tmpDir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><html><body>app-shell</body></html>');
  fs.writeFileSync(path.join(publicDir, 'app.js'), 'export {};\n');
  fs.writeFileSync(path.join(publicDir, 'login.css'), 'body { margin: 0; }\n');
  fs.writeFileSync(path.join(publicDir, 'login.js'), 'export {};\n');
  if (includeLoginPage) {
    fs.writeFileSync(path.join(publicDir, 'login.html'), '<!doctype html><html><body>login-page</body></html>');
  }
  return publicDir;
}

function makeAppConfig(cacheDir, overrides = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    publicBaseUrl: '',
    accessToken: '',
    allowedHosts: [],
    cacheDir,
    cacheCapBytes: 10 * 1024 * 1024,
    targetCapBytes: 10 * 1024 * 1024,
    minFreeDiskBytes: 0,
    cacheCapExplicit: false,
    cacheCapForced: false,
    cinemetaBaseUrl: 'https://cinemeta.test',
    torrentioBaseUrl: 'https://torrentio.test',
    torrentioConfig: '',
    cometBaseUrl: 'https://comet.test',
    maxConns: 20,
    downloadLimit: -1,
    uploadLimit: -1,
    metadataTimeoutMs: 10_000,
    stallTimeoutMs: 120_000,
    maxConcurrentJobs: 20,
    maxJobBytes: 0,
    trackerAllowlist: [],
    maxSseClients: 8,
    sseIntervalMs: 1500,
    rateLimitLeechPerMin: 100,
    rateLimitApiPerMin: 1000,
    rateLimitDlPerMin: 1000,
    rateLimitSsePerMin: 100,
    rateLimitHealthPerMin: 1000,
    rateLimitLoginPerMin: 20,
    sessionTtlHours: 168,
    sessionSecret: '',
    ...overrides,
  };
}

async function createTestServer({
  accessToken = 'secret-token',
  overrides = {},
  includeLoginPage = true,
} = {}) {
  const tmpDir = makeTempDir();
  const cacheDir = path.join(tmpDir, 'cache');
  const publicDir = makePublicDir(tmpDir, { includeLoginPage });
  const config = makeAppConfig(cacheDir, { accessToken, ...overrides });
  const { app, leecher } = createApp({
    config,
    publicDir,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ metas: [] }),
    }),
    maintenanceIntervalMs: 0,
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    config,
    tmpDir,
    async close() {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function login(base, body, headers = {}) {
  return fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function cookieHeaderFrom(res) {
  const setCookies = res.headers.getSetCookie();
  const sessionCookie = setCookies.find((line) => line.startsWith('fm_session='));
  assert.ok(sessionCookie, 'expected an fm_session Set-Cookie header');
  return sessionCookie.split(';')[0];
}

describe('session token and cookie helpers', () => {
  it('creates signed tokens with expiry and nonce and rejects tampered or malformed tokens', () => {
    const mgr = createSessionManager({ accessToken: 'secret-token', now: () => 1_000_000 });
    const token = mgr.createToken();
    assert.ok(token.startsWith('v1.'));
    const payload = mgr.verify(token);
    assert.ok(payload);
    assert.equal(payload.exp, 1_000_000 + 168 * 3600_000);
    assert.equal(payload.iat, 1_000_000);
    assert.equal(payload.r, 0);
    assert.ok(payload.n.length >= 16);

    const token2 = mgr.createToken();
    assert.notEqual(token, token2, 'nonce must make tokens unique');

    const parts = token.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...payload, exp: payload.exp + 999_999_999 }),
      'utf8',
    ).toString('base64url');
    assert.equal(mgr.verify(`v1.${forgedPayload}.${parts[2]}`), null, 'tampered payload rejected');

    const sig = parts[2];
    const flippedSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    assert.equal(mgr.verify(`v1.${parts[1]}.${flippedSig}`), null, 'tampered signature rejected');

    for (const bad of [
      '',
      'garbage',
      `v2.${parts[1]}.${parts[2]}`,
      `v1.${parts[1]}`,
      'v1..sig',
      `v1.${parts[1]}.${parts[2]}.extra`,
      null,
      undefined,
      123,
    ]) {
      assert.equal(mgr.verify(bad), null, `expected rejection for ${String(bad)}`);
    }
  });

  it('expires tokens after the TTL and derives/overrides the signing secret', () => {
    let current = 5_000_000;
    const mgr = createSessionManager({ accessToken: 'secret-token', ttlHours: 2, now: () => current });
    const token = mgr.createToken();
    assert.ok(mgr.verify(token));
    current += 2 * 3600_000 - 1;
    assert.ok(mgr.verify(token), 'still valid just before expiry');
    current += 2;
    assert.equal(mgr.verify(token), null, 'expired token rejected');

    const otherSecret = createSessionManager({ accessToken: 'other-token', now: () => current });
    assert.equal(otherSecret.verify(mgr.createToken()), null);

    assert.equal(deriveSessionSecret({ accessToken: 'a' }), deriveSessionSecret({ accessToken: 'a' }));
    assert.notEqual(deriveSessionSecret({ accessToken: 'a' }), deriveSessionSecret({ accessToken: 'b' }));
    assert.equal(deriveSessionSecret({ accessToken: 'a', sessionSecret: ' explicit ' }), 'explicit');
    assert.equal(deriveSessionSecret({ accessToken: '' }), '');

    const explicitA = createSessionManager({
      accessToken: 'token-a',
      sessionSecret: 'shared-secret',
      now: () => current,
    });
    const explicitB = createSessionManager({
      accessToken: 'token-b',
      sessionSecret: 'shared-secret',
      now: () => current,
    });
    assert.ok(explicitA.verify(explicitB.createToken()), 'explicit SESSION_SECRET decouples from ACCESS_TOKEN');
    const derived = createSessionManager({ accessToken: 'token-a', now: () => current });
    assert.equal(derived.verify(explicitB.createToken()), null);
  });

  it('serializes cookies with HttpOnly, SameSite=Lax, Path=/, TTL Max-Age, and Secure over HTTPS', () => {
    const mgr = createSessionManager({ accessToken: 'secret-token', ttlHours: 168 });
    const sessionCookie = mgr.serializeCookie('tok', { remember: false, secure: false });
    assert.ok(sessionCookie.startsWith('fm_session=tok;'));
    assert.ok(sessionCookie.includes('Path=/'));
    assert.ok(sessionCookie.includes('HttpOnly'));
    assert.ok(sessionCookie.includes('SameSite=Lax'));
    assert.equal(sessionCookie.includes('Max-Age'), false, 'non-remember cookie is a session cookie');
    assert.equal(sessionCookie.includes('Secure'), false);

    const rememberCookie = mgr.serializeCookie('tok', { remember: true, secure: true });
    assert.ok(rememberCookie.includes('Max-Age=604800'));
    assert.ok(rememberCookie.includes('Secure'));

    const cleared = mgr.clearCookie({ secure: true });
    assert.ok(cleared.startsWith('fm_session=;'));
    assert.ok(cleared.includes('Max-Age=0'));
    assert.ok(cleared.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'));
    assert.ok(cleared.includes('Path=/'));
    assert.ok(cleared.includes('HttpOnly'));
    assert.ok(cleared.includes('SameSite=Lax'));
    assert.ok(cleared.includes('Secure'));

    const cookies = parseCookies('a=1; fm_session=abc.def.ghi; fm_session=ignored');
    assert.equal(cookies.fm_session, 'abc.def.ghi');
    assert.equal(mgr.readCookie({ headers: { cookie: 'fm_session=xyz' } }), 'xyz');
    assert.equal(mgr.readCookie({ headers: {} }), '');
  });

  it('sanitizes next redirect targets to same-origin relative paths', () => {
    assert.equal(sanitizeNextPath('/'), '/');
    assert.equal(sanitizeNextPath('/watch/123?x=1#frag'), '/watch/123?x=1#frag');
    assert.equal(sanitizeNextPath('/login'), '/login');
    for (const bad of [
      '//evil.example',
      'https://evil.example/x',
      'http://evil.example',
      'javascript:alert(1)',
      '/\\evil.example',
      '\\\\evil.example',
      'evil',
      '',
      null,
      undefined,
      '/ok\nSet-Cookie: x=1',
      '/ok\tnext',
      `/${'a'.repeat(3000)}`,
    ]) {
      assert.equal(sanitizeNextPath(bad), '/', `expected fallback for ${JSON.stringify(bad)}`);
    }
    assert.equal(sanitizeNextPath('//evil.example', '/fallback'), '/fallback');
  });

  it('loads session config defaults and overrides', () => {
    const tmpDir = makeTempDir('fm-session-config-');
    try {
      const defaults = loadConfig({ CACHE_DIR: tmpDir }, { skipDotEnv: true });
      assert.equal(defaults.sessionTtlHours, 168);
      assert.equal(defaults.sessionSecret, '');
      assert.equal(defaults.rateLimitLoginPerMin, 5);

      const custom = loadConfig({
        CACHE_DIR: tmpDir,
        SESSION_TTL_HOURS: '24',
        SESSION_SECRET: '  abc123  ',
        RATE_LIMIT_LOGIN_PER_MIN: '9',
      }, { skipDotEnv: true });
      assert.equal(custom.sessionTtlHours, 24);
      assert.equal(custom.sessionSecret, 'abc123');
      assert.equal(custom.rateLimitLoginPerMin, 9);

      const zero = loadConfig({ CACHE_DIR: tmpDir, SESSION_TTL_HOURS: '0' }, { skipDotEnv: true });
      assert.equal(zero.sessionTtlHours, 168);
      const garbage = loadConfig({ CACHE_DIR: tmpDir, SESSION_TTL_HOURS: 'abc' }, { skipDotEnv: true });
      assert.equal(garbage.sessionTtlHours, 168);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('login, session cookie, and logout endpoints', () => {
  it('authenticates with ACCESS_TOKEN, sets cookie flags, and exposes session state', async () => {
    const ctx = await createTestServer();
    try {
      const wrong = await login(ctx.base, { token: 'wrong-token' });
      assert.equal(wrong.status, 401);
      assert.ok((await wrong.json()).error);
      assert.equal(wrong.headers.get('set-cookie'), null);

      const missing = await login(ctx.base, {});
      assert.equal(missing.status, 401);
      await missing.arrayBuffer();

      const okRes = await login(ctx.base, { token: 'secret-token' });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { ok: true });
      const setCookies = okRes.headers.getSetCookie();
      assert.equal(setCookies.length, 1);
      const cookie = setCookies[0];
      assert.match(cookie, /^fm_session=v1\./);
      assert.ok(cookie.includes('Path=/'));
      assert.ok(cookie.includes('HttpOnly'));
      assert.ok(cookie.includes('SameSite=Lax'));
      assert.equal(cookie.includes('Max-Age'), false, 'default login sets a session cookie');
      assert.equal(cookie.includes('Secure'), false, 'plain HTTP request has no Secure flag');
      const cookieHeader = cookie.split(';')[0];

      const rememberRes = await login(ctx.base, { token: 'secret-token', remember: true });
      assert.equal(rememberRes.status, 200);
      await rememberRes.arrayBuffer();
      const rememberCookie = rememberRes.headers.getSetCookie()[0];
      assert.ok(rememberCookie.includes('Max-Age=604800'), 'remember-me uses SESSION_TTL_HOURS');

      const httpsRes = await login(ctx.base, { token: 'secret-token' }, { 'X-Forwarded-Proto': 'https' });
      assert.equal(httpsRes.status, 200);
      await httpsRes.arrayBuffer();
      assert.ok(httpsRes.headers.getSetCookie()[0].includes('Secure'), 'HTTPS request sets Secure');

      const anonSession = await fetch(`${ctx.base}/api/auth/session`);
      assert.equal(anonSession.status, 200);
      assert.deepEqual(await anonSession.json(), { authenticated: false, authRequired: true });

      const cookieSession = await fetch(`${ctx.base}/api/auth/session`, { headers: { Cookie: cookieHeader } });
      assert.deepEqual(await cookieSession.json(), { authenticated: true, authRequired: true });

      const bearerSession = await fetch(`${ctx.base}/api/auth/session`, {
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.deepEqual(await bearerSession.json(), { authenticated: true, authRequired: true });

      const jobs = await fetch(`${ctx.base}/api/jobs`, { headers: { Cookie: cookieHeader } });
      assert.equal(jobs.status, 200);
      const jobsBody = await jobs.json();
      assert.ok(Array.isArray(jobsBody.jobs));
    } finally {
      await ctx.close();
    }
  });

  it('rejects tampered, garbage, and expired session cookies', async () => {
    const ctx = await createTestServer();
    try {
      const okRes = await login(ctx.base, { token: 'secret-token' });
      await okRes.arrayBuffer();
      const cookieHeader = cookieHeaderFrom(okRes);
      const value = cookieHeader.slice('fm_session='.length);
      const parts = value.split('.');
      const flipped = `${parts[2].slice(0, -1)}${parts[2].endsWith('A') ? 'B' : 'A'}`;
      const tampered = `fm_session=v1.${parts[1]}.${flipped}`;

      const tamperedRes = await fetch(`${ctx.base}/api/jobs`, { headers: { Cookie: tampered } });
      assert.equal(tamperedRes.status, 401);
      assert.match(tamperedRes.headers.get('www-authenticate') || '', /^Bearer /);
      await tamperedRes.arrayBuffer();

      const tamperedSession = await fetch(`${ctx.base}/api/auth/session`, { headers: { Cookie: tampered } });
      assert.deepEqual(await tamperedSession.json(), { authenticated: false, authRequired: true });

      const garbage = await fetch(`${ctx.base}/api/jobs`, { headers: { Cookie: 'fm_session=not-a-token' } });
      assert.equal(garbage.status, 401);
      await garbage.arrayBuffer();

      const expired = createSessionManager({
        accessToken: 'secret-token',
        ttlHours: 1,
        now: () => Date.now() - 2 * 3600_000,
      }).createToken();
      const expiredRes = await fetch(`${ctx.base}/api/jobs`, { headers: { Cookie: `fm_session=${expired}` } });
      assert.equal(expiredRes.status, 401);
      await expiredRes.arrayBuffer();

      const expiredPage = await fetch(`${ctx.base}/`, {
        redirect: 'manual',
        headers: { Cookie: `fm_session=${expired}` },
      });
      assert.equal(expiredPage.status, 302);
      assert.equal(expiredPage.headers.get('location'), '/login?next=%2F');
      await expiredPage.arrayBuffer();
    } finally {
      await ctx.close();
    }
  });

  it('honours SESSION_TTL_HOURS and SESSION_SECRET overrides', async () => {
    const ctx = await createTestServer({
      overrides: { sessionTtlHours: 24, sessionSecret: 'my-explicit-secret' },
    });
    try {
      const res = await login(ctx.base, { token: 'secret-token', remember: true });
      assert.equal(res.status, 200);
      const cookie = res.headers.getSetCookie()[0];
      assert.ok(cookie.includes('Max-Age=86400'));
      const token = cookieHeaderFrom(res).slice('fm_session='.length);

      assert.ok(createSessionManager({
        accessToken: 'secret-token',
        sessionSecret: 'my-explicit-secret',
      }).verify(token));
      assert.equal(createSessionManager({ accessToken: 'secret-token' }).verify(token), null);
    } finally {
      await ctx.close();
    }
  });

  it('clears the cookie on logout (public endpoint)', async () => {
    const ctx = await createTestServer();
    try {
      const res = await fetch(`${ctx.base}/api/auth/logout`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true });
      const cookie = res.headers.getSetCookie()[0];
      assert.ok(cookie.startsWith('fm_session=;'));
      assert.ok(cookie.includes('Max-Age=0'));
      assert.ok(cookie.includes('Expires=Thu, 01 Jan 1970 00:00:00 GMT'));
      assert.ok(cookie.includes('Path=/'));
      assert.ok(cookie.includes('HttpOnly'));
      assert.ok(cookie.includes('SameSite=Lax'));

      const loginRes = await login(ctx.base, { token: 'secret-token' });
      const cookieHeader = cookieHeaderFrom(loginRes);
      const authedLogout = await fetch(`${ctx.base}/api/auth/logout`, {
        method: 'POST',
        headers: { Cookie: cookieHeader },
      });
      assert.equal(authedLogout.status, 200);
      assert.ok(authedLogout.headers.getSetCookie()[0].includes('Max-Age=0'));
      await authedLogout.arrayBuffer();
    } finally {
      await ctx.close();
    }
  });

  it('rate limits login attempts per IP with 429 and Retry-After', async () => {
    const ctx = await createTestServer({ overrides: { rateLimitLoginPerMin: 5 } });
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await login(ctx.base, { token: `wrong-${i}` });
        assert.equal(res.status, 401, `attempt ${i + 1} should be 401`);
        await res.arrayBuffer();
      }
      const limited = await login(ctx.base, { token: 'secret-token' });
      assert.equal(limited.status, 429);
      assert.ok(Number(limited.headers.get('retry-after')) >= 1);
      const body = await limited.json();
      assert.equal(body.code, 'RATE_LIMITED');
      assert.match(body.error, /login/i);
    } finally {
      await ctx.close();
    }
  });
});

describe('page guard, login page, and static assets', () => {
  it('redirects unauthenticated page requests to /login?next=... and serves static assets publicly', async () => {
    const ctx = await createTestServer();
    try {
      for (const [requestPath, expectedLocation] of [
        ['/', '/login?next=%2F'],
        ['/index.html', '/login?next=%2Findex.html'],
        ['/watch/some-title?foo=bar', '/login?next=%2Fwatch%2Fsome-title%3Ffoo%3Dbar'],
        ['//evil.example', '/login?next=%2F'],
      ]) {
        const res = await fetch(`${ctx.base}${requestPath}`, { redirect: 'manual' });
        assert.equal(res.status, 302, `expected 302 for ${requestPath}`);
        assert.equal(res.headers.get('location'), expectedLocation, `location for ${requestPath}`);
        await res.arrayBuffer();
      }

      const loginPage = await fetch(`${ctx.base}/login`);
      assert.equal(loginPage.status, 200);
      assert.match(await loginPage.text(), /login-page/);

      const loginWithNext = await fetch(`${ctx.base}/login?next=%2Fwatch%2F1`);
      assert.equal(loginWithNext.status, 200);
      assert.match(await loginWithNext.text(), /login-page/);

      for (const asset of ['/login.css', '/login.js', '/app.js']) {
        const res = await fetch(`${ctx.base}${asset}`);
        assert.equal(res.status, 200, `${asset} must load without auth`);
        await res.arrayBuffer();
      }

      const loginRes = await login(ctx.base, { token: 'secret-token' });
      const cookieHeader = cookieHeaderFrom(loginRes);

      const appPage = await fetch(`${ctx.base}/`, { headers: { Cookie: cookieHeader } });
      assert.equal(appPage.status, 200);
      assert.match(await appPage.text(), /app-shell/);

      const spaRoute = await fetch(`${ctx.base}/watch/some-title?foo=bar`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(spaRoute.status, 200);
      assert.match(await spaRoute.text(), /app-shell/);

      const loginAuthed = await fetch(`${ctx.base}/login`, {
        redirect: 'manual',
        headers: { Cookie: cookieHeader },
      });
      assert.equal(loginAuthed.status, 302);
      assert.equal(loginAuthed.headers.get('location'), '/');
      await loginAuthed.arrayBuffer();
    } finally {
      await ctx.close();
    }
  });

  it('serves a built-in placeholder login page when public/login.html is missing', async () => {
    const ctx = await createTestServer({ includeLoginPage: false });
    try {
      const res = await fetch(`${ctx.base}/login`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const html = await res.text();
      assert.match(html, /Sign in/);
      assert.match(html, /login\.html/);
    } finally {
      await ctx.close();
    }
  });
});

describe('API guard, public media routes, CSRF, and Bearer compatibility', () => {
  it('guards /api/* without credentials and accepts cookie or Bearer credentials', async () => {
    const ctx = await createTestServer();
    const controllers = [];
    try {
      const health = await fetch(`${ctx.base}/api/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).authRequired, true);

      const sessionRes = await fetch(`${ctx.base}/api/auth/session`);
      assert.equal(sessionRes.status, 200);
      await sessionRes.arrayBuffer();

      const unknownJobId = `${'a'.repeat(40)}-0`;
      for (const requestPath of [
        '/api/jobs',
        `/api/jobs/${unknownJobId}`,
        '/api/cache',
        '/api/catalog/movie/top',
        '/api/meta/movie/tt0133093',
        '/api/streams/movie/tt0133093',
        '/api/events',
      ]) {
        const res = await fetch(`${ctx.base}${requestPath}`);
        assert.equal(res.status, 401, `expected 401 for GET ${requestPath}`);
        assert.match(res.headers.get('www-authenticate') || '', /^Bearer /);
        await res.arrayBuffer();
      }

      const leechUnauth = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: 'b'.repeat(40) }),
      });
      assert.equal(leechUnauth.status, 401);
      await leechUnauth.arrayBuffer();

      const purgeUnauth = await fetch(`${ctx.base}/api/cache/purge`, { method: 'POST' });
      assert.equal(purgeUnauth.status, 401);
      await purgeUnauth.arrayBuffer();

      const delJobUnauth = await fetch(`${ctx.base}/api/jobs/${unknownJobId}`, { method: 'DELETE' });
      assert.equal(delJobUnauth.status, 401);
      await delJobUnauth.arrayBuffer();

      const delCacheUnauth = await fetch(`${ctx.base}/api/cache/${unknownJobId}`, { method: 'DELETE' });
      assert.equal(delCacheUnauth.status, 401);
      await delCacheUnauth.arrayBuffer();

      const loginRes = await login(ctx.base, { token: 'secret-token' });
      const cookieHeader = cookieHeaderFrom(loginRes);

      const jobs = await fetch(`${ctx.base}/api/jobs`, { headers: { Cookie: cookieHeader } });
      assert.equal(jobs.status, 200);
      const jobsBody = await jobs.json();
      assert.ok(Array.isArray(jobsBody.jobs));

      const cache = await fetch(`${ctx.base}/api/cache`, { headers: { Cookie: cookieHeader } });
      assert.equal(cache.status, 200);
      await cache.arrayBuffer();

      const catalog = await fetch(`${ctx.base}/api/catalog/movie/top`, { headers: { Cookie: cookieHeader } });
      assert.equal(catalog.status, 200);
      await catalog.arrayBuffer();

      const sseController = new AbortController();
      controllers.push(sseController);
      const sse = await fetch(`${ctx.base}/api/events`, {
        headers: { Cookie: cookieHeader },
        signal: sseController.signal,
      });
      assert.equal(sse.status, 200);
      assert.ok((sse.headers.get('content-type') || '').includes('text/event-stream'));
      const chunk = Buffer.from((await sse.body.getReader().read()).value).toString('utf8');
      assert.ok(chunk.includes('event: state'));
      sseController.abort();

      const sseQueryController = new AbortController();
      controllers.push(sseQueryController);
      const sseQuery = await fetch(`${ctx.base}/api/events?token=secret-token`, {
        signal: sseQueryController.signal,
      });
      assert.equal(sseQuery.status, 200);
      const chunk2 = Buffer.from((await sseQuery.body.getReader().read()).value).toString('utf8');
      assert.ok(chunk2.includes('event: state'));
      sseQueryController.abort();

      const leechCookie = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, 'Content-Type': 'application/json', Origin: ctx.base },
        body: JSON.stringify({ magnet: 'not-a-magnet' }),
      });
      assert.equal(leechCookie.status, 400, 'cookie-authenticated POST reaches validation, not 401/403');
      assert.ok((await leechCookie.json()).error);

      const delJob = await fetch(`${ctx.base}/api/jobs/${unknownJobId}`, {
        method: 'DELETE',
        headers: { Cookie: cookieHeader, Origin: ctx.base },
      });
      assert.equal(delJob.status, 200);
      await delJob.arrayBuffer();

      const bearerJobs = await fetch(`${ctx.base}/api/jobs`, {
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.equal(bearerJobs.status, 200);
      await bearerJobs.arrayBuffer();

      const wrongBearer = await fetch(`${ctx.base}/api/jobs`, {
        headers: { Authorization: 'Bearer nope' },
      });
      assert.equal(wrongBearer.status, 401);
      await wrongBearer.arrayBuffer();

      const bearerPurge = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.equal(bearerPurge.status, 200);
      await bearerPurge.arrayBuffer();
    } finally {
      for (const controller of controllers) controller.abort();
      await ctx.close();
    }
  });

  it('keeps /dl public, /hls signed-proxy public, and /stremio on its own token model', async () => {
    const ctx = await createTestServer();
    try {
      const unknownId = `${'a'.repeat(40)}-0`;
      const dl = await fetch(`${ctx.base}/dl/${unknownId}/movie.mp4`);
      assert.equal(dl.status, 404, '/dl must not be 401 without a cookie');
      assert.match((await dl.json()).error, /not found/i);

      const dlNoFilename = await fetch(`${ctx.base}/dl/${unknownId}`);
      assert.equal(dlNoFilename.status, 404);
      await dlNoFilename.arrayBuffer();

      const head = await fetch(`${ctx.base}/dl/${unknownId}/movie.mp4`, { method: 'HEAD' });
      assert.equal(head.status, 404);

      const invalidId = await fetch(`${ctx.base}/dl/not-a-valid-id`);
      assert.equal(invalidId.status, 400);
      await invalidId.arrayBuffer();

      const hls = await fetch(`${ctx.base}/hls/master.m3u8?t=invalid`);
      assert.equal(hls.status, 403);
      await hls.arrayBuffer();

      const stremioUnauth = await fetch(`${ctx.base}/stremio/manifest.json`);
      assert.equal(stremioUnauth.status, 401);
      await stremioUnauth.arrayBuffer();

      const stremioOk = await fetch(`${ctx.base}/stremio/secret-token/manifest.json`);
      assert.equal(stremioOk.status, 200);
      await stremioOk.arrayBuffer();
    } finally {
      await ctx.close();
    }
  });

  it('rejects cross-origin cookie-authenticated mutations with 403 (CSRF)', async () => {
    const ctx = await createTestServer();
    try {
      const loginRes = await login(ctx.base, { token: 'secret-token' });
      const cookieHeader = cookieHeaderFrom(loginRes);
      const evilOrigin = 'https://evil.example';

      const purgeEvil = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: evilOrigin },
      });
      assert.equal(purgeEvil.status, 403);
      assert.match((await purgeEvil.json()).error, /Cross-origin/);

      const purgeNull = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: 'null' },
      });
      assert.equal(purgeNull.status, 403);
      await purgeNull.arrayBuffer();

      const purgeBadReferer = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Referer: 'https://evil.example/attack' },
      });
      assert.equal(purgeBadReferer.status, 403);
      await purgeBadReferer.arrayBuffer();

      const leechEvil = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: evilOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ infoHash: 'c'.repeat(40) }),
      });
      assert.equal(leechEvil.status, 403);
      await leechEvil.arrayBuffer();

      const delEvil = await fetch(`${ctx.base}/api/jobs/${'a'.repeat(40)}-0`, {
        method: 'DELETE',
        headers: { Cookie: cookieHeader, Origin: evilOrigin },
      });
      assert.equal(delEvil.status, 403);
      await delEvil.arrayBuffer();

      const purgeSameOrigin = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Origin: ctx.base },
      });
      assert.equal(purgeSameOrigin.status, 200);
      await purgeSameOrigin.arrayBuffer();

      const purgeSameReferer = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader, Referer: `${ctx.base}/some/page` },
      });
      assert.equal(purgeSameReferer.status, 200);
      await purgeSameReferer.arrayBuffer();

      const purgeNoOrigin = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Cookie: cookieHeader },
      });
      assert.equal(purgeNoOrigin.status, 200, 'non-browser cookie client without Origin passes');
      await purgeNoOrigin.arrayBuffer();

      const bearerPurge = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret-token' },
      });
      assert.equal(bearerPurge.status, 200, 'Bearer client without Origin passes');
      await bearerPurge.arrayBuffer();
    } finally {
      await ctx.close();
    }
  });

  it('leaves everything open when ACCESS_TOKEN is unset (open mode)', async () => {
    const ctx = await createTestServer({ accessToken: '' });
    try {
      const page = await fetch(`${ctx.base}/`);
      assert.equal(page.status, 200);
      assert.match(await page.text(), /app-shell/);

      const loginPage = await fetch(`${ctx.base}/login`, { redirect: 'manual' });
      assert.equal(loginPage.status, 302);
      assert.equal(loginPage.headers.get('location'), '/');
      await loginPage.arrayBuffer();

      const session = await fetch(`${ctx.base}/api/auth/session`);
      assert.equal(session.status, 200);
      assert.deepEqual(await session.json(), { authenticated: true, authRequired: false });

      const health = await fetch(`${ctx.base}/api/health`);
      assert.equal((await health.json()).authRequired, false);

      const jobs = await fetch(`${ctx.base}/api/jobs`);
      assert.equal(jobs.status, 200);
      await jobs.arrayBuffer();

      const cache = await fetch(`${ctx.base}/api/cache`);
      assert.equal(cache.status, 200);
      await cache.arrayBuffer();

      const leech = await fetch(`${ctx.base}/api/leech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magnet: 'not-a-magnet' }),
      });
      assert.equal(leech.status, 400, 'open mode reaches the handler without auth');
      await leech.arrayBuffer();

      const purgeCrossOrigin = await fetch(`${ctx.base}/api/cache/purge`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(purgeCrossOrigin.status, 403, 'existing purge origin guard still applies');
      await purgeCrossOrigin.arrayBuffer();

      const purge = await fetch(`${ctx.base}/api/cache/purge`, { method: 'POST' });
      assert.equal(purge.status, 200);
      await purge.arrayBuffer();

      const dl = await fetch(`${ctx.base}/dl/${'a'.repeat(40)}-0/movie.mp4`);
      assert.equal(dl.status, 404);
      await dl.arrayBuffer();

      const loginAttempt = await login(ctx.base, { token: 'anything' });
      assert.equal(loginAttempt.status, 200);
      assert.deepEqual(await loginAttempt.json(), { ok: true, authRequired: false });
      assert.equal(loginAttempt.headers.get('set-cookie'), null);
    } finally {
      await ctx.close();
    }
  });
});
