# DealRadar Monitor

DealRadar is a Next.js + PostgreSQL workspace for deal research and Flipkart SuperCoins / gold monitoring. The dashboard combines:

- **Source intelligence** — X account monitoring, post review, ExtraPe affiliate drafts, local Ollama rewrites
- **Flipkart deal intelligence** — Assured SuperCoins, Manual SuperCoins (Telegram stock alerts), pincode stock
- **Gold intelligence** — multi-store 24K catalogue watch + Myntra BLINKDEAL monitor

Production Manual SuperCoins workers typically run on an Oracle Always Free VM against shared Neon Postgres. Mac UI and VM workers must use the same `DATABASE_URL`.

### Live VM stack (current)

| pm2 process | Role |
| --- | --- |
| `dealradar-probe-1` | Buy-box availability probe shard **worker-1** (`--worker=worker-1`) |
| `dealradar-probe-2` | Buy-box availability probe shard **worker-2** (`--worker=worker-2`) |
| `dealradar-poll` | Telegram bot long-poll (`View locations`, etc.) |
| `dealradar-affiliate-switch` | Manual SuperCoins affiliate link maintenance |
| `dealradar-catalogue` | Gold / Blinkdeal catalogue HTTP API (`:3000`) |
| `blinkdeal_tele_notify_poll` | Blinkdeal status → Telegram channel alerts |

**Not in the live stack:** legacy MSC catalogue scan (`dealradar-scan` / `manual-supercoin-scan-loop`). Do not start or count it; npm entrypoints were removed. Full codebase removal is planned later.

Probe concurrency: `AVAILABILITY_PROBE_CONCURRENCY` in VM `.env` (e.g. `32`) → each shard uses ~half (`ceil(N/2)`, override with `AVAILABILITY_PROBE_SHARD_CONCURRENCY`). Shard id is CLI-only (`--worker=`); **do not** set `AVAILABILITY_PROBE_WORKER` in shared `.env`. Dual pm2 helper: `scripts/pm2-probe-shards.example.sh`. Rebalance DB shards: `npm run probe:rebalance-workers`. Health: `scripts/vm-health-check.sh` (ignores `dealradar-scan`).

## Dashboard views

| Nav item | What it does |
| --- | --- |
| Post feed / Approved / Sources | Review X posts, shortlist, manage monitored accounts |
| Assured SuperCoins | Deals from the saved watch-target list; UI shows cashback **> 50%** of price |
| Manual SuperCoins | Hand-picked watches; add only when yellow banner is present; buy-box probe + Telegram |
| Buy-box probe | Live dual-worker progress (VM SSH + local Mac status); in-stock when SuperCoins cashback **> 50%** and Notify Me is off |
| Pincode stock | Paste a Flipkart URL → city/pincode deliverability (Flipkart / Minutes channels) |
| Gold catalogue | Live 24K catalogue scan: price, stock, ₹/g vs threshold |

## Local start

Requirements: Node.js 20.9+, npm, Docker Desktop. Python `.venv` is needed for Scrapling / gold / some Flipkart scripts.

```bash
cp .env.example .env
docker compose up -d
npm install
npm run db:migrate
npm run db:seed       # optional demo records
npm run dev
```

Open http://localhost:3000.

For live X collection (optional):

```bash
# Install/authenticate Agent Reach Twitter, then:
npm run worker
```

## Configuration

Full variable list lives in `.env.example`. Common groups:

