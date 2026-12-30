#!/usr/bin/env bash
# Deploy Freakymagnets (node) + a standalone Cloudflare quick tunnel.
# Idempotent by default: already-running own processes (per .pid files) are reused.
# Set FORCE_RESTART=1 (or pass --restart) to kill ONLY those own PIDs and restart.
# Never touches any other cloudflared/process (e.g. configured tunnels).
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8080}"
HOST="${HOST:-127.0.0.1}"
CACHE_DIR="${CACHE_DIR:-$ROOT/data/cache}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-/vercel/freeai-mcp/cloudflared}"

SERVER_LOG="$ROOT/freakymagnets.log"
SERVER_PIDFILE="$ROOT/freakymagnets.pid"
TUNNEL_LOG="$ROOT/tunnel.log"
TUNNEL_PIDFILE="$ROOT/tunnel.pid"

FORCE_RESTART="${FORCE_RESTART:-0}"
for arg in "$@"; do
  case "$arg" in
    --restart) FORCE_RESTART=1 ;;
  esac
done

mkdir -p "$CACHE_DIR"

# succeeds (prints pid) iff pidfile names a live process whose cmdline matches $2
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
kill_own() {
  local pidfile="$1" pattern="$2" pid
  pid="$(running_pid "$pidfile" "$pattern" || true)"
  [ -n "$pid" ] || return 0
  echo "Stopping own stale/previous process pid=$pid ($(basename "$pidfile"))"
  kill "$pid" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.3
  done
  kill -9 "$pid" 2>/dev/null || true
  rm -f "$pidfile"
}

server_pid="$(running_pid "$SERVER_PIDFILE" 'server/index.js' || true)"
tunnel_pid="$(running_pid "$TUNNEL_PIDFILE" 'tunnel --no-autoupdate --url' || true)"

if [ "$FORCE_RESTART" = "1" ]; then
  kill_own "$SERVER_PIDFILE" 'server/index.js'
  kill_own "$TUNNEL_PIDFILE" 'tunnel --no-autoupdate --url'
  server_pid=""; tunnel_pid=""
fi

if [ -n "$server_pid" ]; then
  echo "Freakymagnets already running (pid=$server_pid), not double-starting."
else
  rm -f "$SERVER_PIDFILE"
  echo "Starting Freakymagnets on http://$HOST:$PORT (cache: $CACHE_DIR, auto-cap)..."
  # setsid -f detaches (PPID becomes 1); inner shell writes its own pid (= exec'd node pid).
  # CACHE_CAP_* are unset so config.js auto-caps to min(50 GiB, free - 12 GiB).
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    cd "$6" || exit 1
    exec env -u CACHE_CAP_GB -u CACHE_CAP_BYTES -u CACHE_CAP_FORCE \
      PORT="$2" HOST="$3" CACHE_DIR="$4" node server/index.js >>"$5" 2>&1
  ' _ "$SERVER_PIDFILE" "$PORT" "$HOST" "$CACHE_DIR" "$SERVER_LOG" "$ROOT"
  for _ in $(seq 1 20); do [ -f "$SERVER_PIDFILE" ] && break; sleep 0.2; done
  server_pid="$(cat "$SERVER_PIDFILE" 2>/dev/null || true)"
  echo "Freakymagnets pid=${server_pid:-unknown} log=$SERVER_LOG"
fi

if [ -n "$tunnel_pid" ]; then
  echo "Quick tunnel already running (pid=$tunnel_pid), not double-starting."
else
  rm -f "$TUNNEL_PIDFILE"
  [ -x "$CLOUDFLARED_BIN" ] || { echo "cloudflared not executable: $CLOUDFLARED_BIN" >&2; exit 1; }
  : > "$TUNNEL_LOG"
  echo "Starting standalone quick tunnel -> http://127.0.0.1:$PORT ..."
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    exec "$3" tunnel --no-autoupdate --url "$4" >>"$2" 2>&1
  ' _ "$TUNNEL_PIDFILE" "$TUNNEL_LOG" "$CLOUDFLARED_BIN" "http://127.0.0.1:$PORT"
  for _ in $(seq 1 20); do [ -f "$TUNNEL_PIDFILE" ] && break; sleep 0.2; done
  tunnel_pid="$(cat "$TUNNEL_PIDFILE" 2>/dev/null || true)"
  echo "Tunnel pid=${tunnel_pid:-unknown} log=$TUNNEL_LOG"
fi

echo "Waiting up to 20s for trycloudflare URL..."
public_url=""
for _ in $(seq 1 40); do
  if [ -f "$TUNNEL_LOG" ]; then
    public_url="$(grep -Eo 'https://[A-Za-z0-9.-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | tail -n 1 || true)"
  fi
  [ -n "$public_url" ] && break
  sleep 0.5
done

echo "Local URL:  http://127.0.0.1:$PORT"
if [ -n "$public_url" ]; then
  echo "Public URL: $public_url"
else
  echo "Public URL not yet in $TUNNEL_LOG (check tunnel log)" >&2
  tail -n 20 "$TUNNEL_LOG" 2>/dev/null || true
fi
echo "Server PID: ${server_pid:-unknown}  Tunnel PID: ${tunnel_pid:-unknown}"
