# Vendored third-party assets

## hls.js 1.7.5

- Source: npm package `hls.js@1.7.5`, file `dist/hls.min.js` (unmodified).
- License: Apache-2.0 — see [hls.LICENSE.txt](hls.LICENSE.txt).
- Loaded on demand by `public/player.js` only when an HLS stream starts (`<script src="/vendor/hls.min.js">`), so the main SPA stays light until HLS playback is requested.
- Do not edit `hls.min.js` by hand; replace it with a newer pinned dist file and update this note.
