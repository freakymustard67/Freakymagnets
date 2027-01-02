#!/usr/bin/env bash
# Zero-secret keepalive for a Freakymagnets storage pool node + its dedicated Cloudflare named tunnel.
# Idempotent via flock. Never touches any other cloudflared or service on the box.
# Usage: pool-node-keepalive.sh [--once]
set -u

APP_DIR="${POOL_APP_DIR:-/vercel/Freakymagnets-pool}"
DATA_DIR="${POOL_DATA_DIR:-$APP_DIR/data}"
ENV_FILE="$APP_DIR/.env"
PORT="${POOL_PORT:-8089}"
NODE_BIN="${NODE_BIN:-node}"
CLOUDFLARED_BIN="${CLOUDFLARED_BIN:-/vercel/freeai-mcp/cloudflared}"
CF_TUNNEL_TOKEN_FILE="${CF_TUNNEL_TOKEN_FILE:-/vercel/.cloudflared/fm-pool-token}"
CHECK_INTERVAL="${CHECK_INTERVAL:-25}"

NODE_LOG="$APP_DIR/pool-node.log"
NODE_PIDFILE="$APP_DIR/pool-node.pid"
TUNNEL_LOG="$APP_DIR/pool-tunnel.log"
TUNNEL_PIDFILE="$APP_DIR/pool-tunnel.pid"
LOCK_FILE="$APP_DIR/pool-keepalive.lock"
KEEPALIVE_PIDFILE="$APP_DIR/pool-keepalive.pid"

MODE="daemon"
[ "${1:-}" = "--once" ] && MODE="once"

running_pid() {
  local pidfile="$1" pattern="$2" pid cmdline
  [ -f "$pidfile" ] || return 1
  pid="$(tr -d '[:space:]' < "$pidfile" 2>/dev/null || true)"
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ -d "/proc/$pid" ] || return 1
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
  case "$cmdline" in *"$pattern"*) printf '%s' "$pid" ;; *) return 1 ;; esac
}

acquire_lock() {
  mkdir -p "$APP_DIR" "$DATA_DIR"
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK_FILE" || exit 1
    flock -n 9 || exit 0
  fi
  printf '%s\n' "$$" > "$KEEPALIVE_PIDFILE" 2>/dev/null || true
}

start_node() {
  mkdir -p "$DATA_DIR"
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    cd "$2" || exit 1
    if [ -f "$3" ]; then set -a; . "$3"; set +a; fi
    exec "$4" "$2/storage-node.js" >>"$5" 2>&1
  ' _ "$NODE_PIDFILE" "$APP_DIR" "$ENV_FILE" "$NODE_BIN" "$NODE_LOG" 9>&-
  for _ in $(seq 1 20); do [ -f "$NODE_PIDFILE" ] && break; sleep 0.2; done
}

start_tunnel() {
  [ -f "$CF_TUNNEL_TOKEN_FILE" ] || return 0
  [ -x "$CLOUDFLARED_BIN" ] || return 0
  setsid -f bash -c '
    printf "%s\n" "$$" > "$1"
    exec "$3" tunnel --no-autoupdate run --token-file "$4" >>"$2" 2>&1
  ' _ "$TUNNEL_PIDFILE" "$TUNNEL_LOG" "$CLOUDFLARED_BIN" "$CF_TUNNEL_TOKEN_FILE" 9>&-
  for _ in $(seq 1 20); do [ -f "$TUNNEL_PIDFILE" ] && break; sleep 0.2; done
}

ensure_all() {
  if ! running_pid "$NODE_PIDFILE" 'storage-node.js' >/dev/null; then
    rm -f "$NODE_PIDFILE"
    start_node
  fi
  if [ -f "$CF_TUNNEL_TOKEN_FILE" ] && ! running_pid "$TUNNEL_PIDFILE" "$CF_TUNNEL_TOKEN_FILE" >/dev/null; then
    rm -f "$TUNNEL_PIDFILE"
    start_tunnel
  fi
}

acquire_lock
if [ "$MODE" = "once" ]; then
  ensure_all
  exit 0
fi

while true; do
  ensure_all
  sleep "$CHECK_INTERVAL"
done