| Area | Key variables |
| --- | --- |
| Database | `DATABASE_URL` (Neon direct host preferred for long workers; avoid `-pooler`) |
| Writes in production | `APP_ADMIN_TOKEN` → send as `x-dealradar-admin-token` |
| X worker | `AGENT_REACH_COMMAND`, `DEFAULT_POLL_INTERVAL_SECONDS`, `SOCIAL_*` |
| ExtraPe | `EXTRAPE_ACCESS_TOKEN`, `EXTRAPE_REMEMBER_ME_TOKEN`, optional `EXTRAPE_COOKIE` |
| Ollama AI | `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `AI_TIMEOUT_MS` |
| Manual SuperCoins + Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (`-100…`), `FLIPKART_COOKIE`, `MANUAL_SUPERCOIN_*`, `APP_PUBLIC_BASE_URL`, `EARNLY_AUTH_TOKEN` (primary Flipkart affiliate; ExtraPe fallback) |
| Availability probe | `AVAILABILITY_PROBE_TELEGRAM`, `AVAILABILITY_PROBE_CONCURRENCY`, optional `AVAILABILITY_PROBE_SHARD_CONCURRENCY` (CLI `--worker=` for dual shards; see `.env.example`) |
| VM ops / live logs | `VM_HOST`, `SSH_KEY` (used by cookie sync + `/api/vm-logs` + VM probe panel) |
| Assured / Scrapling | `FLIPKART_SCRAPLING_*` |
| Gold catalogue | `GOLD_CATALOGUE_*`, `GOLD_DEALS_*` |
| BLINKDEAL | `BLINKDEAL_*` |
| WealthyDimes cache | `WEALTHYDIMES_*` |

Never commit secrets, cookies, or tokens. Never expose them as `NEXT_PUBLIC_*`. Restart Next.js / workers after `.env` changes.

## Data model

SQL migrations live in `db/migrations/` and are tracked in `schema_migrations`.

| Migrations | Domain |
| --- | --- |
| `001`–`005` | Sources, posts, links, reviews, drafts, poll runs, feed indexes |
| `006` | BLINKDEAL monitor |
| `007`–`009` | Cached SuperCoin deals + affiliate link state |
| `010`–`011` | Flipkart product catalogue + offer search |
| `012`–`016` | Manual SuperCoins watches, stock/pins, scan progress, Telegram notify state, Extrape affiliates |
| `028` | Availability-probe shard column `probe_worker` (`worker-1` \| `worker-2`) |

## npm scripts (reference)

| Script | Purpose |
| --- | --- |
| `npm run dev` / `build` / `start` | Next.js app |
| `npm run db:migrate` / `db:seed` / `db:resolve-links` | Schema + optional demo + `t.co` backfill |
| `npm run worker` | X timeline poller (Agent Reach) |
| `npm run worker:blinkdeal` / `worker:blinkdeal:cart` / `worker:blinkdeal:status-notify` | Myntra Blinkdeal workers |
| `npm run scan:flipkart-supercoins:http` | Assured SuperCoins HTTP refresh → `.dealradar/flipkart-target-supercoins.json` |
| `npm run telegram:poll` | Telegram **View locations** long-poller (production) |
| `npm run telegram:test` | Send a test Telegram message |
| `npm run affiliate:manual-supercoins` | Backfill Earnly/ExtraPe links for Manual watches |
| `npm run probe:rebalance-workers` | Rebalance Manual watches across probe shards |
| `npm run flipkart:export-cookie` | Export Flipkart cookie from local Chrome profile |
| `npm run flipkart:sync-cookie-vm` | Push cookie to VM `.env` (restart probe shards after if buy-box signals look logged-out) |
| `npm run oci:vm:start` / `stop` / `status` | Soft-start / soft-stop / status the Oracle Compute VM (`scripts/oci-vm-ctl.sh`) |
| `npm run oci:workers:start` / `stop` / `status` | Legacy Mac ↔ VM cutover helper (poll only on VM start; MSC scan not started) |
| `npm run scan:flipkart-pincodes` | CLI pincode stock (`scripts/flipkart-pincode-stock.py`) |
| `npm run scan:gold-catalogue-watch` | Gold catalogue watcher |
| `npm run scan:multistore-gold` | Independent multi-store 24K gold POC |
| `npm run backend:flipkart-supercoins` | Python Scrapling API on `:8091` |
| `npm run lint` / `typecheck` / `test` / `test:python` | Checks |

---

## Manual SuperCoins (primary production path)

Hand-picked Flipkart products. A watch is **added** only when the yellow SuperCoins banner is present. Live buyability is tracked by the **availability probe** (not the old full-catalogue MSC scan).

### Buy-box probe (live)

Continuous dual-shard loop on the VM (`dealradar-probe-1` / `dealradar-probe-2`):

- Loads active watches with scan alerts on, filtered by `probe_worker` (`worker-1` \| `worker-2`).
- Per SKU: Flipkart PDP buy-box signals — SuperCoins banner **> 50%**, Notify Me, Change address.
- **Buyable somewhere** = banner on + Notify Me off (UI “In stock”).
- Optional Telegram from the probe when `AVAILABILITY_PROBE_TELEGRAM=on` (debounce via `notify_debounce` / env).
- Dashboard **Buy-box probe** panel: VM via SSH merge of both shard JSON reports; Mac reads local `.dealradar/manual-supercoin-availability-probe.worker-*.json` when present.
- Reports are written **atomically**; UI shows Worker 1 / Worker 2 progress bars. Dual mode only when **both** shard files exist (a lone leftover shard must not mask legacy monolith JSON).

Start / replace shards on the VM (after `git pull` + `npm run db:migrate`):

```bash
bash scripts/pm2-probe-shards.example.sh
# logs: /tmp/availability-probe-worker-1.log  /tmp/availability-probe-worker-2.log
```

Single-process fallback (all watches, no `--worker=`): only if you intentionally leave dual mode — delete both shard report/pid files first, and do not set `AVAILABILITY_PROBE_WORKER` in `.env`.

### Behaviour (catalogue + Telegram)

- Catalogue UI lists watches; mute per-SKU scan alerts from the probe panel.
- Stock pins + seller remain for Telegram DMs (**View locations**).
- Telegram channel alerts: probe path (when enabled) and/or manual **Post to Telegram** from the probe table.
- **View locations** (inline button):
  - success → DM pin list + toast `Locations sent to your DM.` (no `?start=` redirect on success)
  - bot never started → open `t.me/<bot>?start=view_locations`
  - not eligible → alert `SuperCoins offer is no longer eligible on this product.`
  - no pins yet → `No locations saved yet. Wait for the next probe pass.`

### Production workers (Oracle VM)

| pm2 name | Command / entry | Log |
| --- | --- | --- |
| `dealradar-probe-1` | `tsx --env-file=.env scripts/flipkart-manual-supercoin-availability-probe.ts --worker=worker-1` | `/tmp/availability-probe-worker-1.log` |
| `dealradar-probe-2` | same with `--worker=worker-2` | `/tmp/availability-probe-worker-2.log` |
| `dealradar-poll` | `npm run telegram:poll` | `/tmp/telegram-poll.log` |
| `dealradar-affiliate-switch` | affiliate switcher | pm2 logs |
| `dealradar-catalogue` | catalogue HTTP | pm2 logs |
| `blinkdeal_tele_notify_poll` | `npm run worker:blinkdeal:status-notify` | pm2 logs |

Prefer `FLIPKART_COOKIE` on the VM (quoted full cookie; truncated `T=…` alone breaks banners). Live poll logs: `GET /api/vm-logs?source=poll` (SSH). Probe status: Buy-box probe panel / `GET /api/flipkart-availability-probe/vm`.

### Start / stop the Oracle VM (OCI CLI)

Requires [OCI CLI](https://docs.oracle.com/en-us/iaas/Content/API/SDKDocs/cliinstall.htm) installed and authenticated (`~/.oci/config`). From the Mac repo root:

```bash
npm run oci:vm:status   # display-name + lifecycle-state
npm run oci:vm:stop     # soft-stop; waits until STOPPED
npm run oci:vm:start    # soft-start; waits until RUNNING
```

Same script: `./scripts/oci-vm-ctl.sh start|stop|status`.

Optional overrides (env or `.env`): `OCI_INSTANCE_ID`, `OCI_REGION` (default `ap-mumbai-1`), `OCI_WAIT_SECONDS` (default `300`). The script defaults to the current Mumbai E3.Flex box (`130.210.34.20`). Soft-stop keeps the boot volume and public IP association; billing for OCPU/memory pauses while STOPPED.

Power the box with `oci:vm:*`, then cut workers over with `oci:workers:*` (below).

### Worker cutover Mac ↔ VM (legacy helper)

`oci:workers:*` is a cutover helper for Telegram poll (and historically MSC scan). **VM start no longer starts `dealradar-scan`.** Prefer keeping dual probe shards + poll on the VM as documented above; use `scripts/vm-health-check.sh` to verify.

| Command | Effect |
| --- | --- |
| `npm run oci:workers:start` | **→ VM:** stop Mac helpers, start `dealradar-poll` on VM (does **not** start MSC scan) |
| `npm run oci:workers:stop` | **→ Mac:** stop VM poll/scan leftovers, start Mac helpers |
| `npm run oci:workers:status` | Short host status line |

Same script: `./scripts/oci-vm-workers.sh start|stop|status`. Override host/key via `VM_HOST` / `SSH_KEY` (or `.env`).

### Cookie refresh (Mac → VM)

```bash
# Mac, repo root — needs logged-in .scrapling/flipkart-profile
npm run flipkart:sync-cookie-vm
```

Exports cookie and updates VM `FLIPKART_COOKIE`. After sync, restart probe shards if buy-box banners look logged-out (`pm2 restart dealradar-probe-1 dealradar-probe-2`). Override host/key via `VM_HOST` / `SSH_KEY` (defaults `ubuntu@130.210.34.20`, `~/.ssh/id_ed25519`).

### Key code

- UI: `src/components/manual-supercoins-panel.tsx`, `src/components/availability-probe-panel.tsx`
- API: `/api/flipkart-manual-supercoins`, `/api/flipkart-availability-probe`, `/api/flipkart-availability-probe/vm`, `/api/vm-logs`
- Lib: `src/lib/manual-supercoin-watches.ts`, `manual-supercoin-availability-probe.ts`, `manual-supercoin-notify.ts`, `manual-supercoin-telegram-pins.ts`, `manual-supercoin-affiliate.ts`, `vm-logs.ts`
- Scripts: `scripts/flipkart-manual-supercoin-availability-probe.ts`, `pm2-probe-shards.example.sh`, `rebalance-probe-workers.ts`, `telegram-bot-poll.ts`, `vm-health-check.sh`

---

## Assured SuperCoins

Saved watch targets (e.g. `data/flipkart-watch-targets.json`) are scanned over HTTP with an authenticated Flipkart cookie/session. Results land in `.dealradar/flipkart-target-supercoins.json`. The dashboard reads `/api/flipkart-target-supercoins`. Only deals with cashback **> 50%** are shown as Assured deals.

```bash
npm run scan:flipkart-supercoins:http -- --targets data/flipkart-watch-targets.json
# or brand / --all modes — see scripts/flipkart-supercoin-refresh.ts
```

Related: Scrapling catalogue crawler + Python API (`npm run backend:flipkart-supercoins`, `/api/flipkart-supercoin-watches`, `/api/flipkart-catalog`) persist broader product state in `flipkart_catalog_*` tables.

---

## Pincode stock

Dashboard **Pincode stock** calls `/api/flipkart-pincode-stock` (and `/stop`). CLI:

```bash
npm run scan:flipkart-pincodes -- "<flipkart-product-url>" --channel flipkart
npm run scan:flipkart-minutes-qcm -- "<url>"   # Minutes / QCM places
```

Optional proxies: `FLIPKART_HTTP_PROXIES` / `FLIPKART_HTTP_PROXIES_FILE`. Eligibility helper: `/api/flipkart-supercoin-eligibility`.

---

## Gold catalogue & multi-store gold

**Gold catalogue** UI drives `/api/gold-catalogue-watch` and related gold deal proxies. Threshold/rate env: `GOLD_CATALOGUE_*`.

Independent multi-store 24K POC (no Postgres writes):

```bash
npm run scan:multistore-gold
```

Sites include Flipkart, Amazon.in, Tata CLiQ, Myntra, AJIO, Blinkit, Instamart, Zepto, Shopsy. Output: `.dealradar/multistore-24k-gold.json`.

---

## X monitoring, affiliates, AI

### Worker

`AgentReachProvider` runs `agent-reach twitter tweets username --limit N`, claims due sources with `FOR UPDATE SKIP LOCKED`, upserts posts/links, advances cursors only after persistence. Failures use backoff. Configure Agent Reach Twitter auth (`TWITTER_AUTH_TOKEN`, `TWITTER_CT0`) per Agent Reach docs. This is a POC-scale poller, not a guaranteed production feed.

### Affiliate drafting

1. Open a post → **Create post**
2. Convert links via ExtraPe (server-side) or paste affiliate URLs
3. Pick a Tapworthy format, optional Ollama rewrite, approve draft
4. Copy / open X composer — DealRadar does not publish

ExtraPe uses an undocumented endpoint; keep manual paste as fallback. Capture `accesstoken` / `remembermetoken` from DevTools into `.env` — never paste into chat or git.

### Local AI (Ollama)

```bash
brew install ollama && brew services start ollama
ollama pull qwen3.5:4b
```

Server validates affiliate URLs, `#Affiliate`, length, and unsafe phrasing. Editorial gates (price-history verdict, post potential) still apply before approve.

