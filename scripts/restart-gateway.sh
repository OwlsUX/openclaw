#!/usr/bin/env bash
# restart-gateway.sh — graceful gateway restart
# Usage: ./scripts/restart-gateway.sh [--force]
#
# - Sends SIGUSR2 (custom drain signal) if supported, else SIGTERM
# - Waits for process to exit cleanly
# - Restarts via `openclaw gateway start`
# - Falls back to pkill -9 only with --force

set -euo pipefail

FORCE=${1:-""}
DRAIN_TIMEOUT=15   # seconds to wait for in-flight requests to drain
RESTART_WAIT=3     # seconds to wait for new process to be ready
GW_BINARY="openclaw-gateway"

log() { echo "[restart-gateway] $*"; }

# 1. Find the gateway PID
GW_PID=$(pgrep -f "$GW_BINARY" 2>/dev/null | head -1 || true)

if [[ -z "$GW_PID" ]]; then
  log "Gateway not running — starting fresh..."
  openclaw gateway start
  exit 0
fi

log "Found gateway PID: $GW_PID"

# 2. Send SIGTERM for graceful shutdown
#    The gateway broadcasts "shutdown" event to WebSocket clients on SIGTERM
#    with restartExpectedMs so clients know to reconnect
log "Sending SIGTERM (graceful shutdown)..."
kill -TERM "$GW_PID" 2>/dev/null || true

# 3. Wait for process to exit (with timeout)
WAITED=0
while kill -0 "$GW_PID" 2>/dev/null; do
  if [[ $WAITED -ge $DRAIN_TIMEOUT ]]; then
    if [[ "$FORCE" == "--force" ]]; then
      log "Drain timeout — force killing (--force specified)..."
      kill -9 "$GW_PID" 2>/dev/null || true
      break
    else
      log "WARNING: Gateway still running after ${DRAIN_TIMEOUT}s drain."
      log "Use --force to kill immediately, or wait longer."
      log "PID $GW_PID still alive — aborting restart."
      exit 1
    fi
  fi
  sleep 1
  WAITED=$((WAITED + 1))
done

log "Gateway stopped cleanly after ${WAITED}s."

# 4. Brief pause to ensure port is released
sleep 1

# 5. Restart
log "Starting gateway..."
openclaw gateway start

# 6. Wait for health check
log "Waiting for gateway to be ready..."
sleep "$RESTART_WAIT"

# Quick health probe — try the socket/health endpoint
HEALTH_OK=false
for i in 1 2 3 4 5; do
  if openclaw status 2>/dev/null | grep -q "running\|online\|ok" ; then
    HEALTH_OK=true
    break
  fi
  sleep 1
done

if $HEALTH_OK; then
  log "✅ Gateway restarted successfully."
else
  log "⚠️  Gateway started but health check inconclusive. Check: openclaw status"
fi
