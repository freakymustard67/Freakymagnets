#!/usr/bin/env bash
# Autostart + keepalive for Freakymagnets: Node server + dedicated Cloudflare
# named tunnel (when its token file exists). Zero secrets: the tunnel token is
# only ever passed to cloudflared by file path, never read/printed here.
# Idempotent: a flock (or PID-file fallback) guarantees a single daemon loop,
# and services are only ever stopped via their own .pid files after verifying
# the PID's cmdline matches -- other processes/tunnels are never touched.
# Usage:
#   keepalive.sh            daemon loop, checking every CHECK_INTERVAL seconds
#   keepalive.sh --once     ensure both services are up once, then exit
set -u

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8080}"
HOST="${HOST:-127.0.0.1}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-https://stream.mustard.loc.cc}"
PUBLIC_BASE_URL="$(printf '%s' "$PUBLIC_BASE_URL" | sed 's:/*$::')"
CACHE_DIR="${CACHE_DIR:-$APP_DIR/data/cache}"
NODE_BIN="${NODE_BIN:-node}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-/vercel/freeai-mcp/cloudflared}"
CF_TUNNEL_TOKEN_FILE="${CF_TUNNEL_TOKEN_FILE:-/vercel/.cloudflared/freakymagnets-token}"
CHECK_INTERVAL="${CHECK_INTERVAL:-20}"
case "$CHECK_INTERVAL" in ''|*[!0-9]*) CHECK_INTERVAL=20 ;; esac
HEALTH_FAILURES_TO_RESTART="${HEALTH_FAILURES_TO_RESTART:-2}"
case "$HEALTH_FAILURES_TO_RESTART" in ''|*[!0-9]*) HEALTH_FAILURES_TO_RESTART=2 ;; esac

SERVER_LOG="$APP_DIR/freakymagnets.log"
SERVER_PIDFILE="$APP_DIR/freakymagnets.pid"
TUNNEL_LOG="$APP_DIR/tunnel.log"
TUNNEL_PIDFILE="$APP_DIR/tunnel.pid"
KEEPALIVE_LOG="$APP_DIR/keepalive.log"
KEEPALIVE_PIDFILE="$APP_DIR/keepalive.pid"
LOCK_FILE="$APP_DIR/keepalive.lock"

MODE="daemon"
[ "${1:-}" = "--once" ] && MODE="once"

health_failures=0

log() {
  printf '[%s] [keepalive] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date)" "$*"
}

# Light copytruncate rotation for logs over 20 MB (safe for append fds).
rotate_log() {
  local f="$1" size
  [ -f "$f" ] || return 0
  size="$(stat -c %s "$f" 2>/dev/null || echo 0)"
  if [ "$size" -gt 20971520 ] 2>/dev/null; then
    cp -f "$f" "$f.1" 2>/dev/null || true
    : > "$f" 2>/dev/null || true
    log "rotated $f ($size bytes > 20MB)"
  fi
}

# Succeeds (prints pid) iff pidfile names a live process whose cmdline matches $2.
running_pid() {
  local pidfile="$1" pattern="$2" pid cmdline
  [ -f "$pidfile" ] || return 1
  pid="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -d "/proc/$pid" ] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$cmdline" in *"$pattern"*) printf '%s' "$pid" ;; *) return 1 ;; esac
}

# Kill only if the pidfile pid still matches the expected pattern (own stale pid).
stop_own() {
  local pidfile="$1" pattern="$2" pid
  pid="$(running_pid "$pidfile" "$pattern" || true)"
  [ -n "$pid" ] || return 0
  log "stopping own stale/unhealthy pid=$pid ($(basename "$pidfile"))"
  kill "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.3
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$pidfile"
}

acquire_lock() {
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK_FILE" || { log "cannot open lock file $LOCK_FILE"; exit 1; }
    if ! flock -n 9; then
      log "another keepalive instance holds $LOCK_FILE; exiting"
      exit 0
    fi
  else
    # Fallback (no flock): atomic-ish PID-file lock on a live keepalive.sh pid.
    if [ -f "$KEEPALIVE_PIDFILE" ]; then
      local existing
      existing="$(running_pid "$KEEPALIVE_PIDFILE" 'keepalive.sh' || true)"
      if [ -n "$existing" ]; then
        log "another keepalive instance pid=$existing running; exiting"
        exit 0
      fi
    fi
  fi
  printf '%s\n' "$$" > "$KEEPALIVE_PIDFILE" 2>/dev/null || true
  trap 'if [ -f "$KEEPALIVE_PIDFILE" ] && [ "$(tr -d "[:space:]" < "$KEEPALIVE_PIDFILE" 2>/dev/null)" = "$$" ]; then rm -f "$KEEPALIVE_PIDFILE"; fi' EXIT
}

