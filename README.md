# DealRadar Monitor

A database-backed deal-source monitoring dashboard for X accounts. The Next.js app serves the review workspace; a separate Node worker polls account timelines through Agent Reach's Twitter tooling.

## Local start

Requirements: Node.js 20.9+, npm, and Docker Desktop.

```bash
cp .env.example .env
docker compose up -d
npm install
npm run db:migrate
npm run db:seed       # optional: clearly marked illustrative demo records
npm run dev
```

Open http://localhost:3000. Demo records are only created by `npm run db:seed`; the application does not silently fall back to browser-only data.

Install and authenticate Agent Reach's Twitter channel, then start the worker independently:

```bash
npm run worker
```

## Configuration

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string. |
| `APP_DATA_MODE` | `database` (default) or explicit local `demo` mode. |
| `DEFAULT_POLL_INTERVAL_SECONDS` | Default source interval; `300` is five minutes. |
| `WORKER_CONCURRENCY` / `POLL_BATCH_SIZE` / `POLL_LEASE_SECONDS` | Worker scheduling and leasing controls. The default concurrency is `1`, so active sources are polled sequentially. |
| `AGENT_REACH_COMMAND` | Agent Reach executable; defaults to `agent-reach`. |
| `SOCIAL_FETCH_TIMEOUT_MS` | Timeout for one timeline command. |
| `SOCIAL_MAX_POSTS_PER_POLL` | Posts requested per account; the POC default is `1`. |
| `APP_ADMIN_TOKEN` | Required to enable production write endpoints. A real application identity/session should replace this simple deployment gate. |
| `EXTRAPE_ACCESS_TOKEN` | ExtraPe session token used only by the server-side link converter. |
| `EXTRAPE_REMEMBER_ME_TOKEN` | Optional ExtraPe `rm` session value. |
| `EXTRAPE_COOKIE` | Optional complete Cookie header fallback; keep it only in `.env`. |
| `EXTRAPE_CONVERT_URL` | ExtraPe conversion endpoint; defaults to `/handler/convertText`. |
| `OLLAMA_BASE_URL` | Local Ollama server; defaults to `http://127.0.0.1:11434`. |
| `OLLAMA_MODEL` | Local generation model; defaults to `qwen3.5:4b`. |
| `AI_TIMEOUT_MS` | Maximum rewrite time; defaults to 15 seconds to allow a cold local model start. |
| `BLINKDEAL_SOURCE_URL` | Logged-out Myntra gold catalogue used for product and coupon metadata. |
| `BLINKDEAL_CART_API_ENABLED` | Enables the anonymous-cart coupon applicability signal; defaults to `false` until a working anonymous session is configured. |
| `BLINKDEAL_CART_API_URL` | Myntra coupon edit/applicability endpoint captured from the public web client. |
| `BLINKDEAL_CART_COOKIE` | Optional anonymous browser Cookie header. No Myntra account login is required; never commit this value. |
| `BLINKDEAL_*_POLL_INTERVAL_MS` | Normal, active and error polling intervals. Minimum is 15 seconds. |
| `BLINKDEAL_MAX_BACKOFF_MS` / `BLINKDEAL_TIMEOUT_MS` | Rate-limit/error backoff ceiling and request timeout. |
| `WEALTHYDIMES_BEARER_TOKEN` | Server-only bearer token used to refresh the cached Flipkart SuperCoin deal feed. |
| `WEALTHYDIMES_API_URL` / `WEALTHYDIMES_TIMEOUT_MS` / `WEALTHYDIMES_CACHE_TTL_SECONDS` | WealthyDimes backend URL, request timeout and PostgreSQL cache freshness window. |
| `GOLD_DEALS_API_URL` / `GOLD_DEALS_TIMEOUT_MS` | Server-only live gold-deal catalogue endpoint and timeout. Results are validated and proxied without being persisted. |

The ExtraPe endpoint is undocumented and may change. Never expose these values through `NEXT_PUBLIC_*`, commit them, or paste them into logs. Restart the Next.js process after refreshing credentials.

