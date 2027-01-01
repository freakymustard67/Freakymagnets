# Freakymagnets Backend

Self-hosted ESM Node.js (v24+) backend that turns Cinemeta / Torrentio / Comet streams or raw magnet links into direct HTTP streaming & download URLs with an LRU-managed disk cache.

## Requirements

- Node.js `>= 24.0.0`
- npm

## Setup

```bash
npm install
cp .env.example .env # optional
npm start
```

Run tests:

```bash
npm test
```

## Configuration

All settings are loaded from environment variables (and `.env` if present via Node's built-in `process.loadEnvFile`):

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port |
| `HOST` | `127.0.0.1` | HTTP bind host; non-loopback binds require `ACCESS_TOKEN` (auto-generated and printed when unset) |
| `PUBLIC_BASE_URL` | _(derived)_ | Optional override for generated `directUrl` / `downloadUrl` (validated `http(s)` URL) |
| `ALLOWED_HOSTS` | _(empty)_ | Optional comma-separated allowed host[:port] values for generated links |
| `ACCESS_TOKEN` | _(empty)_ | Bearer auth for `/api/*` (except `/api/health`) and `/dl/*`; `?token=` is accepted only on `GET`/`HEAD` `/dl/*` and `/api/events` (SSE) |
| `CACHE_DIR` | `./data/cache` | Absolute or relative cache directory |
| `CACHE_CAP_GB` / `CACHE_CAP_BYTES` | _(auto)_ | Explicit cache cap; clamped to `<= max(2 GiB, free - 4 GiB)` unless `CACHE_CAP_FORCE=1` |
| `CACHE_CAP_FORCE` | `0` | Bypass free-disk clamp on explicit cap |
| `MIN_FREE_DISK_BYTES` | `min(5 GiB, 10% total)` | Minimum free disk space maintained during LRU eviction |
| `TORRENTIO_BASE_URL` | `https://torrentio.strem.fun` | Primary stream provider |
| `TORRENTIO_CONFIG` | _(empty)_ | Optional Torrentio config path segment (e.g. `sort=seeders`) |
| `COMET_BASE_URL` | `https://comet.elfhosted.com` | Fallback stream provider |
| `CINEMETA_BASE_URL` | `https://v3-cinemeta.strem.io` | Catalog & metadata provider |
| `WEBTORRENT_MAX_CONNS` | `80` | Max peer connections |
| `WEBTORRENT_DOWNLOAD_LIMIT` | `-1` | Download limit in bytes/sec (`-1` = unlimited) |
| `WEBTORRENT_UPLOAD_LIMIT` | `-1` | Upload limit in bytes/sec (`-1` = unlimited) |
| `METADATA_TIMEOUT_MS` | `90000` | Wall-clock timeout waiting for torrent metadata |
| `STALL_TIMEOUT_MS` | `120000` | Fail downloading jobs with no progress for this long |
| `MAX_CONCURRENT_JOBS` | `4` | Max concurrent resolving/downloading jobs |
| `MAX_JOB_BYTES` | `0` | Optional per-job size limit in bytes (`0` = cache cap only) |
| `TRACKER_ALLOWLIST` | _(empty)_ | Optional comma-separated tracker URLs/hosts; private/loopback trackers are always rejected |
| `MAX_SSE_CLIENTS` | `16` | Max concurrent SSE clients (shared snapshot timer) |
| `MAX_CONCURRENT_STREAMS` / `MAX_STREAMS_PER_IP` | `16` / `4` | Concurrent `/dl` stream caps |
| `STREAM_IDLE_TIMEOUT_MS` | `120000` | Destroy idle `/dl` streams (`0` disables) |
| `RATE_LIMIT_LEECH_PER_MIN` / `RATE_LIMIT_API_PER_MIN` / `RATE_LIMIT_DL_PER_MIN` / `RATE_LIMIT_SSE_PER_MIN` / `RATE_LIMIT_HEALTH_PER_MIN` | `30` / `240` / `600` / `30` / `240` | Per-IP token-bucket rate limits (`0` disables a bucket) |

Auto cache cap formula: `min(50 GiB, max(2 GiB, freeDiskBytes + existingCacheBytes - 12 GiB))`.

Auth contract: send `Authorization: Bearer <ACCESS_TOKEN>` for API calls (including `POST`/`DELETE` and SSE). Media players that cannot set headers may use `?token=<ACCESS_TOKEN>` on `GET`/`HEAD` `/dl/*`; SSE clients may use either header or `?token=`. Mutating routes ignore query-string tokens. `POST /api/cache/purge` rejects cross-origin `Origin`/`Referer` values. Security headers include CSP, `X-Frame-Options: DENY`, `Permissions-Policy`, and HSTS over HTTPS.

## API Endpoints

- `GET /api/health` → `{ ok, authRequired, uptimeSeconds, jobsCount }` (public, cheap)
- `GET /api/catalog/:type/:catalogId?search=&genre=&skip=`
- `GET /api/meta/:type/:id`
- `GET /api/streams/:type/:id`
- `POST /api/leech` (`{ magnet?, infoHash?, fileIdx?, title?, filename?, type?, imdbId?, season?, episode?, poster? }`)
- `GET /api/jobs` → `{ jobs, cache }`
- `GET /api/jobs/:id` → `{ job }`
- `DELETE /api/jobs/:id` → `{ ok: true, cache }`
- `GET /api/events` (SSE emitting `event: state` every 1500ms)
- `GET /api/cache`
- `DELETE /api/cache/:id`
- `POST /api/cache/purge`
- `GET` / `HEAD` `/dl/:id` and `/dl/:id/:filename` (`?download=1` for attachment)

## Architecture

- [`server/config.js`](server/config.js) — Environment loading, disk-space detection (`statfsSync` + `df -Pk` fallback), cache cap math.
- [`server/torrent-parser.js`](server/torrent-parser.js) — Hex/base32 infoHash validation, magnet builder/parser, Torrentio/Comet stream normalization & sorting, safe filenames, MIME map.
- [`server/cache.js`](server/cache.js) — Atomic persistent JSON index (`cache-meta.json`), incremental allocated-byte accounting, LRU eviction, orphan cleanup, 30s maintenance sweep.
- [`server/upstream.js`](server/upstream.js) — TTL-cached Cinemeta catalog/meta client and Torrentio → Comet stream client with fallback warning.
- [`server/leecher.js`](server/leecher.js) — Per-job isolated WebTorrent 3 client/torrent lifecycle, metadata/stall timeouts, cap admission, job deduplication, single-file selection, progressive & disk-backed HTTP Range streaming, stream limits, graceful shutdown.
- [`server/sse.js`](server/sse.js) — Shared SSE snapshot hub (single timer, client cap, backpressure drops).
- [`server/ratelimit.js`](server/ratelimit.js) — In-memory per-IP token-bucket rate limiter.
- [`server/index.js`](server/index.js) — Express server, token auth, origin guard, SSE endpoint, security headers, static `public/` + SPA fallback.
