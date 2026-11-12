# DealRadar Monitor

DealRadar is a Next.js + PostgreSQL workspace for deal research and Flipkart SuperCoins / gold monitoring. The dashboard combines:

- **Source intelligence** — X account monitoring, post review, ExtraPe affiliate drafts, local Ollama rewrites
- **Flipkart deal intelligence** — Assured SuperCoins, Manual SuperCoins (Telegram stock alerts), pincode stock
- **Gold intelligence** — multi-store 24K catalogue watch + Myntra BLINKDEAL monitor

Production Manual SuperCoins workers typically run on an Oracle Always Free VM against shared Neon Postgres. Mac UI and VM workers must use the same `DATABASE_URL`.

## Dashboard views

| Nav item | What it does |
| --- | --- |
| Post feed / Approved / Sources | Review X posts, shortlist, manage monitored accounts |
| Assured SuperCoins | Deals from the saved watch-target list; UI shows cashback **> 50%** of price |
| Manual SuperCoins | Hand-picked watches; add only when yellow banner is present; auto scan + Telegram |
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
| VM ops / live logs | `VM_HOST`, `SSH_KEY` (used by cookie sync + `/api/vm-logs`) |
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

## npm scripts (reference)

| Script | Purpose |
| --- | --- |
| `npm run dev` / `build` / `start` | Next.js app |
| `npm run db:migrate` / `db:seed` / `db:resolve-links` | Schema + optional demo + `t.co` backfill |
| `npm run worker` | X timeline poller (Agent Reach) |
| `npm run worker:blinkdeal` | Myntra BLINKDEAL monitor |
| `npm run scan:flipkart-supercoins:http` | Assured SuperCoins HTTP refresh → `.dealradar/flipkart-target-supercoins.json` |
| `npm run scan:flipkart-manual-supercoins` | One Manual SuperCoins pass (banner + stock) |
| `npm run scan:flipkart-manual-supercoins:loop` | Continuous Manual scan loop (production) |
| `npm run telegram:poll` | Telegram **View locations** long-poller (production) |
| `npm run telegram:test` | Send a test Telegram message |
| `npm run affiliate:manual-supercoins` | Backfill Extrape links for Manual watches |
| `npm run flipkart:export-cookie` | Export Flipkart cookie from local Chrome profile |
| `npm run flipkart:sync-cookie-vm` | Push cookie to VM `.env` and restart scan loop |
| `npm run oci:vm:start` / `stop` / `status` | Soft-start / soft-stop / status the Oracle Compute VM (`scripts/oci-vm-ctl.sh`) |
| `npm run oci:workers:start` / `stop` / `status` | Cutover scan+poll Mac ↔ VM (`scripts/oci-vm-workers.sh`) |
| `npm run scan:flipkart-pincodes` | CLI pincode stock (`scripts/flipkart-pincode-stock.py`) |
| `npm run scan:gold-catalogue-watch` | Gold catalogue watcher |
| `npm run scan:multistore-gold` | Independent multi-store 24K gold POC |
| `npm run backend:flipkart-supercoins` | Python Scrapling API on `:8091` |
| `npm run lint` / `typecheck` / `test` / `test:python` | Checks |

---

## Manual SuperCoins (primary production path)

Hand-picked Flipkart products. A watch is **added** only when the yellow SuperCoins banner is present. Eligibility for alerts:

- logged-in session (`session === 'in'`)
- banner present
- SuperCoins cashback **> 50%** of price

### Behaviour

- Scans every **active** watch (eligible and not). When the offer drops, the row stays: `eligible = false`, `has_banner = false`.
- The catalogue UI currently lists **banner** watches (`has_banner`); non-banner rows remain in Neon and keep scanning.
- Stock uses normal Flipkart pincode workers; pins + seller are stored for Telegram DMs.
- Telegram channel alert fires when an **eligible** watch goes newly in stock (seller-matched pins). Restocks use a “Back in stock” header only after a prior notify.
- Catalogue / Pincode stock **Post to Telegram**: live Flipkart city-pin stock pass; posts to the channel only if seller-matched pins are in stock (success/fail toast). Pincode page button sits next to Stop.
- **View locations** (inline button):
  - success → DM pin list + toast `Locations sent to your DM.` (no `?start=` redirect on success)
  - bot never started → open `t.me/<bot>?start=view_locations`
  - not eligible → alert `SuperCoins offer is no longer eligible on this product.`
  - no pins yet → `No locations saved yet. Wait for the next scan.`

### Production workers (Oracle VM)

| Process | Command | Log |
| --- | --- | --- |
| Telegram poller | `npm run telegram:poll` | `/tmp/telegram-poll.log` |
| Scan loop | `npm run scan:flipkart-manual-supercoins:loop` | `/tmp/manual-scan-loop.log` |

