import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_HDPLAY4U_SALT,
  decryptSealPayload,
  deriveSealKey,
  extractJsonObjectAt,
  extractPatchedUrls,
  fetchHdplay4uStreams,
  parseImdbRequest,
  solvePowNonce,
  unsealHtml,
} from '../server/hdplay4u.js';
import { createHlsSigner, registerHlsProxyRoutes, rewriteM3u8 } from '../server/hls-proxy.js';
import express from 'express';
import { buildProviders, mergeProviderStreams } from '../server/providers.js';
import { UpstreamClient } from '../server/upstream.js';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/index.js';

function encryptPatches(patches, { s = 'abcdef0123456789', nonce = 42, salt = DEFAULT_HDPLAY4U_SALT } = {}) {
  const c = crypto.createHash('sha256').update(s + nonce).digest('hex');
  const key = deriveSealKey(s, nonce, salt);
  const plain = Buffer.from(JSON.stringify(patches), 'utf8');
  const out = Buffer.alloc(plain.length);
  const blockInput = Buffer.alloc(36);
  key.copy(blockInput, 0);
  for (let offset = 0; offset < plain.length; offset += 32) {
    blockInput.writeUInt32BE(Math.floor(offset / 32), 32);
    const ks = crypto.createHash('sha256').update(blockInput).digest();
    const end = Math.min(32, plain.length - offset);
    for (let j = 0; j < end; j += 1) {
      out[offset + j] = plain[offset + j] ^ ks[j];
    }
  }
  return { v: 1, s, c, m: Math.max(1000, nonce + 100), b: out.toString('base64') };
}

function makeWatchHtml({ playData, seal }) {
  const merged = { ...playData, k: seal };
  return `<!doctype html><html><body><script>\nwindow.__PA_PLAY__ = ${JSON.stringify(merged)};\nwindow.__PA_SITE__ = "HDPlay4u";\n</script></body></html>`;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fm-hdplay4u-'));
}