## Data model

SQL migrations live in `db/migrations/`. The schema contains:

- `monitored_sources` — account configuration, X user IDs as strings, cursors, polling schedules, failure state, and recoverable leases.
- `monitored_posts` — X/manual posts with a unique X post ID and original URL.
- `post_links` — normalized outbound URLs, unique per post.
- `post_reviews` — one persistent `new`, `shortlisted`, or `rejected` decision per post.
- `post_drafts` — up to four approved affiliate-link pairs, wording template, provider, and final post copy.
- `poll_runs` — timing, HTTP/rate-limit state, insertion totals, and returned-resource metadata.

Migrations are explicit and tracked in `schema_migrations`; no runtime schema synchronization is used.

## API and worker behavior

The UI reads `/api/sources`, `/api/posts`, and `/api/monitoring/stats`, and persists imports, source changes, and reviews through server routes. API input is validated with Zod. In production, write requests are rejected unless `APP_ADMIN_TOKEN` is configured and passed as `x-dealradar-admin-token`; the dashboard is currently intended for local authenticated-network use until application authentication is added.

`AgentReachProvider` is separate from database and scheduling code. For each due account it runs `agent-reach twitter tweets username --limit 1`, validates the structured result, and discards a post already represented by the saved cursor. The worker claims due sources using `FOR UPDATE SKIP LOCKED`, commits the lease before outbound traffic, upserts posts/links in a transaction, advances the cursor only after persistence succeeds, and releases expired leases for recovery. Failures use backoff and never advance the cursor.

Agent Reach's Twitter support is experimental and requires an authenticated secondary X account. Configure `TWITTER_AUTH_TOKEN` and `TWITTER_CT0` for the worker process as described by Agent Reach. X can restrict automated accounts; use this five-minute, latest-post-only setup as a proof of concept rather than a guaranteed production feed.

## Checks

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

CI runs all four commands. Tests mock command output and do not need X credentials.

## What works without Agent Reach authentication

- PostgreSQL migrations, seed data, sources/posts/reviews persistence, manual imports, filters, and monitoring statistics.
- Cursor-based infinite feed loading in batches of 50, backed by composite feed/filter indexes and trigram search indexes.
- Dashboard and API operation with a local database.
- Mocked tests for timeline command arguments, result parsing, cursor filtering, and link normalization.

Live collection requires Agent Reach's Twitter tooling and a valid authenticated X session. The worker requests one latest post per active source every five minutes by default.

## Affiliate drafting flow

1. Open a collected post and choose **Create post**.
2. DealRadar shows up to four outbound product links found in the post.
3. Convert each product link with ExtraPe or paste its matching affiliate link. Conversion happens server-side; credentials are never returned to the browser.
4. Select a deterministic wording template, edit the final text, and approve the draft.
5. Copy the draft or open X's prefilled composer. DealRadar does not publish automatically.

ExtraPe currently uses an undocumented authenticated endpoint. The adapter accepts plain and percent-encoded results, including `fkrt.co` and `ajiio.co` links, and surfaces ExtraPe's own rejection message. Keep manual affiliate-link entry available as the fallback.

The monitoring worker resolves `t.co` product redirects before saving new posts, so the feed can label Amazon, Flipkart, Myntra, AJIO and other known marketplaces. Failed or timed-out resolutions remain labelled **Redirect** instead of being guessed. After upgrading an existing database, run `npm run db:resolve-links` once to backfill stored `t.co` rows.

## ExtraPe credential setup

After logging into ExtraPe, open Chrome DevTools → **Network**, convert one link in ExtraPe, and select the `convertText` request. Copy the `accesstoken` and `remembermetoken` request-header values into `.env` as `EXTRAPE_ACCESS_TOKEN` and `EXTRAPE_REMEMBER_ME_TOKEN`. Do not paste these values into chat, issues, logs, or source control.

Use `EXTRAPE_COOKIE` only if the two scoped values are insufficient. Restart `npm run dev` after changing `.env`; Next.js reads server environment variables at process startup.

