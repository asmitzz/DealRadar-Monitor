#!/usr/bin/env bash
# Cutover Manual SuperCoins workers between Oracle VM and this Mac.
#
#   start  → stop Mac scan+poll, then start both on the VM
#   stop   → stop VM scan+poll, then start both on Mac
#   status → short Mac + VM summary (no log spam)
#
#   ./scripts/oci-vm-workers.sh start|stop|status
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

load_env_key() {
  local key="$1" file="$ROOT/.env" line val
  [[ -f "$file" ]] || return 0
  line="$(grep -E "^${key}=" "$file" | tail -1 | sed 's/\r$//' || true)"
  [[ -n "$line" ]] || return 0
  val="${line#*=}"
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  if [[ "$val" == ~/* ]]; then
    val="${HOME}/${val#~/}"
  fi
  printf '%s' "$val"
}

VM_HOST="${VM_HOST:-$(load_env_key VM_HOST)}"
VM_HOST="${VM_HOST:-ubuntu@130.210.34.20}"
SSH_KEY="${SSH_KEY:-$(load_env_key SSH_KEY)}"
SSH_KEY="${SSH_KEY:-$HOME/.ssh/id_ed25519}"
REMOTE_DIR="${REMOTE_DIR:-$(load_env_key REMOTE_DIR)}"
REMOTE_DIR="${REMOTE_DIR:-/home/ubuntu/DealRadar-Monitor}"

SCAN_MATCH='scripts/manual-supercoin-scan-loop.ts'
POLL_MATCH='scripts/telegram-bot-poll.ts'
SCAN_CHILD='scripts/flipkart-manual-supercoin-scan.ts'
VM_SCAN_LOG='/tmp/manual-scan-loop.log'
VM_POLL_LOG='/tmp/telegram-poll.log'
VM_SCAN_PID='/tmp/manual-scan-loop.pid'
VM_POLL_PID='/tmp/telegram-poll.pid'
MAC_POLL_LOG="$ROOT/.dealradar/telegram-bot-poll.log"
MAC_POLL_PID="$ROOT/.dealradar/telegram-bot-poll.pid"
MAC_SCAN_CTL="$ROOT/scripts/mac-scan-loop-ctl.sh"
SSH_WAIT_SECS="${SSH_WAIT_SECONDS:-90}"

usage() {
  cat <<EOF
Usage: $(basename "$0") <start|stop|status>

  start   Cutover TO VM (stop Mac → start VM workers)
  stop    Cutover TO Mac (stop VM → start Mac workers)
  status  Short Mac + VM summary
EOF
  exit 1
}

log() { printf '%s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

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
  fail "node not found (set NODE_BIN=...)"
}

ssh_vm() {
  ssh -i "$SSH_KEY" \
    -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=10 \
    -o BatchMode=yes \
    "${VM_HOST}" "$@"
}

wait_for_ssh() {
  local deadline=$((SECONDS + SSH_WAIT_SECS))
  while (( SECONDS < deadline )); do
    if ssh_vm 'echo ok' >/dev/null 2>&1; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# macOS pgrep does not treat | as alternation — check separately.
pids_for() {
  pgrep -f "$1" 2>/dev/null || true
}

any_running() {
  local p
  for p in "$@"; do
    if pgrep -f "$p" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

mac_worker_summary() {
  local scan="down" poll="down" sp pp
  sp="$(pids_for "$SCAN_MATCH" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  pp="$(pids_for "$POLL_MATCH" | tr '\n' ' ' | sed 's/[[:space:]]*$//')"
  [[ -n "$sp" ]] && scan="up (pid $sp)"
  [[ -n "$pp" ]] && poll="up (pid $pp)"
  printf 'scan=%s  poll=%s' "$scan" "$poll"
}

vm_worker_summary() {
  if ! ssh_vm SCAN_MATCH="$SCAN_MATCH" POLL_MATCH="$POLL_MATCH" bash -s <<'REMOTE' 2>/dev/null
set -euo pipefail
scan=down
poll=down
sp=$(pgrep -f "$SCAN_MATCH" 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]*$//' || true)
pp=$(pgrep -f "$POLL_MATCH" 2>/dev/null | tr '\n' ' ' | sed 's/[[:space:]]*$//' || true)
[[ -n "$sp" ]] && scan="up (pid $sp)"
[[ -n "$pp" ]] && poll="up (pid $pp)"
printf 'scan=%s  poll=%s\n' "$scan" "$poll"
REMOTE
  then
    printf 'unreachable'
  fi
}

mac_stop_workers() {
  log "Stopping Mac processes (scan + telegram-poll)..."
  DEALRADAR_QUIET=1 bash "$MAC_SCAN_CTL" stop >/dev/null 2>&1 || true
  pkill -f "$POLL_MATCH" 2>/dev/null || true
  pkill -f "$SCAN_CHILD" 2>/dev/null || true
  sleep 1
  pkill -9 -f "$POLL_MATCH" 2>/dev/null || true
  pkill -9 -f "$SCAN_MATCH" 2>/dev/null || true
  pkill -9 -f "$SCAN_CHILD" 2>/dev/null || true
  rm -f "$MAC_POLL_PID"
  if any_running "$SCAN_MATCH" "$POLL_MATCH"; then
    fail "Mac workers still running after stop"
  fi
  log "Mac processes stopped"
}

mac_start_workers() {
  log "Starting Mac processes (scan + telegram-poll)..."
  DEALRADAR_QUIET=1 bash "$MAC_SCAN_CTL" install >/dev/null

  if ! pgrep -f "$POLL_MATCH" >/dev/null 2>&1; then
    mkdir -p "$(dirname "$MAC_POLL_LOG")"
    local node tsx
    node="$(resolve_node)"
    tsx="$ROOT/node_modules/tsx/dist/cli.mjs"
    nohup "$node" "$tsx" --env-file=.env scripts/telegram-bot-poll.ts >>"$MAC_POLL_LOG" 2>&1 </dev/null &
    echo $! >"$MAC_POLL_PID"
    sleep 1
    if ! kill -0 "$(cat "$MAC_POLL_PID")" 2>/dev/null; then
      fail "Mac telegram-poll failed to start (see $MAC_POLL_LOG)"
    fi
  fi

  # LaunchAgent can take a moment
  local i
  for i in 1 2 3 4 5; do
    if any_running "$SCAN_MATCH" && any_running "$POLL_MATCH"; then
      break
    fi
    sleep 1
  done
  if ! any_running "$SCAN_MATCH"; then
    fail "Mac scan-loop failed to start"
  fi
  if ! any_running "$POLL_MATCH"; then
    fail "Mac telegram-poll failed to start"
  fi
  log "Mac processes started — $(mac_worker_summary)"
}

vm_stop_workers() {
  log "Stopping VM processes on ${VM_HOST}..."
  if ! wait_for_ssh; then
    log "VM unreachable (already off?) — skipping remote kill"
    return 0
  fi
  local rc=0
  set +e
  ssh_vm SCAN_MATCH="$SCAN_MATCH" POLL_MATCH="$POLL_MATCH" SCAN_CHILD="$SCAN_CHILD" \
    VM_SCAN_PID="$VM_SCAN_PID" VM_POLL_PID="$VM_POLL_PID" bash -s <<'REMOTE'
set -euo pipefail
if command -v pm2 >/dev/null 2>&1; then
  pm2 delete dealradar-scan dealradar-poll >/dev/null 2>&1 || true
  pm2 save >/dev/null 2>&1 || true
fi
pkill -f "$SCAN_MATCH" 2>/dev/null || true
pkill -f "$POLL_MATCH" 2>/dev/null || true
pkill -f "$SCAN_CHILD" 2>/dev/null || true
sleep 1
pkill -9 -f "$SCAN_MATCH" 2>/dev/null || true
pkill -9 -f "$POLL_MATCH" 2>/dev/null || true
pkill -9 -f "$SCAN_CHILD" 2>/dev/null || true
rm -f "$VM_SCAN_PID" "$VM_POLL_PID"
if pgrep -f "$SCAN_MATCH" >/dev/null 2>&1 || pgrep -f "$POLL_MATCH" >/dev/null 2>&1; then
  exit 2
fi
exit 0
REMOTE
  rc=$?
  set -e
  if [[ $rc -eq 2 ]]; then
    fail "VM workers still running after stop"
  fi
  if [[ $rc -ne 0 ]]; then
    log "VM stop SSH failed (rc=$rc) — continuing"
    return 0
  fi
  log "VM processes stopped"
}

vm_start_workers() {
  log "Waiting for SSH on ${VM_HOST}..."
  if ! wait_for_ssh; then
    fail "SSH to ${VM_HOST} timed out after ${SSH_WAIT_SECS}s — is the VM RUNNING?"
  fi
  log "Starting VM processes (scan + telegram-poll)..."
  if ! ssh_vm REMOTE_DIR="$REMOTE_DIR" SCAN_MATCH="$SCAN_MATCH" POLL_MATCH="$POLL_MATCH" \
    VM_SCAN_LOG="$VM_SCAN_LOG" VM_POLL_LOG="$VM_POLL_LOG" \
    VM_SCAN_PID="$VM_SCAN_PID" VM_POLL_PID="$VM_POLL_PID" bash -s <<'REMOTE' >/dev/null
set -euo pipefail
cd "$REMOTE_DIR"
TSX="./node_modules/.bin/tsx"
[[ -x "$TSX" ]] || { echo "missing tsx" >&2; exit 1; }
[[ -f .env ]] || { echo "missing .env" >&2; exit 1; }

if ! command -v pm2 >/dev/null 2>&1; then
  echo "pm2 missing — npm i -g pm2" >&2
  exit 1
fi

# Drop any leftover nohup copies so PM2 is the only owner.
if ! pm2 describe dealradar-scan >/dev/null 2>&1; then
  pkill -f "$SCAN_MATCH" 2>/dev/null || true
  pkill -f "$SCAN_CHILD" 2>/dev/null || true
fi
if ! pm2 describe dealradar-poll >/dev/null 2>&1; then
  pkill -f "$POLL_MATCH" 2>/dev/null || true
fi
sleep 1

start_pm2() {
  local name="$1" script="$2" log="$3"
  if pm2 describe "$name" >/dev/null 2>&1; then
    pm2 start "$name" >/dev/null 2>&1 || true
    return 0
  fi
  pm2 start "$TSX" --name "$name" \
    --cwd "$REMOTE_DIR" \
    --output "$log" --error "$log" --merge-logs \
    --restart-delay 3000 \
    -- --env-file=.env "$script"
}

start_pm2 dealradar-scan scripts/manual-supercoin-scan-loop.ts "$VM_SCAN_LOG"
start_pm2 dealradar-poll scripts/telegram-bot-poll.ts "$VM_POLL_LOG"
pm2 save >/dev/null
sleep 2
pgrep -f "$SCAN_MATCH" >/dev/null && pgrep -f "$POLL_MATCH" >/dev/null
REMOTE
  then
    fail "VM workers failed to start"
  fi
  log "VM processes started — $(vm_worker_summary)"
}

cmd_status() {
  log "Mac: $(mac_worker_summary)"
  local vm
  vm="$(vm_worker_summary)"
  if [[ "$vm" == "unreachable" ]]; then
    log "VM:  unreachable (${VM_HOST})"
  else
    log "VM:  $vm"
  fi
}

cmd_start() {
  log "Cutover → VM"
  mac_stop_workers
  vm_start_workers
  log "Done. Active host: VM"
  cmd_status
}

cmd_stop() {
  log "Cutover → Mac"
  vm_stop_workers
  mac_start_workers
  log "Done. Active host: Mac"
  cmd_status
}

ACTION="${1:-}"
case "$ACTION" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage ;;
esac
