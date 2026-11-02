# DealRadar Monitor — v0 prototype

A source-monitoring and post-review dashboard for an India-focused fashion and beauty deal research workflow.

## Current prototype scope

- Responsive dashboard with post feed, source management and shortlist views.
- Demo records are clearly labelled; none are fetched live from X.
- Category, status, source and keyword filters.
- Add X source accounts to a local monitoring list.
- Manually import an X post URL and optional notes.
- Shortlist, reject and restore posts.
- Inspect original post URLs and extracted outbound product links.
- Demo images are illustrative Unsplash imagery, not images from source posts.

## Hybrid integration design

The UI and data types are independent of the collection provider. The next integration is an authorised X API adapter that populates the same `MonitoredPost` contract. Manual URL imports remain useful for validation without API spend.

No browser scraping, automatic X publishing, affiliate-link generation or Telegram scraping is included.

## Stack

- Next.js 16 + React 19.3 + TypeScript
- Lucide icons
- Local client-side state and illustrative demo records in v0

## Run locally

Requirements: Node.js 20.9+ and npm.

```bash
npm install
npm run dev
```

Open http://localhost:3000.

Lint, typecheck and production build:

```bash
npm run lint
npm run typecheck
npm run build
```

## Current limitations

- Data changes are local to the browser session and reset on reload.
- Source enabled/paused state does not start or stop real monitoring.
- Manual import stores the supplied URL and notes; it does not fetch post content.
- X API credentials and database persistence are not configured.

## Next milestones

1. Add PostgreSQL persistence for sources, posts and review decisions.
2. Add a server-side ingestion adapter for the official X API, with incremental cursors and deduplication.
3. Add background polling, rate-limit handling and connector health status.
4. Add product URL parsing and duplicate-product grouping.
5. Add product-quality review and ExtraPe integration in a later phase.
