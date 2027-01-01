import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  downloadHlsStream,
  parseM3u8,
  selectBestVariant,
} from '../server/hls-downloader.js';
import { createHlsSigner } from '../server/hls-proxy.js';
import { hlsJobIdFor, isHlsJobId, isValidJobId } from '../server/torrent-parser.js';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/index.js';

function makeTempDir(prefix = 'fm-hls-dl-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeFfmpeg(dir) {
  const scriptPath = path.join(dir, 'fake-ffmpeg.mjs');
  const content = `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('-version')) {
  process.stdout.write('ffmpeg version fake-1.0\\n');
  process.exit(0);
}
const outPath = args[args.length - 1];
const inputs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-i' && args[i + 1]) inputs.push(args[i + 1]);
}
// Fetch each local bridge playlist and its first segment to verify headers + rewriting
for (const u of inputs) {
  const r = await fetch(u);
  if (!r.ok) { process.stderr.write('playlist failed ' + r.status); process.exit(2); }
  const txt = await r.text();
  const segLine = txt.split(/\\r?\\n/).find((l) => l.startsWith('http://127.0.0.1:'));
  if (!segLine) { process.stderr.write('missing seg url'); process.exit(3); }
  const s = await fetch(segLine);
  if (!s.ok) { process.stderr.write('seg failed ' + s.status); process.exit(4); }
  const buf = Buffer.from(await s.arrayBuffer());
  fs.appendFileSync(outPath, buf);
}
const size = fs.statSync(outPath).size;
process.stdout.write('out_time_us=5000000\\ntotal_size=' + Math.floor(size / 2) + '\\nprogress=continue\\n');
process.stdout.write('out_time_us=10000000\\ntotal_size=' + size + '\\nprogress=end\\n');
`;
  fs.writeFileSync(scriptPath, content, { mode: 0o755 });
  return scriptPath;
}

function makeTsBuffer(fill = 0x22) {
  const buf = Buffer.alloc(376, fill);
  buf[0] = 0x47;
  buf[188] = 0x47;
  return buf;
}

async function startServer(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('hls-downloader parsing & IDs', () => {
  it('generates valid deterministic h- job IDs', () => {
    const id = hlsJobIdFor('https://cdn.example.test/range/master.css');
    assert.ok(id.startsWith('h-'));
    assert.ok(isHlsJobId(id));
    assert.ok(isValidJobId(id));
    assert.equal(id, hlsJobIdFor('https://cdn.example.test/range/master.css'));
    assert.equal(isHlsJobId('d-' + '1'.repeat(40)), false);
  });

  it('parses master playlists and selects the highest-quality variant', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=YES,URI="/range/hi.html"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=NO,URI="/range/en.png"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="audio"',
      '/range/720p.css',
      '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio"',
      '/range/1080p.css',
      '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=1920x1080,AUDIO="audio"',
      '/range/1080p_hq.css',
    ].join('\n');

    const parsed = parseM3u8(master, 'https://cdn.test/range/master.css');
    assert.equal(parsed.isMaster, true);
    assert.equal(parsed.variants.length, 3);
    assert.equal(parsed.audioTracks.length, 2);
    const best = selectBestVariant(parsed.variants);
    assert.equal(best.url, 'https://cdn.test/range/1080p_hq.css');
    assert.equal(best.bandwidth, 12000000);
  });
});