ExtraPe's published terms prohibit automated scripts and spidering. This integration calls an undocumented endpoint and can stop working or put an account at risk. Obtain an approved API or written permission before treating it as a production integration.

## Local AI setup

The rewrite feature uses Ollama locally and requires no API key. On macOS with Homebrew:

```bash
brew install ollama
brew services start ollama
ollama pull qwen3.5:4b
```

DealRadar asks the model for three compact Tapworthy variants using non-thinking mode. Editors choose a format—Quick Find, Worth Your Tap?, Gift Idea, Worth It / Skip It, Story Format or Roundup—and the model receives only that format, the selected source text, product name, category, audience and affiliate URLs. Server-side validation requires every visible affiliate URL exactly once, `#Affiliate` at the end, a maximum of 280 characters, source-grounded numeric price/discount claims, and no cashback incentives or exploitative terms such as “loot” and “bug.” The prompt also forbids invented facts, reviews, fake scarcity, self-purchase encouragement, hidden links and claims of an official retailer relationship.

The model generates body copy only. DealRadar calculates the available character budget, then appends every numbered affiliate URL and `#Affiliate` itself. This prevents missing or duplicated disclosures and links. Malformed JSON or unsafe copy triggers one lower-temperature retry before the UI receives a controlled error.

### Tapworthy editorial decision flow

The composer separates three signals:

- **Source Signal Score** measures freshness, X engagement and source-post completeness. It is useful for triage, but it does not claim that a product is a good deal.
- **Independent Price History verdict** opens each product URL in PriceBefore, which officially accepts Amazon.in, Flipkart, Myntra and Nykaa links. After reviewing its chart, the editor records whether the price is at a recorded low, below usual, normal, or high/unclear.
- **Post Potential (0–100)** separately measures visual appeal, curiosity, relatable pricing, usefulness/gifting, audience angle and shareability.

The external verdict maps conservatively to an editorial gate: recorded low 90, below usual 75, normal 55, and high/unclear 20. An unchecked or sub-55 deal cannot call the AI generator or be approved. PriceBefore has no documented public data API, so DealRadar links to its supported public search instead of scraping an unstable private endpoint. The AI receives the recorded verdict but must not infer prices, ratings, stock, urgency or trend claims.

Recommended workflow: convert product links, open each independent price-history check, record the conservative verdict, evaluate post potential, generate variants, review the X preview, complete the affiliate checklist, then approve.

Each source post also receives a deterministic Tapworthy Score from freshness, engagement, content completeness and source-record confidence. The score is an editorial prioritization aid, not proof that an offer is accurate. Approval remains blocked until the editor confirms all destination, price/availability, terms, claims, disclosure and approved-traffic-source checks. The selected format, score snapshot and verification evidence are stored with the draft.

Generated copy still requires human approval. Before publishing, verify the current product price and destination page. Do not use Amazon's name or logo, copied Amazon images or reviews, price-comparison/tracker screenshots, or payment-page screenshots. Do not use paid advertising, shop through your own earning link, buy for resale, make bulk/self-transactions, offer purchase incentives, publish on undeclared traffic sources, or share another person's traffic-source details. Only eligible accounts with no prior Amazon/ExtraPe block should apply. Keep the ExtraPe profile and approved traffic-source list current.

The model is kept warm for 30 minutes. A cold request can be slower while approximately 4 GB of weights load into memory; warm generation on the development Mac completed in about 6 seconds.

## Myntra BLINKDEAL monitor

Run the independent monitor after applying migrations:

```bash
npm run db:migrate
npm run worker:blinkdeal
```

The dashboard then shows the current coupon state, last successful check and activation, recent errors, event history, detection-latency upper bound, eligible gold SKUs, stock evidence and best coupon price per fine gram. PostgreSQL advisory locking permits only one BLINKDEAL worker to emit events at a time, and persisted state prevents duplicate activation alerts after restart. A failed request does not overwrite the last stable active/inactive state.

### Verified data sources