health_ok() {
  command -v curl >/dev/null 2>&1 || return 0
  curl -sf -m 4 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1
}

start_node() {
  rotate_log "$SERVER_LOG"
  mkdir -p "$CACHE_DIR"
  log "starting node on http://$HOST:$PORT (cache: $CACHE_DIR, auto-cap)"
  # 9>&- : children must NOT inherit the flock fd, or keepalive would deadlock.
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    cd "$6" || exit 1
    exec env -u CACHE_CAP_GB -u CACHE_CAP_BYTES -u CACHE_CAP_FORCE \
      PORT="$2" HOST="$3" CACHE_DIR="$4" PUBLIC_BASE_URL="$7" "$8" server/index.js >>"$5" 2>&1
  ' _ "$SERVER_PIDFILE" "$PORT" "$HOST" "$CACHE_DIR" "$SERVER_LOG" "$APP_DIR" "$PUBLIC_BASE_URL" "$NODE_BIN" 9>&-
  for _ in $(seq 1 20); do [ -f "$SERVER_PIDFILE" ] && break; sleep 0.2; done
  log "node started pid=$(cat "$SERVER_PIDFILE" 2>/dev/null || echo unknown)"
}

ensure_node() {
  local pid
  pid="$(running_pid "$SERVER_PIDFILE" 'server/index.js' || true)"
  if [ -n "$pid" ]; then
    if health_ok; then
      [ "$health_failures" -gt 0 ] && log "node pid=$pid healthy again"
      health_failures=0
      return 0
    fi
    health_failures=$((health_failures + 1))
    log "node pid=$pid unhealthy (consecutive failures=$health_failures/$HEALTH_FAILURES_TO_RESTART)"
    if [ "$health_failures" -lt "$HEALTH_FAILURES_TO_RESTART" ]; then
      return 0
    fi
    log "restarting unhealthy node pid=$pid"
    stop_own "$SERVER_PIDFILE" 'server/index.js'
    health_failures=0
    start_node
    return 0
  fi
  # Missing/dead/mismatched: never kill a non-matching pid, just drop stale pidfile.
  rm -f "$SERVER_PIDFILE"
  health_failures=0
  start_node
}

ensure_tunnel() {
  if [ ! -f "$CF_TUNNEL_TOKEN_FILE" ]; then
    log "no tunnel token file at $CF_TUNNEL_TOKEN_FILE; skipping named tunnel"
    return 0
  fi
  # Our tunnel's cmdline contains the token-file path; no other tunnel matches it.
  local pid
  pid="$(running_pid "$TUNNEL_PIDFILE" "$CF_TUNNEL_TOKEN_FILE" || true)"
  [ -n "$pid" ] && return 0
  rm -f "$TUNNEL_PIDFILE"
  rotate_log "$TUNNEL_LOG"
  if [ ! -x "$CLOUDFLARED_BIN" ]; then
    log "cloudflared not executable: $CLOUDFLARED_BIN; skipping tunnel start"
    return 0
  fi
  log "starting named tunnel (token file: $CF_TUNNEL_TOKEN_FILE) -> http://127.0.0.1:$PORT"
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    exec "$3" tunnel --no-autoupdate run --token-file "$4" >>"$2" 2>&1
  ' _ "$TUNNEL_PIDFILE" "$TUNNEL_LOG" "$CLOUDFLARED_BIN" "$CF_TUNNEL_TOKEN_FILE" 9>&-
  for _ in $(seq 1 20); do [ -f "$TUNNEL_PIDFILE" ] && break; sleep 0.2; done
  log "tunnel started pid=$(cat "$TUNNEL_PIDFILE" 2>/dev/null || echo unknown)"
}

ensure_services() {
  rotate_log "$KEEPALIVE_LOG"
  ensure_node
  ensure_tunnel
}

acquire_lock
log "starting mode=$MODE pid=$$ app=$APP_DIR interval=${CHECK_INTERVAL}s port=$PORT"

if [ "$MODE" = "once" ]; then
  ensure_services
  log "--once done"
  exit 0
fi

while true; do
  ensure_services
  sleep "$CHECK_INTERVAL"
done
