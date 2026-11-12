#!/usr/bin/env bash
# Start / stop / status for the Oracle Cloud Compute VM (Manual SuperCoins workers).
#
# Prerequisites: OCI CLI installed and authenticated (`oci iam region-subscription list`).
#
#   ./scripts/oci-vm-ctl.sh start
#   ./scripts/oci-vm-ctl.sh stop
#   ./scripts/oci-vm-ctl.sh status
#
# Override instance: OCI_INSTANCE_ID=ocid1.instance... ./scripts/oci-vm-ctl.sh stop
# Or set OCI_INSTANCE_ID in .env (repo root).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

export SUPPRESS_LABEL_WARNING=True

# Default: Mumbai E3.Flex DealRadar box (130.210.34.20).
DEFAULT_INSTANCE_ID="ocid1.instance.oc1.ap-mumbai-1.anrg6ljrgalz2qacxntoznabvcqzmmvmbawqdtewepk5hxxzsad37qc7sjia"

load_oci_env() {
  local key="$1" file="$ROOT/.env" line val
  [[ -f "$file" ]] || return 0
  line="$(grep -E "^${key}=" "$file" | tail -1 | sed 's/\r$//' || true)"
  [[ -n "$line" ]] || return 0
  val="${line#*=}"
  val="${val%\"}"
  val="${val#\"}"
  val="${val%\'}"
  val="${val#\'}"
  printf '%s' "$val"
}

INSTANCE_ID="${OCI_INSTANCE_ID:-$(load_oci_env OCI_INSTANCE_ID)}"
INSTANCE_ID="${INSTANCE_ID:-$DEFAULT_INSTANCE_ID}"
REGION="${OCI_REGION:-$(load_oci_env OCI_REGION)}"
REGION="${REGION:-ap-mumbai-1}"
WAIT_SECS="${OCI_WAIT_SECONDS:-$(load_oci_env OCI_WAIT_SECONDS)}"
WAIT_SECS="${WAIT_SECS:-300}"

usage() {
  cat <<EOF
Usage: $(basename "$0") <start|stop|status>

  start   Soft-start the instance; wait until RUNNING
  stop    Soft-stop the instance; wait until STOPPED
  status  Print display-name + lifecycle-state

Env:
  OCI_INSTANCE_ID   Instance OCID (default: DealRadar E3 Mumbai)
  OCI_REGION        Region (default: ap-mumbai-1)
  OCI_WAIT_SECONDS  Max wait for start/stop (default: 300)
EOF
  exit 1
}

need_oci() {
  if ! command -v oci >/dev/null 2>&1; then
    echo "oci CLI not found. Install: https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm" >&2
    exit 1
  fi
}

get_state() {
  oci compute instance get \
    --instance-id "$INSTANCE_ID" \
    --region "$REGION" \
    --query 'data."lifecycle-state"' \
    --raw-output
}

cmd_status() {
  need_oci
  local name state
  name="$(oci compute instance get --instance-id "$INSTANCE_ID" --region "$REGION" --query 'data."display-name"' --raw-output)"
  state="$(get_state)"
  echo "VM: $name  state=$state"
}

cmd_start() {
  need_oci
  local state
  state="$(get_state)"
  if [[ "$state" == "RUNNING" ]]; then
    echo "VM already RUNNING"
    return 0
  fi
  if [[ "$state" != "STOPPED" ]]; then
    echo "ERROR: cannot start from state $state" >&2
    exit 1
  fi
  echo "Starting VM..."
  oci compute instance action \
    --instance-id "$INSTANCE_ID" \
    --region "$REGION" \
    --action START \
    --wait-for-state RUNNING \
    --max-wait-seconds "$WAIT_SECS" \
    >/dev/null
  echo "VM RUNNING"
}

cmd_stop() {
  need_oci
  local state
  state="$(get_state)"
  if [[ "$state" == "STOPPED" ]]; then
    echo "VM already STOPPED"
    return 0
  fi
  if [[ "$state" != "RUNNING" ]]; then
    echo "ERROR: cannot stop from state $state" >&2
    exit 1
  fi
  echo "Stopping VM..."
  oci compute instance action \
    --instance-id "$INSTANCE_ID" \
    --region "$REGION" \
    --action STOP \
    --wait-for-state STOPPED \
    --max-wait-seconds "$WAIT_SECS" \
    >/dev/null
  echo "VM STOPPED"
}

ACTION="${1:-}"
case "$ACTION" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  *) usage ;;
esac