The logged-out `https://www.myntra.com/gold-coin` page embeds a server-rendered `window.__myx` payload. Its listing products can include product ID/name/brand, selling price, inventory, product URL and `couponData` with coupon code, best price, discount and expiry metadata. This is the primary read-only source for eligible product analysis.

The supplied Myntra web-client response verifies a second signal at `PUT /gateway/v1/cart/default/coupon/edit?sendApplicableCoupons=true&unselected=true`. `applicableCoupons` represents currently usable coupons; the supplied sample placed `BLINKDEAL8` under `coupons` with `status: ERROR` and “Coupon has been disabled,” so the monitor correctly treats it as inactive. The response description exposed 8%, but the parser supports any `BLINKDEAL` numeric variant and never hardcodes 8%.

This endpoint does not require an account login, but it is an undocumented cart mutation and the supplied response contained an anonymous cart product. A live cookie-free check on 4 November 2026 returned HTTP 401, confirming that the server still expects an anonymous browser session. DealRadar sends no credentials unless `BLINKDEAL_CART_COOKIE` is configured, never logs that value, and keeps this secondary signal disabled by default. To enable it, copy the complete `Cookie` request-header value from a successful DevTools request into `BLINKDEAL_CART_COOKIE`, set `BLINKDEAL_CART_API_ENABLED=true`, and restart only the BLINKDEAL worker. No authentication or anti-bot control is bypassed.

The database-backed BLINKDEAL worker sends an ntfy warning for each consecutive failed check. The warning includes the failing stage and suggests refreshing `BLINKDEAL_CART_COOKIE` for cart failures. A successful check resets the counter. To avoid endless alerts, the worker sends at most five consecutive failure warnings and then stops cleanly; restart it after fixing the underlying problem.

### Future enhancement: database retention and cleanup

Add a scheduled daily retention job before database growth becomes operationally significant. Retention should be age-based instead of deleting data solely because a table crossed an arbitrary row count:

- Retain unreviewed `monitored_posts` for 90 days and rejected posts for 30 days.
- Preserve approved posts and every post referenced by `post_drafts` indefinitely.
- Retain `poll_runs` and detailed `blinkdeal_checks` for seven days.
- Retain `supercoin_sync_runs` for 30 days.
- Preserve `blinkdeal_events`, current monitor state, and the latest eligible-product snapshot indefinitely.

Every successful or failed BLINKDEAL poll currently inserts a row into `blinkdeal_checks`. At a 30-second interval this produces approximately 2,880 rows per day. The future cleanup must delete expired rows in bounded batches to avoid long locks, rely on PostgreSQL autovacuum for space maintenance, and optionally preserve hourly or daily health aggregates before deleting detailed checks. Add storage alerts around 70% capacity and review query plans when `monitored_posts` approaches 100,000 rows; this is a review threshold, not an automatic deletion boundary.

The monitor emits only `activated`, materially `changed` (code or verified percentage), and `expired` events. Product price and stock changes refresh the ranking without generating duplicate coupon alerts. Effective price per fine gram is calculated only when both weight and purity are present; unknown facts remain unknown. Detection latency is reported as an upper bound from the previous successful check, not as Myntra’s exact activation time. The monitor never purchases, adds products, or performs checkout. Telegram is intentionally not integrated; alerts remain inside DealRadar.

## Troubleshooting

### Dashboard cannot connect to PostgreSQL

```bash
docker compose up -d
npm run db:migrate
docker compose ps
```

The local database is `dealradar` with the connection string in `.env`. Migrations are idempotently tracked in `schema_migrations`.

### Another Next.js server is already running

The current development server writes diagnostics to `.next/dev/logs/next-development.log`. If port 3000 is occupied, first verify that the existing process belongs to this repository instead of starting multiple instances. A stale process must be restarted after `.env` changes.

### Agent Reach is not found

Set `AGENT_REACH_COMMAND` to its absolute executable path, for example `/Users/you/.local/bin/agent-reach`, then run:

