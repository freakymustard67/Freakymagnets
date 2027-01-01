# Freakymagnets Backend

Self-hosted ESM Node.js (v24+) backend that turns Cinemeta / Torrentio / Comet / HDHub / DesiFlix streams or raw magnet/direct links into direct HTTP streaming & download URLs with an LRU-managed disk cache, and exposes a Stremio addon mode at `/stremio`.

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
| `ACCESS_TOKEN` | _(empty)_ | Login password and API bearer secret. When set, the main page redirects to `/login` and `/api/*` is guarded (except `/api/health` and `/api/auth/*`); `/dl/*`, `/hls/*` and `/stremio/*` stay public or keep their own token model. When unset on loopback, auth is disabled and everything is open |
| `SESSION_TTL_HOURS` | `168` | Session token lifetime in hours; also the `Max-Age` for remember-me cookies (default login uses a browser session cookie) |
| `SESSION_SECRET` | _(derived)_ | Optional explicit HMAC-SHA256 secret for session tokens; when blank it is derived via HMAC from `ACCESS_TOKEN` |
| `RATE_LIMIT_LOGIN_PER_MIN` | `5` | Per-IP login attempt budget per minute (token bucket); excess attempts return `429` with `Retry-After` |
| `CACHE_DIR` | `./data/cache` | Absolute or relative cache directory |
| `CACHE_CAP_GB` / `CACHE_CAP_BYTES` | _(auto)_ | Explicit cache cap; clamped to `<= max(2 GiB, free - 4 GiB)` unless `CACHE_CAP_FORCE=1` |
| `CACHE_CAP_FORCE` | `0` | Bypass free-disk clamp on explicit cap |
| `MIN_FREE_DISK_BYTES` | `min(5 GiB, 10% total)` | Minimum free disk space maintained during LRU eviction |
| `TORRENTIO_BASE_URL` | `https://torrentio.strem.fun` | Primary stream provider |
| `TORRENTIO_CONFIG` | _(empty)_ | Optional Torrentio config path segment (e.g. `sort=seeders`) |
| `COMET_BASE_URL` | `https://comet.elfhosted.com` | Stream provider |
| `HDHUB_BASE_URL` | `https://hdhub.thevolecitor.qzz.io/<example-config>` | HDHub Stremio addon base (includes the config-scoped path segment) |
| `DESIFLIX_BASE_URL` | `https://manifest.desitvhub.eu.org` | DesiFlix Stremio addon base |
| `STREMIO_PLAY_WAIT_MS` | `60000` | Max time `/stremio/play/*` waits for a download to become playable |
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

## Authentication

When `ACCESS_TOKEN` is set, the app uses a login page + signed session cookie:

- `GET /` (and SPA HTML fallback routes) redirect unauthenticated visitors with `302` to `/login?next=<encoded path+query>`. `next` is validated as a same-origin relative path (no `//host`, no scheme, no backslashes).
- `GET /login` serves `public/login.html` (built-in placeholder if missing) and redirects to `/` when already authenticated. Static assets in `public/` (`login.css`, `login.js`, `app.js`, …) load without auth.
- `POST /api/auth/login` with `{ token, remember? }` compares `token` to `ACCESS_TOKEN` timing-safely and sets the `fm_session` cookie: signed HMAC-SHA256 token (expiry + nonce, verified timing-safely), `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` over HTTPS, `Max-Age` = `SESSION_TTL_HOURS` only when `remember` is true (otherwise a browser session cookie). Wrong tokens return `401`; attempts are rate-limited per IP (`429` + `Retry-After`).
- `POST /api/auth/logout` clears the cookie (public). `GET /api/auth/session` returns `{ authenticated, authRequired }` (public).
- Guarded: the main page HTML and all `/api/*` routes except `/api/health` and `/api/auth/*`. API clients may authenticate with the `fm_session` cookie or `Authorization: Bearer <ACCESS_TOKEN>`; SSE clients may also use `?token=` on `GET /api/events`.
- Public with no cookie or token: `/dl/*` (direct downloads and streaming links, including Range/HEAD), the signed `/hls/*` proxy, `/stremio/*` (keeps its own `/stremio/<ACCESS_TOKEN>/...` token-scoped model), `/api/health`, `/login` and its static assets, `/api/auth/*`.
- CSRF: cookie-authenticated mutating `/api/*` requests must be same-origin (`Origin`/`Referer` host matches the request host or configured `PUBLIC_BASE_URL`); cross-origin or `null` origins get `403`. Bearer clients without `Origin` pass. `POST /api/cache/purge` always rejects cross-origin `Origin`/`Referer` values.
- Open mode: when `ACCESS_TOKEN` is unset (loopback dev), no login is required and every route is open as before (`/api/auth/session` reports `{ authenticated: true, authRequired: false }`).

