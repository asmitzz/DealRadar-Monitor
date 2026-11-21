#!/usr/bin/env bash
# Live VM health for DealRadar.
#
# Default scope (must be healthy):
#   dealradar-probe + dealradar-poll + dealradar-affiliate-switch + dealradar-catalogue
# Expected stopped:
#   dealradar-scan  (MSC catalogue scan — legacy OFF)
# Optional (do NOT require on VM — Blinkdeal cart often runs on remote desktop):
#   dealradar-blinkdeal-cart
#
#   ./scripts/vm-health-check.sh           # one shot
#   ./scripts/vm-health-check.sh --watch   # every 5 minutes
#   ./scripts/vm-health-check.sh --watch 60
#
# Env overrides: VM_HOST, SSH_KEY (or set them in repo .env)
# Observe only — does not restart processes.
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

WATCH=0
INTERVAL=300
if [[ "${1:-}" == "--watch" || "${1:-}" == "-w" ]]; then
  WATCH=1
  INTERVAL="${2:-300}"
elif [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  sed -n '2,18p' "$0"
  exit 0
elif [[ -n "${1:-}" ]]; then
  echo "Unknown arg: $1 (use --watch [seconds])" >&2
  exit 2
fi

REMOTE_SCRIPT=$(cat <<'REMOTE'
set -euo pipefail
cd "${HOME}/DealRadar-Monitor" 2>/dev/null || cd /home/ubuntu/DealRadar-Monitor
echo "repo:   $(pwd)"
echo "git:    $(git rev-parse --abbrev-ref HEAD 2>/dev/null) @ $(git log -1 --oneline 2>/dev/null || echo unknown)"
echo "uptime: $(uptime)"
echo "mem:    $(free -h | awk 'NR==2{printf "used=%s avail=%s total=%s", $3, $7, $2}')"
echo "disk:   $(df -h / | awk 'NR==2{printf "%s used of %s (%s)", $3, $2, $5}')"
echo

python3 - <<'PY'
import json, time, urllib.request, subprocess, sys, os, re
from pathlib import Path

def http(url, timeout=8):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "dealradar-vm-health"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")[:100]
    except Exception as e:
        return 0, str(e)[:100]

def tail_lines(path, n=40):
    try:
        data = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
        return data[-n:]
    except Exception:
        return []

now = time.time() * 1000
apps = json.loads(subprocess.check_output(["pm2", "jlist"], text=True))

# Core live stack (Blinkdeal cart is NOT required on OCI — often Mac/RDP).
# Single legacy probe OR dual shard probes (worker-1 + worker-2).
want_online = [
    "dealradar-poll",
    "dealradar-affiliate-switch",
    "dealradar-catalogue",
]
want_probe_any = [
    "dealradar-probe",
    "dealradar-probe-1",
    "dealradar-probe-2",
]
want_stopped = ["dealradar-scan"]
optional = [
    "dealradar-blinkdeal-cart",
    "dealradar-blinkdeal",
    "dealradar-blinkdeal-standalone",
]

by = {}
problems = []
warnings = []

print(f"{'process':32} {'status':10} {'up_h':>6} {'pm2_mb':>7} {'cpu':>5} rst")
print("-" * 72)
for a in sorted(apps, key=lambda x: (x.get("name") or "")):
    name = a.get("name") or "?"
    e = a.get("pm2_env") or {}
    m = a.get("monit") or {}
    status = e.get("status") or "?"
    up = e.get("pm_uptime") or 0
    up_h = round((now - up) / 3600000, 1) if up else 0
    rss = round((m.get("memory") or 0) / 1024 / 1024)
    cpu = m.get("cpu")
    rst = e.get("restart_time")
    by[name] = {"status": status, "up_h": up_h}
    mark = ""
    if name in want_online and status != "online":
        mark = "  <- EXPECTED ONLINE"
        problems.append(f"{name} is {status}")
    if name in want_stopped and status == "online":
        mark = "  <- EXPECTED STOPPED (MSC scan legacy OFF)"
        problems.append(f"{name} is online (should be stopped)")
    print(f"{name:32} {status:10} {up_h:6} {rss:7} {str(cpu):>5} {rst}{mark}")

for name in want_online:
    if name not in by:
        problems.append(f"{name} missing from pm2")
        print(f"{name:32} MISSING")
# Probe: legacy dealradar-probe online, OR both shard processes online.
probe_legacy = by.get("dealradar-probe", {}).get("status") == "online"
probe_1 = by.get("dealradar-probe-1", {}).get("status") == "online"
probe_2 = by.get("dealradar-probe-2", {}).get("status") == "online"
if probe_legacy or (probe_1 and probe_2):
    pass
elif probe_1 or probe_2:
    problems.append("probe shards incomplete (need dealradar-probe-1 AND dealradar-probe-2, or legacy dealradar-probe)")
else:
    problems.append("dealradar-probe missing/offline (legacy or probe-1+probe-2)")
for name in want_stopped:
    if name not in by:
        print(f"{name:32} absent (ok)")

print()
print("worker rss (real node/caddy):")
out = subprocess.check_output(
    "ps -eo rss,args --sort=-rss | awk '"
    "/availability-probe\\.ts|telegram-bot-poll\\.ts|extrape-rate-switcher\\.ts|"
    "catalogue-poll-server\\.mjs|blinkdeal-worker|caddy run/"
    "{printf \"  %5.0f MB  %s\\n\", $1/1024, $2}' | head -10",
    shell=True,
    text=True,
)
print(out or "  (none)")

cat_code, cat_body = http("http://127.0.0.1:3000/health")
https_code, https_body = http("https://api.tapworthy.in/health")
priv_code, _ = http("https://api.tapworthy.in/privacy")
blink_code, blink_body = http("http://127.0.0.1:3000/blinkdeal-status")
caddy = subprocess.check_output("systemctl is-active caddy || true", shell=True, text=True).strip()

print(f"catalogue :3000           {cat_code}  {cat_body}")
print(f"blinkdeal-status :3000    {blink_code}  {blink_body}")
print(f"https health              {https_code}  {https_body}")
print(f"https privacy             {priv_code}")
print(f"caddy                     {caddy}")

if cat_code != 200:
    problems.append("catalogue /health not 200 on :3000")
if https_code != 200:
    problems.append("https://api.tapworthy.in/health not 200")
if priv_code != 200:
    problems.append("https://api.tapworthy.in/privacy not 200")
if caddy != "active":
    problems.append(f"caddy is {caddy}")
if blink_code not in (200, 0):
    # 0 = network error already covered; non-200 means route missing/broken
    if blink_code and blink_code != 200:
        warnings.append(f"catalogue /blinkdeal-status returned {blink_code} (extension live-gate)")

# Probe freshness — legacy name and/or shard processes
print()
print("probe tail:")
probe_targets = []
if by.get("dealradar-probe", {}).get("status") == "online":
    probe_targets.append("dealradar-probe")
if by.get("dealradar-probe-1", {}).get("status") == "online":
    probe_targets.append("dealradar-probe-1")
if by.get("dealradar-probe-2", {}).get("status") == "online":
    probe_targets.append("dealradar-probe-2")
if not probe_targets:
    probe_targets = ["dealradar-probe"]
for name in probe_targets:
    probe_lines = subprocess.check_output(
        f"pm2 logs {name} --nostream --lines 6 --raw 2>/dev/null | tail -3",
        shell=True,
        text=True,
    )
    print(f"  [{name}]")
    for line in probe_lines.splitlines():
        print(" ", line[:140])

poll_err = subprocess.check_output(
    "pm2 logs dealradar-poll --nostream --lines 80 --raw 2>/dev/null | grep -c telegram_poll_error || true",
    shell=True,
    text=True,
).strip() or "0"
print(f"poll telegram_poll_error in last ~80 lines: {poll_err}")
if int(poll_err) > 0:
    warnings.append(f"poll has {poll_err} telegram_poll_error lines in last ~80")

# Blinkdeal cart — optional on VM (user may run elsewhere)
cart_log = str(Path.home() / ".pm2/logs/dealradar-blinkdeal-cart-out.log")
cart_lines = tail_lines(cart_log, 60)
print()
print("blinkdeal-cart:")
cart_status = by.get("dealradar-blinkdeal-cart", {}).get("status")
if cart_status != "online":
    print(f"  ({cart_status or 'absent'} — ok if running on remote desktop)")
else:
    started = next((l for l in reversed(cart_lines) if "blinkdeal_cart_worker_started" in l), None)
    ok = next((l for l in reversed(cart_lines) if "blinkdeal_check_succeeded" in l), None)
    fail = next((l for l in reversed(cart_lines) if "blinkdeal_check_failed" in l), None)
    tg = next((l for l in reversed(cart_lines) if "blinkdeal_status_telegram" in l), None)
    if started:
        try:
            j = json.loads(started)
            print(
                f"  provider={j.get('notificationProvider')} store={j.get('stateStore')} "
                f"pollMs={j.get('pollIntervalMs')} hydrated={j.get('hydratedStatus')}"
            )
            if j.get("notificationProvider") not in ("ntfy_errors_only", "telegram"):
                warnings.append(
                    f"blinkdeal-cart unexpected notificationProvider={j.get('notificationProvider')}"
                )
            if j.get("stateStore") != "app_settings":
                warnings.append("blinkdeal-cart stateStore is not app_settings")
        except Exception:
            print(" ", started[:140])
    if ok:
        try:
            j = json.loads(ok)
            print(
                f"  last_ok active={j.get('active')} status={j.get('appStatus')} "
                f"codes={j.get('detectedCodes')} at={j.get('at')}"
            )
        except Exception:
            print(" ", ok[:140])
    fail_newer = bool(fail) and (
        not ok
        or (fail in cart_lines and ok in cart_lines and cart_lines.index(fail) > cart_lines.index(ok))
    )
    if fail_newer:
        try:
            j = json.loads(fail)
            err = str(j.get("error") or "")[:120]
            print(f"  last_fail failures={j.get('failures')} err={err}")
            if "Site Maintenance" in err or "invalid JSON" in err:
                warnings.append(
                    "blinkdeal-cart: Myntra coupon API failing from OCI "
                    "(Site Maintenance / invalid JSON) — Telegram events will not fire until cart works"
                )
            else:
                warnings.append(f"blinkdeal-cart last check failed: {err}")
        except Exception:
            print(" ", fail[:140])
            warnings.append("blinkdeal-cart has a recent check_failed")
    if tg:
        print(" ", tg[:140])
    if not cart_lines:
        warnings.append("blinkdeal-cart out log empty")

print()
if problems:
    print("RESULT: FAIL")
    for p in problems:
        print(" -", p)
    for w in warnings:
        print(" ~", w)
    sys.exit(1)
if warnings:
    print("RESULT: DEGRADED")
    for w in warnings:
        print(" ~", w)
    sys.exit(0)
print("RESULT: OK")
PY
REMOTE
)

run_once() {
  local stamp rc=0
  stamp="$(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "VM health  $stamp  ($VM_HOST)"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  ssh -i "$SSH_KEY" \
    -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=15 \
    -o BatchMode=yes \
    "$VM_HOST" "bash -s" <<<"$REMOTE_SCRIPT" || rc=$?
  return "$rc"
}

if [[ "$WATCH" -eq 1 ]]; then
  echo "Watching every ${INTERVAL}s (Ctrl+C to stop)"
  while true; do
    if ! run_once; then
      echo "(unhealthy — will check again)" >&2
    fi
    sleep "$INTERVAL"
  done
else
  run_once
fi