```bash
agent-reach doctor --text
agent-reach check twitter --text
```

If macOS Python reports a certificate verification failure, use the valid CA bundle configured by `SSL_CERT_FILE`. Do not disable TLS verification.

### No new X posts appear

- Confirm the source is enabled and `npm run worker` is running separately from Next.js.
- The POC intentionally requests only one latest post per source every five minutes.
- Every poll requests the account's latest post even when it is older than five minutes. PostgreSQL's unique X-post constraint prevents a previously collected post from being inserted again; its engagement counters are refreshed instead.
- Inspect `monitored_sources.last_error`, `consecutive_failures`, and recent `poll_runs` records for the upstream reason.

### ExtraPe returns 401 or 403

The session expired. Log into ExtraPe again, capture fresh request-header values, update `.env`, and restart Next.js. Never reuse credentials that were pasted into a public or shared location.

### ExtraPe returns 502

DealRadar uses 502 for an upstream conversion failure and includes ExtraPe's safe error message in the JSON response. Common causes:

- The retailer is unsupported or currently has zero earnings.
- A source post links to an image rather than a product.
- The source URL is already another affiliate link.
- Amazon conversion requires your Amazon Associates tag under ExtraPe's **Converter → Amazon Tag** setting.
- ExtraPe changed the undocumented response format or endpoint.

To isolate the UI from the provider, test the local route without exposing credentials:

```bash
curl -sS -X POST http://127.0.0.1:3000/api/affiliate/convert \
  -H 'content-type: application/json' \
  --data '{"url":"https://www.flipkart.com/example-product"}'
```

The response should contain `affiliateUrl` and `provider: "extrape"`, or a specific ExtraPe error. `t.co` links are resolved one hop before conversion.

### ExtraPe says no converted link was returned

The provider handles both a regular URL and ExtraPe's percent-encoded `convertedText` response. If this message reappears, capture only the response's field names and value types—never session headers or cookies—and add a parser fixture in `tests/extrape-provider.test.ts`.

### AI rewrite says Ollama is not running

```bash
brew services list | grep ollama
curl -sS http://127.0.0.1:11434/api/tags
ollama list
```

Start it with `brew services start ollama`. If `qwen3.5:4b` is absent, run `ollama pull qwen3.5:4b`.

### AI rewrite times out or returns incomplete JSON

- Retry once; generation is sampled and the next result may be shorter.
- Confirm the model is warm with `ollama ps`.
- Keep the source text concise and avoid increasing `num_predict` without increasing `AI_TIMEOUT_MS`.
- The Homebrew MLX backend used during development returned `501 structured output is unavailable`; DealRadar therefore requests JSON through the prompt and validates it locally.
- For a lower-memory fallback, pull `qwen3.5:2b` and set `OLLAMA_MODEL=qwen3.5:2b`, then restart Next.js.

To test the local route:

```bash
curl -sS -X POST http://127.0.0.1:3000/api/ai/rewrite \
  -H 'content-type: application/json' \
  --data '{"originalText":"Verified deal facts","productName":"Product","category":"Fashion","affiliateUrls":["https://example.com/deal"],"audience":"broad","contentMode":"worth-your-tap","verifiedFacts":"Current selling price: ₹699","dealPotential":{"total":70,"confidence":"Medium","recommendation":"Good","reasons":["Verified price"],"missing":["historical median"]},"postPotential":65}'
```

### Verification before committing

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

The tests do not perform live X or ExtraPe requests; live provider checks must be deliberate and must not print credentials.

## Cached WealthyDimes SuperCoin feed

The dashboard's **SuperCoin deals** section never calls WealthyDimes from the browser. Its request path is:

`Browser -> GET /api/supercoin-deals -> PostgreSQL cache -> WealthyDimes only when the cache is stale`

Set `WEALTHYDIMES_BEARER_TOKEN` in `.env`, restart Next.js, and run `npm run db:migrate`. The token is server-only and must never use a `NEXT_PUBLIC_` name. A successful refresh validates the upstream response and upserts products into `supercoin_deals`; the `(source, product_id)` primary key prevents duplicate products. `supercoin_sync_runs` records refresh health without storing the bearer token or raw upstream payload.