async function startServer(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('hdplay4u unseal', () => {
  it('maps IMDb movie and series IDs and rejects unsupported IDs', () => {
    const movie = parseImdbRequest('movie', 'tt21357150', 'https://hdplay4u.net/');
    assert.deepEqual(movie, {
      type: 'movie',
      imdbId: 'tt21357150',
      season: null,
      episode: null,
      pageUrl: 'https://hdplay4u.net/watch/tt21357150',
    });

    const ep = parseImdbRequest('series', 'tt0903747:1:5', 'https://hdplay4u.net');
    assert.equal(ep.pageUrl, 'https://hdplay4u.net/series/tt0903747/s-01/ep-05');
    assert.equal(ep.season, 1);
    assert.equal(ep.episode, 5);

    const s10 = parseImdbRequest('series', 'tt0903747:10:12');
    assert.equal(s10.pageUrl, 'https://hdplay4u.net/series/tt0903747/s-10/ep-12');

    assert.equal(parseImdbRequest('movie', 'tmdb:603'), null);
    assert.equal(parseImdbRequest('series', 'tt0903747'), null);
    assert.equal(parseImdbRequest('series', 'tt0903747:1:0'), null);
    assert.equal(parseImdbRequest('anime', 'tt0903747'), null);
  });

  it('extracts balanced JSON objects ignoring braces inside strings', () => {
    const text = 'prefix {"a":"}not-end{","nested":{"x":"escaped\\"}"}} trailing';
    const raw = extractJsonObjectAt(text, 0);
    assert.deepEqual(JSON.parse(raw), { a: '}not-end{', nested: { x: 'escaped"}' } });
    assert.equal(extractJsonObjectAt('no braces', 0), null);
  });

  it('solves PoW, derives key, and decrypts patch list round-trip', () => {
    const patches = [
      [['p', 'streams', 0, 'm3u8_url'], 'https://cdn.stream.test/range/master.css'],
      [['p', 'item', 'video_url'], 'https://cdn.stream.test/range/master.css'],
      [['p', 'rv'], ['https://alt1.stream.test', 'http://127.0.0.1/bad']],
    ];
    const seal = encryptPatches(patches, { s: '0011223344556677', nonce: 137 });
    const nonce = solvePowNonce(seal.s, seal.c, seal.m);
    assert.equal(nonce, 137);
    assert.equal(solvePowNonce(seal.s, seal.c, 10), null);
    assert.equal(solvePowNonce(seal.s, 'not-hex', 100), null);

    const key = deriveSealKey(seal.s, nonce);
    const decrypted = JSON.parse(decryptSealPayload(key, seal.b).toString('utf8'));
    assert.deepEqual(decrypted, patches);

    const extracted = extractPatchedUrls(decrypted);
    assert.equal(extracted.streamUrls.get(0), 'https://cdn.stream.test/range/master.css');
    assert.equal(extracted.itemVideoUrl, 'https://cdn.stream.test/range/master.css');
    assert.deepEqual(extracted.fallbackOrigins, ['https://alt1.stream.test']);

    const html = makeWatchHtml({
      playData: {
        item: { title: 'Test Movie', print_name: 'WEB-DL', languages: [{ name: 'English' }, { name: 'Hindi' }] },
        streams: [{ qualities: [{ slug: '720p' }, { slug: '1080p' }] }],
      },
      seal,
    });
    const unsealed = unsealHtml(html);
    assert.equal(unsealed.streamUrls.get(0), 'https://cdn.stream.test/range/master.css');
  });

  it('fetches and normalizes movie and series streams, returns [] on 404, throws on bad salt', async () => {
    const patches = [
      [['p', 'streams', 0, 'm3u8_url'], 'https://cdn.media.test/range/abc.png'],
      [['p', 'rv'], ['https://rv.media.test']],
    ];
    const seal = encryptPatches(patches, { nonce: 19 });
    const html = makeWatchHtml({
      playData: {
        item: { title: 'Example Movie', print_name: 'TeleSync' },
        streams: [
          {
            qualities: [{ slug: '720p' }, { slug: '1080p' }],
            languages: [{ name: 'English' }, { name: 'Tamil' }],
            print_name: 'TeleSync',
            has_imax: false,
          },
        ],
      },
      seal,
    });
    const signer = createHlsSigner('test-secret');

    const requested = [];
    const fetchImpl = async (url) => {
      requested.push(String(url));
      if (String(url).endsWith('/tt9999999')) return new Response('not found', { status: 404 });
      if (String(url).endsWith('/tt0000000')) {
        return new Response('<html><body>no seal</body></html>', { status: 200 });
      }
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    };

    const streams = await fetchHdplay4uStreams({
      type: 'movie',
      id: 'tt21357150',
      baseUrl: 'https://hdplay4u.test',
      fetchImpl,
      signer,
    });
    assert.equal(streams.length, 1);
    assert.equal(streams[0].kind, 'hls');
    assert.equal(streams[0].isHls, true);
    assert.equal(streams[0].provider, 'HDPlay4u');
    assert.equal(streams[0].providerId, 'hdplay4u');
    assert.equal(streams[0].quality, '1080p');
    assert.equal(streams[0].sourceUrl, 'https://cdn.media.test/range/abc.png');
    assert.ok(streams[0].proxyUrl.startsWith('/hls/master.m3u8?t='));
    assert.deepEqual(streams[0].languages, ['English', 'Tamil']);
    assert.equal(streams[0].headers.Referer, 'https://hdplay4u.test/');

    assert.deepEqual(
      await fetchHdplay4uStreams({ type: 'movie', id: 'tt9999999', baseUrl: 'https://hdplay4u.test', fetchImpl }),
      [],
    );
    assert.deepEqual(
      await fetchHdplay4uStreams({ type: 'movie', id: 'tt0000000', baseUrl: 'https://hdplay4u.test', fetchImpl }),
      [],
    );
    assert.deepEqual(
      await fetchHdplay4uStreams({ type: 'movie', id: 'tmdb:123', baseUrl: 'https://hdplay4u.test', fetchImpl }),
      [],
    );

    const epStreams = await fetchHdplay4uStreams({
      type: 'series',
      id: 'tt0903747:1:2',
      baseUrl: 'https://hdplay4u.test',
      fetchImpl,
      signer,
    });
    assert.equal(epStreams.length, 1);
    assert.ok(requested.includes('https://hdplay4u.test/series/tt0903747/s-01/ep-02'));

    await assert.rejects(
      () => fetchHdplay4uStreams({
        type: 'movie',
        id: 'tt21357150',
        baseUrl: 'https://hdplay4u.test',
        salt: 'wrong-salt',
        fetchImpl,
      }),
      /salt may have rotated|invalid JSON/i,
    );
  });
});

describe('hls proxy', () => {
  it('signs and verifies safe URLs and rejects tampered/unsafe tokens', () => {
    const signer = createHlsSigner('secret-key');
    const tok = signer.sign({
      url: 'https://cdn.example.test/range/master.css',
      referer: 'https://hdplay4u.test/',
      origin: 'https://hdplay4u.test',
    });
    const verified = signer.verify(tok);
    assert.deepEqual(verified, {
      url: 'https://cdn.example.test/range/master.css',
      referer: 'https://hdplay4u.test/',
      origin: 'https://hdplay4u.test',
    });
    assert.equal(signer.verify(`${tok}x`), null);
    assert.equal(signer.verify('invalid'), null);
    assert.throws(() => signer.sign({ url: 'http://127.0.0.1/secret' }));
    assert.throws(() => signer.sign({ url: 'file:///etc/passwd' }));
  });

  it('rewrites master and media playlist URIs through /hls/proxy', () => {
    const signer = createHlsSigner('secret-key');
    const master = [
      '#EXTM3U',
      '#EXT-X-VERSION:6',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Hindi",URI="/range/audio.png"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720',
      '/range/720p.html',
      'https://other.cdn.test/range/1080p.css',
    ].join('\n');

    const rewritten = rewriteM3u8(master, 'https://cdn.example.test/range/master.css', {
      signer,
      referer: 'https://hdplay4u.test/',
      origin: 'https://hdplay4u.test',
    });
    const lines = rewritten.split('\n');
    assert.ok(lines[2].includes('URI="/hls/proxy?t='));
    assert.ok(lines[4].startsWith('/hls/proxy?t='));
    assert.ok(lines[5].startsWith('/hls/proxy?t='));

    const audioTok = decodeURIComponent(/URI="\/hls\/proxy\?t=([^"]+)"/.exec(lines[2])[1]);
    assert.equal(signer.verify(audioTok).url, 'https://cdn.example.test/range/audio.png');
    assert.equal(signer.verify(audioTok).referer, 'https://hdplay4u.test/');

    const varTok = decodeURIComponent(lines[4].split('?t=')[1]);
    assert.equal(signer.verify(varTok).url, 'https://cdn.example.test/range/720p.html');
  });

  it('adds an AAC audio codec to AUDIO stream-inf lines whose CODECS lack one', () => {
    const signer = createHlsSigner('secret-key');
    const master = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a",CODECS="avc1.640029"',
      'video.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1200,AUDIO="a",CODECS="avc1.640029,mp4a.40.2"',
      'video2.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1400,AUDIO="a",CODECS="avc1.640029,ac-3"',
      'video3.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=1600,CODECS="avc1.640029"',
      'video4.m3u8',
    ].join('\n');

    const lines = rewriteM3u8(master, 'https://cdn.example.test/range/master.m3u8', { signer }).split('\n');
    assert.match(lines[1], /CODECS="avc1\.640029,mp4a\.40\.2"/);
    assert.match(lines[3], /CODECS="avc1\.640029,mp4a\.40\.2"/);
    assert.equal((lines[3].match(/mp4a\.40\.2/g) || []).length, 1);
    assert.match(lines[5], /CODECS="avc1\.640029,ac-3"/);
    assert.match(lines[7], /CODECS="avc1\.640029"/);
    assert.doesNotMatch(lines[7], /mp4a/);
  });

  it('serves rewritten HLS manifests, MPEG-TS segments with proper MIME, and blocks anti-hotlink redirects', async () => {
    const tmpDir = makeTempDir();
    const tsPayload = Buffer.alloc(376, 0x11);
    tsPayload[0] = 0x47;
    tsPayload[188] = 0x47;

    const seenHeaders = new Map();
    const fetchImpl = async (url, opts = {}) => {
      const target = String(url);
      seenHeaders.set(target, opts.headers || {});

      if (target === 'https://hdplay4u.test/watch/tt21357150') {
        const seal = encryptPatches([
          [['p', 'streams', 0, 'm3u8_url'], 'https://cdn.hls.test/range/master.css'],
        ], { nonce: 7 });
        return new Response(makeWatchHtml({
          playData: {
            item: { title: 'Proxy Test Movie' },
            streams: [{ qualities: [{ slug: '1080p' }], languages: [{ name: 'English' }] }],
          },
          seal,
        }), { status: 200 });
      }
      if (target === 'https://cdn.hls.test/range/master.css') {
        if (!opts.headers?.Referer) {
          return new Response('', { status: 302, headers: { Location: 'https://www.google.com/' } });
        }
        return new Response([
          '#EXTM3U',
          '#EXT-X-STREAM-INF:BANDWIDTH=2000,RESOLUTION=1920x1080',
          '/range/variant.html',
        ].join('\n'), { status: 200, headers: { 'Content-Type': 'text/css; charset=utf-8' } });
      }
      if (target === 'https://cdn.hls.test/range/variant.html') {
        return new Response([
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:6',
          '#EXTINF:6.0,',
          '/range/seg0.png',
        ].join('\n'), { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      if (target === 'https://cdn.hls.test/range/seg0.png') {
        return new Response(tsPayload, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': String(tsPayload.length) },
        });
      }
      if (target === 'https://cdn.hls.test/range/trap.png') {
        return new Response('', { status: 302, headers: { Location: 'https://www.google.com/' } });
      }
      return new Response(JSON.stringify({ streams: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const config = loadConfig({
      CACHE_DIR: tmpDir,
      HOST: '127.0.0.1',
      TORRENTIO_BASE_URL: 'https://torrentio.test',
      COMET_BASE_URL: 'https://comet.test',
      HDHUB_BASE_URL: 'https://hdhub.test',
      DESIFLIX_BASE_URL: 'https://desiflix.test',
      HDPLAY4U_BASE_URL: 'https://hdplay4u.test',
      ACCESS_TOKEN: 'hls-test-secret',
    }, { skipDotEnv: true });

    const { app, leecher, sseHub } = createApp({ config, fetchImpl, maintenanceIntervalMs: 0 });
    const { server, baseUrl } = await startServer(app);
    try {
      // Stremio addon returns proxied HLS URL directly (not wrapped in /stremio/play)
      const stremioRes = await fetch(`${baseUrl}/stremio/${config.accessToken}/stream/movie/tt21357150.json`);
      assert.equal(stremioRes.status, 200);
      const stremioBody = await stremioRes.json();
      assert.equal(stremioBody.streams.length, 1);
      assert.ok(stremioBody.streams[0].url.startsWith(`${baseUrl}/hls/master.m3u8?t=`));
      assert.equal(stremioBody.streams[0].name, 'Freakymagnets · HDPlay4u');

      // Fetch master playlist via proxy -> rewritten + application/vnd.apple.mpegurl
      const masterRes = await fetch(stremioBody.streams[0].url);
      assert.equal(masterRes.status, 200);
      assert.match(masterRes.headers.get('content-type') || '', /application\/vnd\.apple\.mpegurl/);
      const masterText = await masterRes.text();
      assert.equal(seenHeaders.get('https://cdn.hls.test/range/master.css').Referer, 'https://hdplay4u.test/');
      const variantHref = masterText.split('\n').find((l) => l.startsWith('/hls/proxy?t='));
      assert.ok(variantHref);

      // Fetch variant playlist via proxy -> rewritten segment
      const variantRes = await fetch(`${baseUrl}${variantHref}`);
      assert.equal(variantRes.status, 200);
      assert.match(variantRes.headers.get('content-type') || '', /application\/vnd\.apple\.mpegurl/);
      const variantText = await variantRes.text();
      const segHref = variantText.split('\n').find((l) => l.startsWith('/hls/proxy?t='));
      assert.ok(segHref);

      // Fetch disguised MPEG-TS segment -> sniffed video/mp2t
      const segRes = await fetch(`${baseUrl}${segHref}`);
      assert.equal(segRes.status, 200);
      assert.equal(segRes.headers.get('content-type'), 'video/mp2t');
      const segBuf = Buffer.from(await segRes.arrayBuffer());
      assert.deepEqual(segBuf, tsPayload);

      // Invalid token rejected
      const badRes = await fetch(`${baseUrl}/hls/proxy?t=invalid.token`);
      assert.equal(badRes.status, 403);

      // HEAD on master returns m3u8 mime
      const headRes = await fetch(stremioBody.streams[0].url, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.match(headRes.headers.get('content-type') || '', /application\/vnd\.apple\.mpegurl/);

      // Anti-hotlink redirect to google.com returns 502 instead of serving HTML
      const trapTok = createHlsSigner(config.accessToken).sign({
        url: 'https://cdn.hls.test/range/trap.png',
        referer: 'https://hdplay4u.test/',
        origin: 'https://hdplay4u.test',
      });
      const trapRes = await fetch(`${baseUrl}/hls/proxy?t=${encodeURIComponent(trapTok)}`);
      assert.equal(trapRes.status, 502);
      const trapBody = await trapRes.json();
      assert.match(trapBody.error, /anti-hotlink/i);
    } finally {
      sseHub.closeAll();
      await leecher.shutdown();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('HLS proxy content sniffing', () => {
  function chunkedResponse(payload, chunkSize, headers = {}) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    const pieces = [];
    for (let offset = 0; offset < buf.length; offset += chunkSize) {
      pieces.push(new Uint8Array(buf.subarray(offset, offset + chunkSize)));
    }
    const stream = new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(piece);
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers });
  }

  async function withProxy(fetchImpl, run) {
    const signer = createHlsSigner('sniff-secret');
    const app = express();
    registerHlsProxyRoutes(app, { signer, fetchImpl });
    const { server, baseUrl } = await startServer(app);
    try {
      await run({ signer, baseUrl });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it('detects WebVTT served in tiny initial chunks as text/vtt', async () => {
    const vtt = 'WEBVTT\n\n00:00.000 --> 00:01.000\nHello world\n';
    const target = 'https://cdn.test/subs/en.vtt';
    await withProxy(
      async (url) => {
        assert.equal(String(url), target);
        return chunkedResponse(vtt, 3, { 'Content-Type': 'application/octet-stream' });
      },
      async ({ signer, baseUrl }) => {
        const token = signer.sign({ url: target });
        const res = await fetch(`${baseUrl}/hls/proxy?t=${encodeURIComponent(token)}`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/vtt; charset=utf-8');
        assert.equal(await res.text(), vtt);
      },
    );
  });

  it('detects and rewrites playlists whose initial chunk is shorter than 7 bytes', async () => {
    const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\n/seg0.ts\n';
    const target = 'https://cdn.test/hls/media.m3u8';
    await withProxy(
      async (url) => {
        assert.equal(String(url), target);
        return chunkedResponse(playlist, 4, { 'Content-Type': 'application/octet-stream' });
      },
      async ({ signer, baseUrl }) => {
        const token = signer.sign({ url: target });
        const res = await fetch(`${baseUrl}/hls/proxy?t=${encodeURIComponent(token)}`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') || '', /application\/vnd\.apple\.mpegurl/);
        const body = await res.text();
        assert.ok(body.includes('/hls/proxy?t='));
      },
    );
  });
});

describe('providers + UpstreamClient with HDPlay4u', () => {
  it('configures HDPlay4u by default and allows disabling via env', () => {
    const enabled = loadConfig({ CACHE_DIR: path.join(os.tmpdir(), 'fm-hdp-cfg') }, { skipDotEnv: true });
    assert.equal(enabled.hdplay4uBaseUrl, 'https://hdplay4u.net');
    assert.equal(enabled.hdplay4uSalt, DEFAULT_HDPLAY4U_SALT);

    const disabledFlag = loadConfig({
      CACHE_DIR: path.join(os.tmpdir(), 'fm-hdp-cfg'),
      HDPLAY4U_ENABLED: '0',
    }, { skipDotEnv: true });
    assert.equal(disabledFlag.hdplay4uBaseUrl, '');

    const disabledUrl = loadConfig({
      CACHE_DIR: path.join(os.tmpdir(), 'fm-hdp-cfg'),
      HDPLAY4U_BASE_URL: 'off',
    }, { skipDotEnv: true });
    assert.equal(disabledUrl.hdplay4uBaseUrl, '');

    const providers = buildProviders({
      torrentioBaseUrl: 'https://torrentio.test',
      hdplay4uBaseUrl: 'https://hdplay4u.test',
    });
    assert.deepEqual(providers.map((p) => p.id), ['torrentio', 'hdplay4u']);
    assert.equal(providers[1].kind, 'hdplay4u');

    const deduped = mergeProviderStreams([
      { provider: { id: 'hdplay4u' }, streams: [{ kind: 'hls', sourceUrl: 'https://x.test/a.m3u8' }] },
      { provider: { id: 'hdplay4u' }, streams: [{ kind: 'hls', sourceUrl: 'https://x.test/a.m3u8' }] },
    ]);
    assert.equal(deduped.length, 1);
  });

  it('runs HDPlay4u in parallel with Torrentio and tolerates failures', async () => {
    const seal = encryptPatches([
      [['p', 'streams', 0, 'm3u8_url'], 'https://cdn.hdp.test/range/m.css'],
    ], { nonce: 5 });
    const html = makeWatchHtml({
      playData: { item: { title: 'The Matrix' }, streams: [{ qualities: [{ slug: '1080p' }] }] },
      seal,
    });
    const fetchImpl = async (url) => {
      if (String(url).startsWith('https://torrentio.test/')) {
        return new Response(JSON.stringify({
          streams: [{ name: 'Torrentio\n4K', title: 'Matrix.2160p.mkv\n👤 50 💾 12 GB', infoHash: '1'.repeat(40), fileIdx: 0 }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (String(url).startsWith('https://hdplay4u.test/')) {
        return new Response(html, { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const client = new UpstreamClient({
      cinemetaBaseUrl: 'https://cinemeta.test',
      torrentioBaseUrl: 'https://torrentio.test',
      hdplay4uBaseUrl: 'https://hdplay4u.test',
      hlsSigner: createHlsSigner('unit'),
      fetchImpl,
    });
    const res = await client.fetchStreams({ type: 'movie', id: 'tt0133093' });
    assert.equal(res.source, 'merged');
    assert.equal(res.count, 2);
    assert.ok(res.providers.every((p) => p.ok));
    assert.equal(res.streams[0].providerId, 'torrentio');
    assert.equal(res.streams[1].providerId, 'hdplay4u');
    assert.equal(res.streams[1].kind, 'hls');
  });
});