Defaults: `MANUAL_SUPERCOIN_SCAN_INTERVAL_MS=60000`, `MANUAL_SUPERCOIN_STOCK_WORKERS=3` on small VMs. Prefer `FLIPKART_COOKIE` on the VM (no Chrome profile).

Live log UI: Manual SuperCoins panel → VM logs, or `GET /api/vm-logs?source=scan|poll` (SSH tail / SSE). Requires `VM_HOST` + `SSH_KEY`.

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

### Worker cutover Mac ↔ VM (scan + Telegram poll)

`oci:workers:*` moves **both** scan-loop and telegram-poll between hosts so only one Telegram poller owns `getUpdates`.

| Command | Effect |
| --- | --- |
| `npm run oci:workers:start` | **→ VM:** stop Mac scan+poll, then start both on the VM |
| `npm run oci:workers:stop` | **→ Mac:** stop VM scan+poll, then start both on Mac (LaunchAgent scan + nohup poll) |
| `npm run oci:workers:status` | Short line per host: `scan=up/down` + `poll=up/down` (pids) |

Same script: `./scripts/oci-vm-workers.sh start|stop|status`.

`start` needs the Compute instance **RUNNING** (`npm run oci:vm:start` first). `stop` still starts Mac even if the VM is already powered off / SSH fails. Override host/key via `VM_HOST` / `SSH_KEY` (or `.env`).

Logs: VM `/tmp/manual-scan-loop.log` + `/tmp/telegram-poll.log`; Mac `/tmp/manual-scan-loop.log` + `.dealradar/telegram-bot-poll.log`.

Typical night / morning:

```bash
# night → OCI
npm run oci:vm:start
npm run oci:workers:start

# morning → Mac (then optionally power off the box)
npm run oci:workers:stop
npm run oci:vm:stop
```

### Cookie refresh (Mac → VM)

```bash
# Mac, repo root — needs logged-in .scrapling/flipkart-profile
npm run flipkart:sync-cookie-vm
```

Exports cookie, updates VM `FLIPKART_COOKIE`, restarts the scan loop. Override host/key via `VM_HOST` / `SSH_KEY` (defaults `ubuntu@130.210.34.20`, `~/.ssh/id_ed25519`).

### Key code

- UI: `src/components/manual-supercoins-panel.tsx`
- API: `/api/flipkart-manual-supercoins`, `/api/telegram/poll`, `/api/vm-logs`
- Lib: `src/lib/manual-supercoin-watches.ts`, `manual-supercoin-notify.ts`, `manual-supercoin-telegram-pins.ts`, `manual-supercoin-affiliate.ts`
- Scripts: `scripts/flipkart-manual-supercoin-scan.ts`, `manual-supercoin-scan-loop.ts`, `telegram-bot-poll.ts`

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

Refresh cookie from Mac: `npm run flipkart:sync-cookie-vm`. Check `/tmp/manual-scan-loop.log` and VM logs in the Manual SuperCoins panel.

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

- Repo: DealRadar-Monitor (branch feat/goal-deals or current working branch).
- Shared DB: Neon Postgres via DATABASE_URL (direct host, not -pooler).
- Oracle VM (default ubuntu@130.210.34.20, SSH ~/.ssh/id_ed25519).
- Start/stop VM: npm run oci:vm:start|stop|status (scripts/oci-vm-ctl.sh; needs oci CLI).
- Worker cutover: npm run oci:workers:start (→ VM, stops Mac) | stop (→ Mac, stops VM) | status.
- VM workers that must stay up when on OCI:
  1) npm run telegram:poll → /tmp/telegram-poll.log
  2) npm run scan:flipkart-manual-supercoins:loop → /tmp/manual-scan-loop.log
- VM uses FLIPKART_COOKIE. Mac profile: .scrapling/flipkart-profile.
- Cookie refresh from Mac: npm run flipkart:sync-cookie-vm
- Only one telegram poller globally — oci:workers cutover enforces Mac ↔ VM.
- Manual SuperCoins: scan all active watches; eligible flips false when offer drops (row kept).
- UI list is banner-filtered; Neon still holds non-banner watches.
- View locations: DM pins; not eligible → "SuperCoins offer is no longer eligible on this product."
- Live logs: /api/vm-logs?source=scan|poll (needs VM_HOST + SSH_KEY).
- Do not print or commit secrets (.env, cookies, tokens, GIT_PASS).
- Key paths: manual-supercoins-panel, /api/flipkart-manual-supercoins, migrations 012–016,
  telegram-bot-poll.ts, manual-supercoin-telegram-pins.ts.

Task: <what you need>
```
