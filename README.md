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
| `WORKER_CONCURRENCY` / `POLL_BATCH_SIZE` / `POLL_LEASE_SECONDS` | Worker scheduling and leasing controls. |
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
| `AI_TIMEOUT_MS` | Maximum rewrite time; defaults to 10 seconds. |

The ExtraPe endpoint is undocumented and may change. Never expose these values through `NEXT_PUBLIC_*`, commit them, or paste them into logs. Restart the Next.js process after refreshing credentials.

## Data model

SQL migrations live in `db/migrations/`. The schema contains:

- `monitored_sources` — account configuration, X user IDs as strings, cursors, polling schedules, failure state, and recoverable leases.
- `monitored_posts` — X/manual posts with a unique X post ID and original URL.
- `post_links` — normalized outbound URLs, unique per post.
- `post_reviews` — one persistent `new`, `shortlisted`, or `rejected` decision per post.
- `post_drafts` — approved affiliate URL, wording template, provider, and final post copy.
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
- Dashboard and API operation with a local database.
- Mocked tests for timeline command arguments, result parsing, cursor filtering, and link normalization.

Live collection requires Agent Reach's Twitter tooling and a valid authenticated X session. The worker requests one latest post per active source every five minutes by default.

## Affiliate drafting flow

1. Open a collected post and choose **Create post**.
2. Select the outbound product link. DealRadar resolves a `t.co` redirect before sending it to ExtraPe.
3. Choose **Convert with ExtraPe**. Conversion happens server-side; credentials are never returned to the browser.
4. Select a deterministic wording template, edit the final text, and approve the draft.
5. Copy the draft or open X's prefilled composer. DealRadar does not publish automatically.

ExtraPe currently uses an undocumented authenticated endpoint. The adapter accepts plain and percent-encoded results, including `fkrt.co` and `ajiio.co` links, and surfaces ExtraPe's own rejection message. Keep manual affiliate-link entry available as the fallback.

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

DealRadar asks the model for three compact variants—style, gifting, and value—using non-thinking mode. The model receives only the selected source text, product name, category, audience and affiliate URL. Server-side validation requires the exact visible affiliate URL once, `#Affiliate` at the end, a maximum of 280 characters, source-grounded numeric price/discount claims, and no cashback incentives or exploitative terms such as “loot” and “bug.” The prompt also forbids invented facts, reviews, fake scarcity, self-purchase encouragement, hidden links and claims of an official retailer relationship.

Generated copy still requires human approval. Before publishing, verify the current product price and destination page. Do not use Amazon's name or logo, copied Amazon images or reviews, price-comparison/tracker screenshots, or payment-page screenshots. Do not use paid advertising, shop through your own earning link, buy for resale, make bulk/self-transactions, offer purchase incentives, publish on undeclared traffic sources, or share another person's traffic-source details. Only eligible accounts with no prior Amazon/ExtraPe block should apply. Keep the ExtraPe profile and approved traffic-source list current.

The model is kept warm for 30 minutes. A cold request can be slower while approximately 4 GB of weights load into memory; warm generation on the development Mac completed in about 6 seconds.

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
- A post already represented by `last_seen_post_id` is not inserted again.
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
  --data '{"originalText":"Deal facts","productName":"Product","category":"Fashion","affiliateUrl":"https://example.com/deal","audience":"broad"}'
```

### Verification before committing

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

The tests do not perform live X or ExtraPe requests; live provider checks must be deliberate and must not print credentials.