The default cache window is five minutes. Concurrent requests for the same category and page share one in-process refresh. If WealthyDimes fails and cached products exist, the API serves those products with `stale: true`; if no cache exists, it returns an actionable error. A product missing from one paginated response is not immediately deleted because upstream pages can shift. Offer eligibility, price and account-specific SuperCoin benefits must still be verified on Flipkart before purchase.

New products are converted through the existing server-side ExtraPe adapter during refresh. The affiliate URL and conversion state are stored in PostgreSQL; already converted products are never reconverted. Conversion uses three concurrent requests, failures do not abort the deal sync, and failed products become eligible for retry after one hour. The dashboard links only to a stored affiliate URL—while conversion is pending or failed, the product row is intentionally non-clickable instead of silently sending traffic through the original link.

## Flipkart SuperCoins single-product POC

Run the authenticated, one-product Playwright probe with:

```bash
npm run poc:flipkart-supercoins
```

The POC uses a dedicated persistent Chrome profile under `.playwright/flipkart-profile` (gitignored). On the first run, sign in manually in the opened Chrome window and rerun the command. Cookies are owned by that browser profile and are never printed, exported, or written to the sanitized result. Set `FLIPKART_PLAYWRIGHT_PROFILE_DIR` to override the profile directory, `FLIPKART_BROWSER_CHANNEL` to override `chrome`, or `FLIPKART_HEADLESS=true` only after the profile is authenticated.

The implementation is intentionally restricted to the known product URL. It observes Flipkart JSON responses and records only matching SuperCoins evidence paths and scalar context. If no usable JSON source is observed, it falls back to the verified rendered banner under `#product-0`, matching `<amount> SuperCoins cashback on this product`. Product title, SKU and price come from the page's Product JSON-LD. The sanitized result is saved to `samples/flipkart-supercoins-poc.sanitized.json`; raw responses and request headers are never persisted.

For the verified MVMT watch observation, the page displayed 4,365 SuperCoins against a structured ₹4,409 price. Since the page did not explicitly state “100%” and the derived ratio was 99%, the result correctly records `isHundredPercent: "unknown"`. A missing banner also returns `unknown`, never an inferred positive.

The reviewed `scraper-bank/Flipkart.com-Scrapers` project was not copied into DealRadar. Its generated Playwright product scraper extracts ordinary product fields using volatile CSS classes and a third-party proxy, but contains no SuperCoins response interception or offer-specific extraction. DealRadar reuses only the general Playwright approach and keeps the POC native to the existing TypeScript stack.

### Search products with the SuperCoins offer

Pass a normal Flipkart search term to discover and verify matching offer products:

```bash
npm run scan:flipkart-supercoins -- "watches for men"
```

The scanner searches Flipkart, collects product links, opens each product in the authenticated persistent Chrome profile, and returns only products where the SuperCoins cashback banner is verified through captured JSON or the rendered DOM. Results are saved to `samples/flipkart-supercoins-scan.sanitized.json`; cookies, headers and raw responses are not stored.

Generic SuperCoin labels/icons are ignored. A product is included only when evidence contains the exact `<amount> SuperCoins cashback on this product` pattern. The result file is atomically updated after every product, so completed checks and discovered offers remain available if the scan is interrupted.

When the persistent profile is logged out, the scanner stays on the Flipkart page for up to five minutes so login can be completed without product-page navigation interrupting it. Scanning starts automatically after login is detected. Override this window with `FLIPKART_LOGIN_WAIT_MS`.

Use `FLIPKART_SCAN_PAGES` (default `3`), `FLIPKART_SCAN_MAX_PRODUCTS` (default `100`) and `FLIPKART_SCAN_DELAY_MS` (default `1200`) to control coverage and request pacing. The output is exhaustive for the pages scanned, not for Flipkart's entire changing catalogue.
# Flipkart watches with >50% SuperCoins cashback