---

## Myntra BLINKDEAL

```bash
npm run db:migrate
npm run worker:blinkdeal
```

Reads logged-out gold-coin catalogue metadata; optional anonymous cart coupon signal via `BLINKDEAL_CART_*` (off by default). Advisory lock + persisted state avoid duplicate activation alerts. Alerts stay inside DealRadar (ntfy on repeated failures); Telegram is not used here.

---

## Cached WealthyDimes SuperCoin feed

`GET /api/supercoin-deals` → PostgreSQL cache → WealthyDimes only when stale. Set `WEALTHYDIMES_BEARER_TOKEN`. Affiliate conversion during refresh uses ExtraPe; pending/failed products stay non-clickable until ready.

---

## Flipkart SuperCoins Playwright POCs

```bash
npm run poc:flipkart-supercoins          # single product, persistent Chrome profile
npm run scan:flipkart-supercoins -- "watches for men"
```

Profile: `.playwright/flipkart-profile` (gitignored). Sanitized samples under `samples/`. Cookies/headers/raw bodies are never stored.

---

## Checks

```bash
npm run lint
npm run typecheck
npm test
npm run test:python   # needs .venv
npm run build
```

CI runs lint, typecheck, test, and build. Tests mock providers; they do not need X/ExtraPe credentials.

