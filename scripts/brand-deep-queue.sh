#!/usr/bin/env bash
# Timex → Fossil → Casio deep discover + probe.
# Run via scripts/start-brand-deep-queue.sh (screen + caffeinate) — NOT from Cursor Shell &.
set -uo pipefail
cd "$(cd "$(dirname "$0")/.." && pwd)"
unset FLIPKART_COOKIE FLIPKART_COOKIE_HEADER || true
export FLIPKART_SCRAPLING_SKIP_DB=1
export PYTHONUNBUFFERED=1

LOG=.tmp/flipkart-brand-queue-tfc.log
HB=.tmp/flipkart-brand-queue-tfc.heartbeat
mkdir -p .tmp
: > "$LOG"

exit_reason="clean"
HB_PID=""
on_exit() {
  local code=$?
  [[ -n "$HB_PID" ]] && kill "$HB_PID" 2>/dev/null || true
  echo "{\"event\":\"queue_exit\",\"code\":$code,\"reason\":\"$exit_reason\",\"at\":\"$(date -Iseconds)\"}" >> "$LOG"
}
on_signal() {
  exit_reason="signal:$1"
  echo "{\"event\":\"queue_signal\",\"signal\":\"$1\",\"at\":\"$(date -Iseconds)\"}" >> "$LOG"
  exit 143
}
trap on_exit EXIT
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT
trap 'on_signal HUP' HUP

# Heartbeat so we can tell alive vs silently-killed.
( while true; do date -Iseconds > "$HB"; sleep 15; done ) &
HB_PID=$!

echo "{\"event\":\"queue_start\",\"brands\":[\"Timex\",\"Fossil\",\"Casio\"],\"paginateFull\":1,\"maxPages\":25,\"at\":\"$(date -Iseconds)\",\"pid\":$$}" | tee -a "$LOG"

run_logged() {
  # Capture npm status; don't let tee/pipefail mask or false-fail the step.
  local out="$1"; shift
  set +e +o pipefail
  "$@" 2>&1 | tee "$out"
  local st=${PIPESTATUS[0]}
  set -e -o pipefail
  return "$st"
}

run_brand() {
  local brand="$1" slug="$2"
  echo "{\"event\":\"brand_queue_start\",\"brand\":\"$brand\",\"at\":\"$(date -Iseconds)\"}" | tee -a "$LOG"

  if ! run_logged ".tmp/flipkart-${slug}-deep-discover.log" bash scripts/flipkart-brand-deep-discover.sh "$brand"; then
    echo "{\"event\":\"brand_discover_failed\",\"brand\":\"$brand\",\"at\":\"$(date -Iseconds)\"}" | tee -a "$LOG"
    return 1
  fi

  local pids=0 var=0
  [[ -f ".tmp/flipkart-${slug}-deep-pids.jsonl" ]] && pids=$(wc -l < ".tmp/flipkart-${slug}-deep-pids.jsonl" | tr -d ' ')
  [[ -f ".tmp/flipkart-${slug}-deep-variant-pids.jsonl" ]] && var=$(wc -l < ".tmp/flipkart-${slug}-deep-variant-pids.jsonl" | tr -d ' ')
  echo "{\"event\":\"brand_discover_done\",\"brand\":\"$brand\",\"pids\":$pids,\"variants\":$var}" | tee -a "$LOG"

  if [[ "$var" -le 0 ]]; then
    echo "{\"event\":\"brand_probe_skipped\",\"brand\":\"$brand\",\"reason\":\"no_variants\"}" | tee -a "$LOG"
    return 1
  fi

  echo "{\"event\":\"brand_queue_probe_start\",\"brand\":\"$brand\"}" | tee -a "$LOG"
  if ! run_logged ".tmp/flipkart-${slug}-deep-probe.log" \
      ./node_modules/.bin/tsx --env-file=.env scripts/flipkart-catalog-supercoin-probe.ts \
        --pids-file ".tmp/flipkart-${slug}-deep-variant-pids.jsonl" --concurrency 96 --retries 4; then
    echo "{\"event\":\"brand_probe_failed\",\"brand\":\"$brand\"}" | tee -a "$LOG"
    return 1
  fi

  cp -f .tmp/catalog-supercoin-probe-hits.jsonl ".tmp/flipkart-${slug}-deep-hits.jsonl" 2>/dev/null || true
  cp -f .tmp/catalog-supercoin-probe-summary.json ".tmp/flipkart-${slug}-deep-probe-summary.json" 2>/dev/null || true

  node --env-file=.env -e "
const fs=require('fs'); const {Client}=require('pg');
const slug=process.argv[1];
(async()=>{
  const hitsPath='.tmp/flipkart-'+slug+'-deep-hits.jsonl';
  const hits=fs.existsSync(hitsPath)?fs.readFileSync(hitsPath,'utf8').trim().split(/\n/).filter(Boolean).map(l=>JSON.parse(l)):[];
  const c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});
  await c.connect();
  const r=await c.query('select product_id from flipkart_manual_supercoin_watches');
  const known=new Set(r.rows.map(x=>x.product_id));
  await c.end();
  const gt50=hits.filter(h=>(h.percent||0)>50 || h.banner);
  const neu=gt50.filter(h=>!known.has(h.productId));
  console.log(JSON.stringify({event:'brand_probe_summary',brand:slug,hits:gt50.length,newVsNeon:neu.length,alreadyInNeon:gt50.length-neu.length}));
  for (const h of neu.sort((a,b)=>(b.percent||0)-(a.percent||0)).slice(0,15)) {
    console.log([h.percent, h.productId, (h.title||'').slice(0,50)].join(' | '));
  }
})().catch(e=>{console.error(e); process.exitCode=1;});
" "$slug" | tee -a "$LOG"

  echo "{\"event\":\"brand_queue_brand_done\",\"brand\":\"$brand\",\"at\":\"$(date -Iseconds)\"}" | tee -a "$LOG"
}

set -e
run_brand "Timex" "timex"
run_brand "Fossil" "fossil"
run_brand "Casio" "casio"
echo "{\"event\":\"queue_all_done\",\"at\":\"$(date -Iseconds)\"}" | tee -a "$LOG"
exit_reason="clean"