This feature uses a small Python service because Scrapling and its authenticated
browser session are Python-native. The browser UI never calls Flipkart or the
Python process directly:

`Dashboard → Next.js /api/flipkart-supercoin-watches → Python service → Scrapling/Flipkart`

Only an exact rendered or JSON response string matching
`<amount> SuperCoins cashback on this product` is accepted. A deal is shown only
when `(SuperCoins / current product price) × 100 > 50`; exactly 50% is excluded.
The collector stores only a sanitized snapshot—never cookies, headers, or raw
responses—and DealRadar does not store these listings in PostgreSQL.

Setup and run:

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements-scrapling.txt
npm run backend:flipkart-supercoins
```

Keep the Python service running alongside `npm run dev`. On its first visible
Chrome run, log in to Flipkart once; the session is retained under
`.scrapling/flipkart-profile` (gitignored). After confirming the session works,
`FLIPKART_SCRAPLING_HEADLESS=true` can be used. The service scans immediately at
startup and then at `FLIPKART_SCRAPLING_INTERVAL_SECONDS` (default 30 minutes).
The default Python scan uses a configurable brand × audience search matrix such
as `Titan watch for men` and `Titan watch for women`. Each individual query
stops at its first blank or repeated page—the observed Flipkart limit is around
25 pages—then discovery continues with the next query. Product PIDs are globally
deduplicated across all searches. Configure the matrix with
`FLIPKART_SCRAPLING_BRANDS` and `FLIPKART_SCRAPLING_AUDIENCES`; set positive page
or product limits for quick tests. Every candidate product page still has to be opened to
verify the authenticated cashback banner, so a catalogue-sized first scan can
take hours and may be slowed further by Flipkart rate limits. The JSON snapshot
is updated after every product rather than only when the full scan finishes.
Product-page links and structured response data are also inspected for watch
variant PIDs. Newly discovered variants are appended to the same queue and each
variant is opened and verified independently because offer eligibility can vary
between variants.

Every successfully parsed product is also upserted into PostgreSQL, including
products without a SuperCoins banner. `flipkart_catalog_products` holds the
latest searchable state, flexible offer signals and attributes in JSONB;
`flipkart_catalog_observations` keeps price, availability, rating and offer
history; and `flipkart_catalog_scan_runs` records crawl health and coverage.
GIN and relational indexes support future brand, price, availability, generic
offer-text and SuperCoins filters. The private Python endpoint
`/v1/catalog/products` supports these filters, while the browser-facing proxy is
`/api/flipkart-catalog`. Raw upstream bodies, cookies and request headers are
never persisted.

## Independent multi-store 24K gold POC

This collector is separate from the running Flipkart watches scanner and does
not read or write PostgreSQL. It searches Flipkart, Amazon India, Tata CLiQ,
Myntra, AJIO, Blinkit, Instamart, Zepto and Shopsy using isolated Scrapling
profiles. The default location is Pune pincode `412207`; Flipkart scans five
pages and every other site scans three.

```bash
npm run scan:multistore-gold
```

Only listings containing explicit 24K/24KT/24 Karat or 999/999.9 purity
evidence are retained. Gold-plated, gold-colour and imitation products are
excluded. Search results are optionally enriched by opening each product page
to collect structured price, MRP, brand, rating, reviews, seller, stock,
delivery evidence, coupons, bank offers, cashback and useful site-specific
fields. Missing delivery evidence remains `unknown`; the collector never
invents availability from a successful page load.

The aggregate checkpoint is `.dealradar/multistore-24k-gold.json`. A separate
file such as `multistore-24k-gold.flipkart.json` is also written for every site.
Cookies, authorization headers and raw network response bodies are never saved.
Use `--no-enrich-details` for a fast search-page-only discovery run, or
`--max-detail-products 10` for a small enrichment test. Quick-commerce results
are location dependent; zero products means the public page/API did not expose
verified results for the configured pincode, not that the store has no gold.

## Manual SuperCoins (Oracle VM)

Hand-picked Flipkart watches with a yellow SuperCoins banner. Locally the
dashboard can scan them; in production we run two always-on processes on an
Oracle Always Free VM against a shared Neon Postgres database:

| Process | Command | Purpose |
| --- | --- | --- |
| Telegram poller | `npm run telegram:poll` | Handles channel **View locations** callbacks and DMs pin lists |
| Scan loop | `npm run scan:flipkart-manual-supercoins:loop` | Full banner + pincode stock scan, then sleep `MANUAL_SUPERCOIN_SCAN_INTERVAL_MS` (default 60s) |

### Env (VM + Mac should share Neon)

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon **direct** host (avoid `-pooler` for long workers). Prefer `sslmode=require`. |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | Channel alerts + View locations bot |
| `FLIPKART_COOKIE` | Cookie header for VMs without Chrome. Preferred on 1GB Micro. |
| `MANUAL_SUPERCOIN_SCAN_INTERVAL_MS` | Sleep after each full scan (default `60000`) |
| `MANUAL_SUPERCOIN_STOCK_WORKERS` | Pincode workers per product (default `3` on small VMs) |
| `APP_PUBLIC_BASE_URL` | Optional public origin for stock pages |

Logs on the VM:

```bash
tail -f /tmp/telegram-poll.log
tail -f /tmp/manual-scan-loop.log
```

### Flipkart cookie refresh (Mac → VM)

The VM does not keep a Flipkart Chrome profile. Cookies are exported from the
Mac profile (`.scrapling/flipkart-profile`) and written to the VM `.env`.

Login cookies (`T`, `SN`, …) often show multi-month Max-Age, but Flipkart can
invalidate earlier (new IP, bot cookies, forced logout). When scans fail with
login / session / banner-missing noise, refresh from the Mac:

```bash
# Mac, repo root — requires a logged-in local Flipkart Chrome profile
npm run flipkart:sync-cookie-vm
```

That script (`scripts/sync-flipkart-cookie-to-vm.sh`):

1. Exports the cookie (`npm run flipkart:export-cookie`)
2. Updates `FLIPKART_COOKIE` on the VM `.env`
3. Restarts the Manual SuperCoins scan loop

Defaults: `VM_HOST=ubuntu@130.210.111.99`, `SSH_KEY=~/.ssh/id_ed25519`. Override if needed:

```bash
VM_HOST=ubuntu@YOUR_IP SSH_KEY=~/.ssh/id_ed25519 npm run flipkart:sync-cookie-vm
```

### AI operator prompt

Paste this when asking an AI to operate this stack:

```text
DealRadar Manual SuperCoins ops context:

- Repo: DealRadar-Monitor, branch feat/goal-deals (or current working branch).
- Shared DB: Neon Postgres via DATABASE_URL (use direct host, not -pooler).
- Oracle Always Free VM (example ubuntu@130.210.111.99, SSH key ~/.ssh/id_ed25519).
- On the VM, two background workers must stay up:
  1) npm run telegram:poll  → logs /tmp/telegram-poll.log
  2) npm run scan:flipkart-manual-supercoins:loop → logs /tmp/manual-scan-loop.log
- VM uses FLIPKART_COOKIE (no Chrome profile). Mac has the logged-in profile at .scrapling/flipkart-profile.
- If Flipkart auth/cookie fails on the VM, from the Mac repo root run:
    npm run flipkart:sync-cookie-vm
  This exports the local cookie, updates VM .env FLIPKART_COOKIE, and restarts the scan loop.
- Do not print or commit secrets (.env, cookies, tokens). Prefer editing .env on the hosts.
- Manual SuperCoins UI/API: src/components/manual-supercoins-panel.tsx, /api/flipkart-manual-supercoins, migrations 012–016.
- Telegram View locations: scripts/telegram-bot-poll.ts + src/lib/manual-supercoin-telegram-pins.ts (DM list, no <pre> code block).

Task: <describe what you need, e.g. check if scan loop is alive / refresh cookie / restart poller>
```