---

## Troubleshooting

### Dashboard cannot connect to PostgreSQL

```bash
docker compose up -d
npm run db:migrate
docker compose ps
```

### Manual SuperCoins / Flipkart session issues on VM

Refresh cookie from Mac: `npm run flipkart:sync-cookie-vm`, then `pm2 restart dealradar-probe-1 dealradar-probe-2`. Check `/tmp/availability-probe-worker-1.log` / `-2.log` and the Buy-box probe panel.

### Telegram View locations

- Confirm `npm run telegram:poll` is running and `TELEGRAM_CHAT_ID` includes the leading `-` for channels (`-100…`).
- Users must **Start** the bot once for DMs.
- Not eligible watches return the eligibility alert (no DM).

### ExtraPe 401/403

Refresh session headers in `.env`, restart Next.js. Never reuse leaked credentials.

### ExtraPe 502 / no converted link

Unsupported retailer, image URL, already-affiliate URL, or Amazon tag missing under ExtraPe Converter settings. Test:

```bash
curl -sS -X POST http://127.0.0.1:3000/api/affiliate/convert \
  -H 'content-type: application/json' \
  --data '{"url":"https://www.flipkart.com/example-product"}'
```

### Ollama not running / AI timeout

```bash
brew services start ollama
curl -sS http://127.0.0.1:11434/api/tags
```

