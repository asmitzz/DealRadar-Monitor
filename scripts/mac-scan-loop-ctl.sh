#!/usr/bin/env bash
# Start/stop/status for Manual SuperCoins scan-loop on Mac, outside Cursor/agent process groups.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
LABEL="com.dealradar.manual-scan-loop"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
LOG_DIR="$ROOT/.dealradar"
LOG="/tmp/manual-scan-loop.log"
PID_FILE="$LOG_DIR/manual-scan-loop.pid"
MATCH='scripts/manual-supercoin-scan-loop.ts'

resolve_node() {
  if [[ -n "${NODE_BIN:-}" && -x "$NODE_BIN" ]]; then
    echo "$NODE_BIN"
    return
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return
  fi
  local nvm_node
  nvm_node="$(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | tail -1 || true)"
  if [[ -n "$nvm_node" && -x "$nvm_node" ]]; then
    echo "$nvm_node"
    return
  fi
  echo "node not found (set NODE_BIN=...)" >&2
  exit 1
}

install_launchagent() {
  local node tsx
  node="$(resolve_node)"
  tsx="$ROOT/node_modules/tsx/dist/cli.mjs"
  mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${tsx}</string>
    <string>--env-file=.env</string>
    <string>scripts/manual-supercoin-scan-loop.ts</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(dirname "$node"):/usr/local/bin:/usr/bin:/bin</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>MANUAL_SUPERCOIN_QUEUE_ROLE</key>
    <string>scan</string>
    <key>MANUAL_SUPERCOIN_WORKER_ID</key>
    <string>mac</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOG}</string>
  <key>StandardErrorPath</key>
  <string>${LOG}</string>
</dict>
</plist>
EOF
  launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  launchctl enable "gui/$(id -u)/${LABEL}" 2>/dev/null || true
  launchctl kickstart -k "gui/$(id -u)/${LABEL}" 2>/dev/null || launchctl start "$LABEL" || true
  if [[ "${DEALRADAR_QUIET:-}" != "1" ]]; then
    echo "installed+started LaunchAgent ${LABEL}"
    echo "log: ${LOG}"
  fi
}

uninstall_launchagent() {
  launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
  rm -f "$PLIST"
  echo "removed LaunchAgent ${LABEL}"
}

start_once() {
  mkdir -p "$LOG_DIR"
  if pgrep -f "$MATCH" >/dev/null 2>&1; then
    echo "already running: $(pgrep -f "$MATCH" | tr '\n' ' ')"
    return 0
  fi
  local node tsx
  node="$(resolve_node)"
  tsx="$ROOT/node_modules/tsx/dist/cli.mjs"
  # Detached from this shell / Cursor agent group.
  MANUAL_SUPERCOIN_QUEUE_ROLE=scan MANUAL_SUPERCOIN_WORKER_ID=mac \
    nohup "$node" "$tsx" --env-file=.env scripts/manual-supercoin-scan-loop.ts >>"$LOG" 2>&1 </dev/null &
  echo $! >"$PID_FILE"
  sleep 1
  if kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "started pid=$(cat "$PID_FILE") log=$LOG"
  else
    echo "failed to start; see $LOG" >&2
    exit 1
  fi
}

stop_all() {
  launchctl bootout "gui/$(id -u)/${LABEL}" 2>/dev/null || true
  pkill -f "$MATCH" 2>/dev/null || true
  pkill -f 'scripts/flipkart-manual-supercoin-scan.ts' 2>/dev/null || true
  sleep 1
  pkill -9 -f "$MATCH" 2>/dev/null || true
  pkill -9 -f 'scripts/flipkart-manual-supercoin-scan.ts' 2>/dev/null || true
  rm -f "$PID_FILE"
  if [[ "${DEALRADAR_QUIET:-}" != "1" ]]; then
    echo "stopped"
  fi
}

status() {
  if pgrep -f "$MATCH" >/dev/null 2>&1; then
    echo "scan-loop: up (pid $(pgrep -f "$MATCH" | tr '\n' ' ' | sed 's/[[:space:]]*$//'))"
  else
    echo "scan-loop: down"
  fi
}

cmd="${1:-status}"
case "$cmd" in
  install|launchagent) install_launchagent ;;
  uninstall) uninstall_launchagent ;;
  start) start_once ;;
  stop) stop_all ;;
  status) status ;;
  restart)
    stop_all
    install_launchagent
    ;;
  *)
    echo "usage: $0 {install|uninstall|start|stop|restart|status}" >&2
    exit 2
    ;;
esac