Security headers include CSP, `X-Frame-Options: DENY`, `Permissions-Policy`, and HSTS over HTTPS.

## API Endpoints

- `GET /login` — public login page (redirects to `/` when already authenticated)
- `GET /api/auth/session` → `{ authenticated, authRequired }` (public)
- `POST /api/auth/login` (`{ token, remember? }`) → `{ ok: true }` + `Set-Cookie: fm_session=...` (public, rate-limited; `401` on wrong token)
- `POST /api/auth/logout` → `{ ok: true }` + expired `fm_session` cookie (public)
- `GET /api/health` → `{ ok, authRequired, uptimeSeconds, jobsCount }` (public, cheap)
- `GET /api/catalog/:type/:catalogId?search=&genre=&skip=`
- `GET /api/meta/:type/:id`
- `GET /api/streams/:type/:id`
- `POST /api/leech` (`{ magnet?, infoHash?, url?, fileIdx?, title?, filename?, type?, imdbId?, season?, episode?, poster? }`) — `url` downloads a direct HTTP(S) file into the cache and serves it from `/dl`
- `GET /stremio/manifest.json` (and `/stremio/<ACCESS_TOKEN>/manifest.json` when auth is on) — Stremio addon manifest
- `GET /stremio/stream/:type/:id.json` — merged Torrentio/Comet/HDHub/DesiFlix streams, each pointing at a `/stremio/play/...` URL that leeches or downloads into cache and serves `/dl`
- `GET /stremio/catalog/:type/:catalogId.json` — ready items from the Freakymagnets cache
- `GET /stremio/meta/:type/:id.json` — Cinemeta metadata proxy
- `GET /stremio/play/:id/:filename` — starts/reuses the job (torrent via WebTorrent, `url` via direct-URL download intake) and streams the cached file from `/dl`
- `GET /api/jobs` → `{ jobs, cache }`
- `GET /api/jobs/:id` → `{ job }`
- `DELETE /api/jobs/:id` → `{ ok: true, cache }`
- `GET /api/events` (SSE emitting `event: state` every 1500ms)
- `GET /api/cache`
- `DELETE /api/cache/:id`
- `POST /api/cache/purge`
- `GET` / `HEAD` `/dl/:id` and `/dl/:id/:filename` (`?download=1` for attachment) — public, no token/cookie required

## Architecture

- [`server/config.js`](server/config.js) — Environment loading, disk-space detection (`statfsSync` + `df -Pk` fallback), cache cap math.
- [`server/torrent-parser.js`](server/torrent-parser.js) — Hex/base32 infoHash validation, magnet builder/parser, torrent & direct-URL stream normalization/sorting, job IDs (`<infoHash>-<fileIdx|auto>` and `d-<sha256>`), SSRF-safe direct URL validation, safe filenames, MIME map.
- [`server/providers.js`](server/providers.js) — Parallel stream provider registry (Torrentio, Comet, HDHub, DesiFlix) with per-provider base URL config and merge/dedupe.
- [`server/cache.js`](server/cache.js) — Atomic persistent JSON index (`cache-meta.json`), incremental allocated-byte accounting, LRU eviction, orphan cleanup, 30s maintenance sweep.
- [`server/upstream.js`](server/upstream.js) — TTL-cached Cinemeta catalog/meta client and parallel multi-provider stream client (Torrentio, Comet, HDHub, DesiFlix) that tolerates individual provider failures.
- [`server/leecher.js`](server/leecher.js) — Per-job isolated WebTorrent 3 client/torrent lifecycle, direct-URL download intake into cache, metadata/stall timeouts, cap admission, job deduplication, single-file selection, progressive & disk-backed HTTP Range streaming, stream limits, graceful shutdown.
- [`server/stremio.js`](server/stremio.js) — Stremio addon protocol routes (manifest, stream, catalog, meta, play) with CORS and token-scoped paths.
- [`server/sse.js`](server/sse.js) — Shared SSE snapshot hub (single timer, client cap, backpressure drops).
- [`server/ratelimit.js`](server/ratelimit.js) — In-memory per-IP token-bucket rate limiter.
- [`server/session.js`](server/session.js) — Signed session tokens (HMAC-SHA256 payload with expiry + nonce), `fm_session` cookie serialization/parsing, safe `next` redirect validation.
- [`server/index.js`](server/index.js) — Express server, login/session/logout routes, cookie/Bearer API guard with same-origin CSRF check, page redirect guard, SSE endpoint, security headers, static `public/` + SPA fallback.
