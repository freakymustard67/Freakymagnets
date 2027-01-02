import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('vendors hls.js 1.7.5 with license and no runtime CDN', () => {
  const dist = read('public/vendor/hls.min.js');
  assert.ok(dist.length > 600_000, 'expected full hls.min.js build');
  assert.match(dist, /1\.7\.5/);
  assert.match(read('public/vendor/hls.LICENSE.txt'), /Apache License/);
  assert.match(read('public/vendor/README.md'), /hls\.js@1\.7\.5/);
  const html = read('public/index.html');
  assert.doesNotMatch(html, /cdn\.jsdelivr|unpkg\.com|cdnjs/);
  assert.doesNotMatch(html, /<script[^>]+vendor\/hls\.min\.js/);
});

test('custom player module is wired into the SPA and loads hls.js lazily', () => {
  const player = read('public/player.js');
  assert.match(player, /HLS_SCRIPT_PATH = '\/vendor\/hls\.min\.js'/);
  assert.match(player, /export function canPlayHlsStreams/);
  assert.match(player, /export function createPlayer/);
  assert.match(read('public/app.js'), /from '\.\/player\.js(?:\?v=[^']+)?'/);
  const html = read('public/index.html');
  assert.match(html, /href="\/player\.css/);
  assert.match(html, /<video id="playerVideo" class="player-video" playsinline preload="metadata"><\/video>/);
});