describe('downloadHlsStream', () => {
  it('concatenates muxed TS segments in pure Node when ffmpeg is unavailable', async () => {
    const tmpDir = makeTempDir();
    const seg1 = makeTsBuffer(0x11);
    const seg2 = makeTsBuffer(0x33);
    const seenReferer = [];

    const fetchImpl = async (url, opts = {}) => {
      seenReferer.push(opts.headers?.Referer || '');
      if (String(url).endsWith('/master.m3u8')) {
        return new Response([
          '#EXTM3U',
          '#EXT-X-TARGETDURATION:6',
          '#EXTINF:5.0,',
          '/seg1.ts',
          '#EXTINF:5.0,',
          '/seg2.ts',
        ].join('\n'), { status: 200 });
      }
      if (String(url).endsWith('/seg1.ts')) return new Response(seg1, { status: 200 });
      if (String(url).endsWith('/seg2.ts')) return new Response(seg2, { status: 200 });
      return new Response('missing', { status: 404 });
    };

    try {
      const partPath = path.join(tmpDir, 'out.part');
      const progressEvents = [];
      const res = await downloadHlsStream({
        sourceUrl: 'https://cdn.test/master.m3u8',
        headers: { Referer: 'https://hdplay4u.test/' },
        partPath,
        fetchImpl,
        ffmpegPath: path.join(tmpDir, 'no-such-ffmpeg'),
        onProgress: (ev) => progressEvents.push(ev),
      });
      assert.equal(res.extension, '.ts');
      assert.equal(res.bytes, seg1.length + seg2.length);
      assert.equal(res.totalDurationSec, 10);
      assert.deepEqual(fs.readFileSync(partPath), Buffer.concat([seg1, seg2]));
      assert.ok(seenReferer.every((r) => r === 'https://hdplay4u.test/'));
      assert.equal(progressEvents.length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects demuxed HLS cleanly when ffmpeg is not installed', async () => {
    const tmpDir = makeTempDir();
    const fetchImpl = async (url) => {
      if (String(url).endsWith('/master.css')) {
        return new Response([
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="/audio.html"',
          '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="a"',
          '/video.css',
        ].join('\n'), { status: 200 });
      }
      return new Response('#EXTM3U\n#EXTINF:5,\n/seg.png\n', { status: 200 });
    };
    try {
      await assert.rejects(
        () => downloadHlsStream({
          sourceUrl: 'https://cdn.test/master.css',
          partPath: path.join(tmpDir, 'out.part'),
          fetchImpl,
          ffmpegPath: path.join(tmpDir, 'no-such-ffmpeg'),
        }),
        /requires ffmpeg/i,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('remuxes demuxed HLS via ffmpeg and loopback bridge into MP4 with progress', async () => {
    const tmpDir = makeTempDir();
    const fakeFfmpeg = makeFakeFfmpeg(tmpDir);
    const vSeg = makeTsBuffer(0x44);
    const aSeg = makeTsBuffer(0x55);
    const seenHeaders = new Map();
    let variantFetches = 0;

    const fetchImpl = async (url, opts = {}) => {
      const target = String(url);
      seenHeaders.set(target, opts.headers || {});
      if (target === 'https://cdn.test/range/1080p.js') variantFetches += 1;
      if (target === 'https://cdn.test/range/master.css') {
        return new Response([
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Hindi",LANGUAGE="hi",DEFAULT=YES,URI="/range/hi.html"',
          '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio"',
          '/range/1080p.js',
        ].join('\n'), { status: 200, headers: { 'Content-Type': 'text/css' } });
      }
      if (target === 'https://cdn.test/range/1080p.js') {
        return new Response('#EXTM3U\n#EXTINF:10,\n/range/v0.png\n', { status: 200 });
      }
      if (target === 'https://cdn.test/range/hi.html') {
        return new Response('#EXTM3U\n#EXTINF:10,\n/range/a0.jpg\n', { status: 200 });
      }
      if (target === 'https://cdn.test/range/v0.png') return new Response(vSeg, { status: 200 });
      if (target === 'https://cdn.test/range/a0.jpg') return new Response(aSeg, { status: 200 });
      return new Response('not found', { status: 404 });
    };

    try {
      const partPath = path.join(tmpDir, 'out.part');
      const progress = [];
      const res = await downloadHlsStream({
        sourceUrl: 'https://cdn.test/range/master.css',
        headers: { Referer: 'https://hdplay4u.test/', Origin: 'https://hdplay4u.test' },
        partPath,
        fetchImpl,
        ffmpegPath: fakeFfmpeg,
        onProgress: (ev) => progress.push(ev),
      });
      assert.equal(res.extension, '.mp4');
      assert.equal(res.bytes, vSeg.length + aSeg.length);
      assert.deepEqual(fs.readFileSync(partPath), Buffer.concat([vSeg, aSeg]));
      assert.equal(seenHeaders.get('https://cdn.test/range/v0.png').Referer, 'https://hdplay4u.test/');
      assert.equal(seenHeaders.get('https://cdn.test/range/a0.jpg').Origin, 'https://hdplay4u.test');
      assert.equal(variantFetches, 1, 'bridge must serve preloaded variant playlist without refetching');
      assert.ok(progress.length >= 1);
      assert.ok(progress.at(-1).progress > 0.5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/leech HLS integration & persistence', () => {
  it('leeches signed HLS URLs into cache, serves Range /dl requests, and persists across restart', async () => {
    const tmpDir = makeTempDir();
    const fakeFfmpeg = makeFakeFfmpeg(tmpDir);
    const vSeg = makeTsBuffer(0x66);
    const aSeg = makeTsBuffer(0x77);
    const masterUrl = 'https://cdn.test/range/movie.css';

    const fetchImpl = async (url) => {
      const target = String(url);
      if (target === masterUrl) {
        return new Response([
          '#EXTM3U',
          '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="/range/en.html"',
          '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="audio"',
          '/range/1080p.js',
        ].join('\n'), { status: 200 });
      }
      if (target === 'https://cdn.test/range/1080p.js') {
        return new Response('#EXTM3U\n#EXTINF:10,\n/range/v0.png\n', { status: 200 });
      }
      if (target === 'https://cdn.test/range/en.html') {
        return new Response('#EXTM3U\n#EXTINF:10,\n/range/a0.jpg\n', { status: 200 });
      }
      if (target === 'https://cdn.test/range/v0.png') return new Response(vSeg, { status: 200 });
      if (target === 'https://cdn.test/range/a0.jpg') return new Response(aSeg, { status: 200 });
      return new Response('missing', { status: 404 });
    };

    const config = loadConfig({
      CACHE_DIR: tmpDir,
      HOST: '127.0.0.1',
      ACCESS_TOKEN: 'hls-leech-secret',
      FFMPEG_PATH: fakeFfmpeg,
    }, { skipDotEnv: true });

    const { app, leecher, sseHub } = createApp({ config, fetchImpl, maintenanceIntervalMs: 0 });
    const { server, baseUrl } = await startServer(app);
    const authHeaders = {
      Authorization: `Bearer ${config.accessToken}`,
      'Content-Type': 'application/json',
    };
    let jobId;

    try {
      const signed = createHlsSigner(config.accessToken).sign({
        url: masterUrl,
        referer: 'https://hdplay4u.test/',
        origin: 'https://hdplay4u.test',
      });
      const postRes = await fetch(`${baseUrl}/api/leech`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          url: `${baseUrl}/hls/master.m3u8?t=${encodeURIComponent(signed)}`,
          title: 'HLS Test Movie',
          imdbId: 'tt21357150',
          type: 'movie',
        }),
      });
      assert.equal(postRes.status, 202);
      const { job } = await postRes.json();
      assert.equal(job.kind, 'hls');
      assert.ok(isHlsJobId(job.id));
      jobId = job.id;

      // Wait for completion
      let current = job;
      for (let i = 0; i < 40 && current.status !== 'ready' && current.status !== 'error'; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        const jr = await fetch(`${baseUrl}/api/jobs/${job.id}`, { headers: authHeaders });
        current = (await jr.json()).job;
      }
      assert.equal(current.status, 'ready');
      assert.match(current.filename, /\.mp4$/);
      assert.equal(current.downloadedBytes, vSeg.length + aSeg.length);

      // Serve via /dl with Range
      const dlRes = await fetch(current.directUrl, {
        headers: {
          Authorization: `Bearer ${config.accessToken}`,
          Range: 'bytes=0-187',
        },
      });
      assert.equal(dlRes.status, 206);
      const chunk = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(chunk.length, 188);
      assert.equal(chunk[0], 0x47);
    } finally {
      sseHub.closeAll();
      await leecher.shutdown();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
    }

    // Verify persistence across restart
    const restarted = createApp({ config, fetchImpl, maintenanceIntervalMs: 0 });
    try {
      const restored = restarted.leecher.getJob(jobId);
      assert.ok(restored);
      assert.equal(restored.kind, 'hls');
      assert.equal(restored.status, 'ready');
      assert.equal(restored.downloadedBytes, vSeg.length + aSeg.length);
    } finally {
      restarted.sseHub.closeAll();
      await restarted.leecher.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