Cold start can take a while (~4 GB). Warm generation is much faster. Lower-memory fallback: `OLLAMA_MODEL=qwen3.5:2b`.

### Agent Reach not found / no X posts

Set `AGENT_REACH_COMMAND` to the absolute binary path. Confirm sources are enabled and `npm run worker` is running separately from Next.js.

### Port 3000 already in use

Confirm the existing process is this repo before starting another `next dev`. Restart after `.env` changes.

---

## AI operator prompt

Paste when asking an AI to operate this stack:

```text
DealRadar ops context:

- Repo: DealRadar-Monitor (usually main).
- Shared DB: Neon Postgres via DATABASE_URL (direct host, not -pooler).
- Oracle VM (default ubuntu@130.210.34.20, SSH ~/.ssh/id_ed25519). E3.Flex 2 OCPU / 8 GiB typical.
- Start/stop VM: npm run oci:vm:start|stop|status (scripts/oci-vm-ctl.sh; needs oci CLI).
- Live VM stack (pm2): dealradar-probe-1, dealradar-probe-2, dealradar-poll,
  dealradar-affiliate-switch, dealradar-catalogue, blinkdeal_tele_notify_poll.
- Do NOT start or count dealradar-scan (legacy MSC catalogue scan — removed from npm scripts).
- Dual probe: bash scripts/pm2-probe-shards.example.sh
  logs /tmp/availability-probe-worker-1.log and -2.log
  CLI --worker= only; never AVAILABILITY_PROBE_WORKER in shared .env
  AVAILABILITY_PROBE_CONCURRENCY (e.g. 32) → ~half per shard
- Health: ./scripts/vm-health-check.sh (ignores dealradar-scan)
- Deploy: commit → push → VM git pull (GIT_USER/GIT_PASS in VM .env) → restart only what changed
- VM uses FLIPKART_COOKIE (full quoted cookie). Cookie refresh: npm run flipkart:sync-cookie-vm then restart probes.
- Only one telegram poller globally.
- Buy-box probe UI: /api/flipkart-availability-probe/vm (SSH merge both shards).
- View locations: DM pins via telegram:poll.
- Do not print or commit secrets (.env, cookies, tokens, GIT_PASS).
- Ops memory: local MEMORY.md (gitignored) + .cursor/rules/dealradar-ops-memory.mdc

Task: <what you need>
```
