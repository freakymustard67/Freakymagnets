import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';

import { isLoopbackHost, loadConfig, normalizePublicBaseUrl } from '../server/config.js';
import {
  createApp,
  derivePublicBaseUrl,
  sanitizeHostHeader,
  sanitizeProto,
} from '../server/index.js';

function makeTempDir(prefix = 'fm-auth-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSizedFile(filePath, sizeBytes, contentByte = 65) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(sizeBytes, contentByte));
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
    ...overrides,
  };
}

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}`, port };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeEngine() {
  const state = { clients: [], torrents: [], addCalls: [] };
  const factory = async () => {
    const client = new EventEmitter();
    client.added = [];
    client.destroyed = false;
    client.get = async () => null;
    client.add = (magnet, opts) => {
      const torrent = new EventEmitter();
      torrent.files = [];
      torrent.pieces = [];
      torrent.numPeers = 0;
      torrent.downloadSpeed = 0;
      torrent.uploadSpeed = 0;
      torrent.ready = false;
      torrent.done = false;
      torrent.destroyed = false;
      torrent.deselect = () => {};
      torrent.destroy = (_opts, cb) => {
        torrent.destroyed = true;
        if (typeof cb === 'function') cb();
      };
      client.added.push({ magnet, opts, torrent });
      state.addCalls.push({ magnet, opts, client, torrent });
      state.torrents.push(torrent);
      return torrent;
    };
    client.destroy = (cb) => {
      client.destroyed = true;
      if (typeof cb === 'function') cb();
    };
    state.clients.push(client);
    return client;
  };
  return { state, factory };
}

function seedReadyEntry(tmpDir, id, hash, filename, content = '0123456789ABCDEF') {
  const dir = path.join(tmpDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, filename), content);
  fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify({
    version: 1,
    entries: [{
      id,
      infoHash: hash,
      fileIdx: 0,
      dirName: id,
      relativeFilePath: filename,
      filename,
      title: 'Sample',
      sizeBytes: Buffer.byteLength(content),
      status: 'ready',
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
    }],
  }));
}

describe('C1/L2 auth defaults and token generation', () => {
  it('defaults HOST to loopback and generates a token only for non-loopback binds', () => {
    const tmpDir = makeTempDir('fm-c1-config-');
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const defaults = loadConfig({ CACHE_DIR: tmpDir }, { skipDotEnv: true });
      assert.equal(defaults.host, '127.0.0.1');
      assert.equal(defaults.accessToken, '');
      assert.equal(defaults.accessTokenGenerated, false);

      const loopbackV6 = loadConfig({ CACHE_DIR: tmpDir, HOST: '::1' }, { skipDotEnv: true });
      assert.equal(loopbackV6.accessToken, '');
      assert.equal(loopbackV6.accessTokenGenerated, false);

      const localhost = loadConfig({ CACHE_DIR: tmpDir, HOST: 'localhost' }, { skipDotEnv: true });
      assert.equal(localhost.accessToken, '');
      assert.equal(localhost.accessTokenGenerated, false);

      const nonLoopbackA = loadConfig({ CACHE_DIR: tmpDir, HOST: '0.0.0.0' }, { skipDotEnv: true });
      assert.equal(nonLoopbackA.host, '0.0.0.0');
      assert.equal(nonLoopbackA.accessTokenGenerated, true);
      assert.ok(nonLoopbackA.accessToken.length >= 24);

      const nonLoopbackB = loadConfig({ CACHE_DIR: tmpDir, HOST: '192.168.1.5' }, { skipDotEnv: true });
      assert.equal(nonLoopbackB.accessTokenGenerated, true);
      assert.notEqual(nonLoopbackA.accessToken, nonLoopbackB.accessToken);

      const explicit = loadConfig({
        CACHE_DIR: tmpDir,
        HOST: '0.0.0.0',
        ACCESS_TOKEN: '  secret-token  ',
      }, { skipDotEnv: true });
      assert.equal(explicit.accessToken, 'secret-token');
      assert.equal(explicit.accessTokenGenerated, false);

      const blankLoopback = loadConfig({
        CACHE_DIR: tmpDir,
        HOST: '127.0.0.1',
        ACCESS_TOKEN: '   ',
      }, { skipDotEnv: true });
      assert.equal(blankLoopback.accessToken, '');
      assert.equal(blankLoopback.accessTokenGenerated, false);

      const blankNonLoopback = loadConfig({
        CACHE_DIR: tmpDir,
        HOST: '0.0.0.0',
        ACCESS_TOKEN: '   ',
      }, { skipDotEnv: true });
      assert.equal(blankNonLoopback.accessTokenGenerated, true);
      assert.ok(blankNonLoopback.accessToken.length >= 24);

      assert.equal(isLoopbackHost('127.0.0.1'), true);
      assert.equal(isLoopbackHost('127.8.9.10'), true);
      assert.equal(isLoopbackHost('::1'), true);
      assert.equal(isLoopbackHost('[::1]'), true);
      assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
      assert.equal(isLoopbackHost('localhost'), true);
      assert.equal(isLoopbackHost('0.0.0.0'), false);
      assert.equal(isLoopbackHost('::'), false);
      assert.equal(isLoopbackHost('192.168.1.5'), false);
      assert.equal(isLoopbackHost('example.com'), false);

      assert.equal(normalizePublicBaseUrl('https://magnets.example.com/'), 'https://magnets.example.com');
      assert.equal(normalizePublicBaseUrl('http://x.test/base/'), 'http://x.test/base');
      assert.equal(normalizePublicBaseUrl('javascript:alert(1)'), '');
      assert.equal(normalizePublicBaseUrl('ftp://x.test'), '');
      assert.equal(normalizePublicBaseUrl('https://user:pass@x.test'), '');
      assert.equal(normalizePublicBaseUrl(''), '');
    } finally {
      console.warn = originalWarn;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('protects a non-loopback server with the generated token', async () => {
    const tmpDir = makeTempDir('fm-c1-app-');
    const config = loadConfig({ CACHE_DIR: tmpDir, HOST: '0.0.0.0' }, { skipDotEnv: true });
    const { app, leecher } = createApp({
      config: { ...config, maxSseClients: 2 },
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200);
      assert.equal((await health.json()).authRequired, true);

      const unauth = await fetch(`${base}/api/jobs`);
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get('www-authenticate') || '', /^Bearer /);

      const authed = await fetch(`${base}/api/jobs`, {
        headers: { Authorization: `Bearer ${config.accessToken}` },
      });
      assert.equal(authed.status, 200);

      const wrong = await fetch(`${base}/api/jobs`, {
        headers: { Authorization: `Bearer ${config.accessToken}x` },
      });
      assert.equal(wrong.status, 401);
      assert.match(wrong.headers.get('www-authenticate') || '', /^Bearer /);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M12 query-token restriction, 401 challenge, and purge origin guard', () => {
  it('allows query tokens only on GET/HEAD /dl and SSE, and sends WWW-Authenticate on 401', async () => {
    const tmpDir = makeTempDir('fm-m12-');
    const hash = 'a'.repeat(40);
    const id = `${hash}-0`;
    seedReadyEntry(tmpDir, id, hash, 'movie.mp4');
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir, { accessToken: 'secret-token' }),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    const controllers = [];
    try {
      const authHeaders = { Authorization: 'Bearer secret-token' };

      for (const [url, opts] of [
        ['/api/jobs', {}],
        ['/api/jobs?token=secret-token', {}],
        ['/api/cache?token=secret-token', {}],
        ['/api/leech?token=secret-token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ infoHash: 'b'.repeat(40) }),
        }],
        ['/api/cache/purge?token=secret-token', { method: 'POST' }],
        [`/dl/${id}/movie.mp4?token=wrong`, {}],
        ['/api/events?token=wrong', {}],
      ]) {
        const res = await fetch(`${base}${url}`, opts);
        assert.equal(res.status, 401, `expected 401 for ${opts.method || 'GET'} ${url}`);
        assert.match(res.headers.get('www-authenticate') || '', /^Bearer /);
      }

      // Query token works on GET/HEAD /dl.
      const getDl = await fetch(`${base}/dl/${id}/movie.mp4?token=secret-token`);
      assert.equal(getDl.status, 200);
      assert.equal(await getDl.text(), '0123456789ABCDEF');
      const headDl = await fetch(`${base}/dl/${id}/movie.mp4?token=secret-token`, { method: 'HEAD' });
      assert.equal(headDl.status, 200);
      const authDl = await fetch(`${base}/dl/${id}/movie.mp4`, { headers: authHeaders });
      assert.equal(authDl.status, 200);
      await authDl.arrayBuffer();

      // Query token works on SSE (EventSource compatibility), header works too.
      const sseController = new AbortController();
      controllers.push(sseController);
      const sseQuery = await fetch(`${base}/api/events?token=secret-token`, { signal: sseController.signal });
      assert.equal(sseQuery.status, 200);
      const chunk = Buffer.from((await sseQuery.body.getReader().read()).value).toString('utf8');
      assert.ok(chunk.includes('event: state'));

      const sseController2 = new AbortController();
      controllers.push(sseController2);
      const sseHeader = await fetch(`${base}/api/events`, {
        headers: authHeaders,
        signal: sseController2.signal,
      });
      assert.equal(sseHeader.status, 200);
      const chunk2 = Buffer.from((await sseHeader.body.getReader().read()).value).toString('utf8');
      assert.ok(chunk2.includes('event: state'));

      // Authorization header works on mutating API routes.
      const purge = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: authHeaders,
      });
      assert.equal(purge.status, 200);
    } finally {
      for (const controller of controllers) controller.abort();
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects cross-origin purge requests and allows same-origin or configured public origin', async () => {
    const tmpDir = makeTempDir('fm-m12-purge-');
    const hashA = 'c'.repeat(40);
    const idA = `${hashA}-0`;
    const hashB = 'd'.repeat(40);
    const idB = `${hashB}-0`;
    const hashC = 'e'.repeat(40);
    const idC = `${hashC}-0`;
    seedReadyEntry(tmpDir, idA, hashA, 'a.mp4');
    const cache = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cache-meta.json'), 'utf8'));
    for (const [id, hash, filename] of [[idB, hashB, 'b.mp4'], [idC, hashC, 'c.mp4']]) {
      writeSizedFile(path.join(tmpDir, id, filename), 8);
      cache.entries.push({
        id,
        infoHash: hash,
        fileIdx: 0,
        dirName: id,
        relativeFilePath: filename,
        filename,
        title: 'Sample',
        sizeBytes: 8,
        status: 'ready',
        createdAt: Date.now(),
        lastAccessedAt: Date.now(),
      });
    }
    fs.writeFileSync(path.join(tmpDir, 'cache-meta.json'), JSON.stringify(cache));

    const { app, cache: cacheMgr, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const crossOrigin = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(crossOrigin.status, 403);
      assert.match((await crossOrigin.json()).error, /Cross-origin/);

      const nullOrigin = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: { Origin: 'null' },
      });
      assert.equal(nullOrigin.status, 403);

      const badReferer = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: { Referer: 'https://evil.example/attack' },
      });
      assert.equal(badReferer.status, 403);
      assert.equal(cacheMgr.getEntry(idA) !== null, true);

      // Same-origin Origin is accepted and purges.
      const sameOrigin = await fetch(`${base}/api/cache/purge`, {
        method: 'POST',
        headers: { Origin: base },
      });
      assert.equal(sameOrigin.status, 200);
      assert.equal(cacheMgr.getEntry(idA), null);
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const tmpDir2 = makeTempDir('fm-m12-purge-public-');
    seedReadyEntry(tmpDir2, idB, hashB, 'b.mp4');
    const second = createApp({
      config: makeAppConfig(tmpDir2, { publicBaseUrl: 'https://magnets.example.com' }),
      publicDir: path.join(tmpDir2, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server: server2, base: base2 } = await listen(second.app);
    try {
      const publicOrigin = await fetch(`${base2}/api/cache/purge`, {
        method: 'POST',
        headers: { Origin: 'https://magnets.example.com' },
      });
      assert.equal(publicOrigin.status, 200);
      assert.equal(second.cache.getEntry(idB), null);
    } finally {
      server2.close();
      await second.leecher.shutdown();
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  });
});

describe('M11 host/forwarded validation and link derivation', () => {
  function fakeReq({ remoteAddress = '203.0.113.5', encrypted = false, headers = {} } = {}) {
    return { headers, socket: { remoteAddress, encrypted } };
  }

  it('validates host/proto headers and ignores forwarded headers from non-loopback clients', () => {
    assert.equal(sanitizeHostHeader('good.example:8080'), 'good.example:8080');
    assert.equal(sanitizeHostHeader('[::1]:8080'), '[::1]:8080');
    assert.equal(sanitizeHostHeader('good.example, evil.example'), 'good.example');
    for (const bad of [
      'evil.example/path',
      'user@evil.example',
      'javascript://evil.example',
      'bad host',
      'bad..host',
      'host:99999',
      '-bad.example',
      'bad-.example',
      '',
    ]) {
      assert.equal(sanitizeHostHeader(bad), '', `expected ${JSON.stringify(bad)} to be rejected`);
    }
    assert.equal(sanitizeProto('https'), 'https');
    assert.equal(sanitizeProto('HTTPS, http'), 'https');
    assert.equal(sanitizeProto('javascript'), '');
    assert.equal(sanitizeProto('http'), 'http');

    // Non-loopback client cannot spoof forwarded proto/host.
    const external = fakeReq({
      remoteAddress: '203.0.113.5',
      headers: {
        host: 'good.example:8080',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.example',
      },
    });
    assert.equal(derivePublicBaseUrl(external, ''), 'http://good.example:8080');

    // Invalid Host falls back safely.
    const badHost = fakeReq({ headers: { host: 'javascript://evil.example' } });
    assert.equal(derivePublicBaseUrl(badHost, ''), 'http://localhost');

    // Loopback reverse proxy headers are honored when valid.
    const proxy = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:8080',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'magnets.example.com',
      },
    });
    assert.equal(derivePublicBaseUrl(proxy, ''), 'https://magnets.example.com');

    // Invalid forwarded proto falls back to http even from loopback.
    const badProto = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: {
        host: 'good.example',
        'x-forwarded-proto': 'javascript',
        'x-forwarded-host': 'evil.example',
      },
    });
    assert.equal(derivePublicBaseUrl(badProto, ''), 'http://evil.example');

    // ALLOWED_HOSTS restricts what can be reflected.
    const allowedProxy = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:8080',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'magnets.example.com:443',
      },
    });
    assert.equal(
      derivePublicBaseUrl(allowedProxy, '', { allowedHosts: ['magnets.example.com'] }),
      'https://magnets.example.com:443',
    );
    assert.equal(
      derivePublicBaseUrl(badProto, '', { allowedHosts: ['magnets.example.com'] }),
      'http://magnets.example.com',
    );

    // PUBLIC_BASE_URL wins over headers and invalid configured values are ignored.
    assert.equal(derivePublicBaseUrl(proxy, 'https://public.example.com/'), 'https://public.example.com');
    assert.equal(derivePublicBaseUrl(proxy, 'javascript:alert(1)'), 'https://magnets.example.com');
  });

  it('reflects only validated headers in generated job links over HTTP', async () => {
    const tmpDir = makeTempDir('fm-m11-http-');
    const hash = 'f'.repeat(40);
    const id = `${hash}-0`;
    seedReadyEntry(tmpDir, id, hash, 'movie.mp4');
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base, port } = await listen(app);
    try {
      const poisoned = await fetch(`${base}/api/jobs`, {
        headers: {
          'X-Forwarded-Proto': 'javascript',
          'X-Forwarded-Host': 'evil.example/path',
        },
      });
      assert.equal(poisoned.status, 200);
      const poisonedBody = await poisoned.json();
      assert.ok(poisonedBody.jobs[0].directUrl.startsWith(`http://127.0.0.1:${port}/dl/`));
      assert.equal(poisonedBody.jobs[0].directUrl.includes('evil.example'), false);
      assert.equal(poisonedBody.jobs[0].directUrl.startsWith('javascript:'), false);

      const validProxy = await fetch(`${base}/api/jobs`, {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'magnets.example.com',
        },
      });
      const validBody = await validProxy.json();
      assert.ok(validBody.jobs[0].directUrl.startsWith('https://magnets.example.com/dl/'));
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('M13 security headers', () => {
  it('sets CSP, frame, permissions-policy, and HSTS only over HTTPS', async () => {
    const tmpDir = makeTempDir('fm-m13-');
    const { app, leecher } = createApp({
      config: makeAppConfig(tmpDir),
      publicDir: path.join(tmpDir, 'no-public'),
      maintenanceIntervalMs: 0,
    });
    const { server, base } = await listen(app);
    try {
      const httpRes = await fetch(`${base}/api/health`);
      assert.equal(httpRes.status, 200);
      assert.equal(httpRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(httpRes.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(httpRes.headers.get('x-frame-options'), 'DENY');
      const csp = httpRes.headers.get('content-security-policy');
      assert.ok(csp);
      for (const directive of [
        "default-src 'self'",
        "script-src 'self'",
        "connect-src 'self'",
        "img-src 'self' https: data:",
        "media-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "object-src 'none'",
        'https://fonts.googleapis.com',
        'https://fonts.gstatic.com',
      ]) {
        assert.ok(csp.includes(directive), `CSP missing ${directive}`);
      }
      const permissions = httpRes.headers.get('permissions-policy');
      assert.ok(permissions);
      assert.ok(permissions.includes('camera=()'));
      assert.ok(permissions.includes('microphone=()'));
      assert.ok(permissions.includes('geolocation=()'));
      assert.equal(httpRes.headers.get('strict-transport-security'), null);

      const httpsRes = await fetch(`${base}/api/health`, {
        headers: { 'X-Forwarded-Proto': 'https' },
      });
      assert.equal(httpsRes.status, 200);
      const hsts = httpsRes.headers.get('strict-transport-security');
      assert.ok(hsts);
      assert.ok(hsts.includes('max-age=31536000'));

      const spoofedHsts = await fetch(`${base}/api/health`, {
        headers: { 'X-Forwarded-Proto': 'https' },
        // Same loopback fetch, but check non-loopback derivation separately in unit test.
      });
      assert.ok(spoofedHsts.headers.get('strict-transport-security'));
    } finally {
      server.close();
      await leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
