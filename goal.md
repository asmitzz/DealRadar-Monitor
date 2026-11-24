# DealRadar Monitor — Backend, PostgreSQL & X API Integration

You are working on my existing GitHub repository:

**Repository:** https://github.com/asmitzz/DealRadar-Monitor  
**Branch:** `main`

I have already built a working Next.js dashboard prototype. Your task is to evolve it into a real, database-backed deal-source monitoring application.

Do not just provide suggestions or code snippets. Inspect the repository, implement the changes, run the application, execute tests, fix issues and provide a working implementation.

## 1. First, understand the existing application

Before changing anything:

- Inspect the complete repository structure.
- Understand the current Next.js application, React components, TypeScript types, styling and dashboard interactions.
- Review `package.json`, CI workflow and README.
- Identify the existing demo data and how it is currently stored in React state.
- Preserve the existing dashboard design and user experience.
- Use the existing Next.js 16, React 19.3 and TypeScript stack.
- Do not unnecessarily replace working components or introduce an entirely new architecture.

Create a short implementation plan based on the actual repository.

## 2. Target architecture

Build a modular architecture with these components:

1. **Next.js frontend:** Existing DealRadar dashboard.
2. **Application API:** Server-side API routes for sources, posts, reviews and monitoring statistics.
3. **PostgreSQL:** Persistent storage for sources, posts, links and review decisions.
4. **Node.js background worker:** Independently runs the polling process.
5. **X API integration:** Fetches posts using the official X API v2.

Keep the X API integration independent of the frontend and the polling scheduler. We should be able to change the data provider later without rewriting the application.

Use a lightweight, maintainable database layer. Avoid unnecessary infrastructure and dependencies.

## 3. PostgreSQL database design

Create proper SQL migrations and implement the following tables.

### monitored_sources

Stores accounts that we want to monitor.

Fields:

- id
- platform
- platform_user_id
- username
- display_name
- category
- is_active
- poll_interval_seconds
- last_seen_post_id
- last_successful_poll_at
- next_poll_at
- consecutive_failures
- last_error
- created_at
- updated_at

Important:
- `platform_user_id` should be stored as a string to avoid numeric precision issues.
- `last_seen_post_id` must preserve the original X post ID.
- New accounts should have a configurable polling interval, defaulting to 300 seconds.
- We should be able to add, edit, pause and resume monitored accounts through the dashboard.

### monitored_posts

Stores all posts collected from X or manually imported.

Fields:

- id
- x_post_id
- source_id
- text
- author_username
- created_at
- collected_at
- likes_count
- reposts_count
- replies_count
- quotes_count
- category
- post_url
- is_reply
- is_demo
- created_at_db
- updated_at

Add a unique constraint on `x_post_id` to prevent duplicate posts.

Use appropriate indexes for:
- x_post_id
- source_id
- created_at
- collected_at
- category

### post_links

Stores outbound links extracted from posts.

Fields:

- id
- post_id
- original_url
- normalized_url
- domain
- link_type
- created_at

Avoid inserting duplicate links for the same post.

### post_reviews

Stores the current review decision for each post.

Fields:

- id
- post_id
- status (`new`, `shortlisted`, `rejected`)
- notes
- updated_at

Preserve review decisions when posts are refreshed or re-fetched.

### poll_runs

Maintains an audit trail of every polling attempt.

Fields:

- id
- source_id
- started_at
- completed_at
- status
- http_status
- posts_fetched
- posts_inserted
- duration_ms
- api_usage_metadata
- error_message

This table will help us measure API consumption, source activity, failures and ingestion latency.

Use foreign keys, appropriate indexes and sensible deletion policies. Add migrations rather than relying on automatic schema synchronization.

## 4. Implement the official X API integration

Use the official X API v2.

The primary endpoint to investigate and implement is:

`GET /2/users/:id/tweets`

Before implementation, verify the currently supported endpoint, query parameters, authentication requirements, access-tier limits and pricing using the official X developer documentation.

Requirements:

- Use a bearer token from a server-side environment variable.
- Never expose X credentials to the browser.
- Resolve usernames to numeric X user IDs and persist those IDs.
- Fetch recent posts for each monitored account.
- Request relevant fields such as:
  - id
  - text
  - created_at
  - public_metrics
  - entities
  - attachments
- Fetch useful media metadata where supported.
- Preserve source post URLs.
- Support pagination.
- Use `since_id` with the last successfully persisted post ID.
- Only fetch posts newer than the previous successful cursor.
- Preserve replies where useful because deal/product links can appear in replies.
- Make retweet/reply filtering configurable rather than silently dropping potentially useful posts.

Implement an `XApiClient` or equivalent provider adapter.

Suggested interface:

```ts
interface SocialSourceProvider {
  resolveUser(username: string): Promise<ResolvedUser>;

  fetchPosts(params: {
    userId: string;
    sinceId?: string;
    cursor?: string;
  }): Promise<FetchPostsResult>;
}
```

Keep provider-specific API logic separate from persistence and scheduling logic.

Do not scrape X webpages or use browser automation.

If credentials are unavailable, complete the adapter and its tests using mocked API responses. Clearly document what needs real credentials. Do not invent live API results.

## 5. Implement the background polling worker

Create a standalone Node.js worker process.

It must be possible to run the frontend and the worker independently.

Example:

```bash
npm run dev
npx tsx --env-file=.env src/worker/index.ts
```

The initial monitoring configuration:

- 20 monitored accounts.
- Default polling interval: 5 minutes.
- Each account has its own polling cursor.
- Each account has its own configurable interval.

Do not use a hardcoded loop that blindly fetches every account every five minutes.

Instead, use `next_poll_at` to determine which sources are due.

### Polling flow

1. Find active sources whose `next_poll_at <= NOW()`.
2. Claim due sources safely using PostgreSQL locking.
3. Do not allow two workers to process the same source simultaneously.
4. Use `FOR UPDATE SKIP LOCKED` or another suitable leasing mechanism.
5. Release the database transaction before making external API calls.
6. Fetch new posts using `since_id`.
7. Persist posts and extracted links.
8. Update the cursor only after the corresponding fetched posts have been saved successfully.
9. Update `last_successful_poll_at` and `next_poll_at`.
10. Record polling statistics in `poll_runs`.

Implement safe leasing with fields such as:

- poll_lease_id
- poll_lease_expires_at

Expired leases should be recoverable.

### Failure handling

Implement:

- HTTP 429 rate-limit handling.
- Retry-after support when provided.
- Exponential backoff for temporary failures.
- Network timeout handling.
- Maximum retry limits.
- Recovery from expired worker leases.
- Structured logging.

A failed fetch must never advance the source cursor incorrectly.

Use idempotent upserts. Re-processing an already persisted post must not create duplicates or overwrite an existing review decision.

Avoid holding PostgreSQL locks while waiting for X API responses.

## 6. Integrate the existing dashboard with the database

Replace the current React-only demo state with API-backed data.

Keep the dashboard design intact.

Implement API endpoints for:

- Listing monitored sources.
- Creating, updating and pausing sources.
- Listing posts with pagination.
- Filtering posts by category, source and review status.
- Searching posts by text, username, merchant or product.
- Importing a post URL manually.
- Shortlisting a post.
- Rejecting a post.
- Restoring a post to `new`.
- Fetching monitoring statistics.
- Fetching individual source health and polling history.

Use request validation and proper error handling.

The dashboard must:

- Load posts from PostgreSQL.
- Load source information from PostgreSQL.
- Persist shortlist/reject decisions.
- Preserve filters and search functionality.
- Show the actual latest successful poll time.
- Show whether an account is active, paused, failing or disconnected.
- Show posts collected today.
- Show actual API usage statistics based on recorded responses.

Do not display fake engagement metrics or demo records as live API data.

For demo mode, create an explicit seed script and clearly distinguish demo records from real posts. Do not silently mix demo and production records.

Manual imports must continue to work and must be persisted.

## 7. Add monitoring and API-cost visibility

Create a Monitoring Health section in the dashboard.

Show:

- Total configured accounts.
- Active accounts.
- Accounts successfully polled.
- Accounts with errors.
- Last successful poll.
- Posts fetched today.
- Posts inserted today.
- Failed polling attempts.
- Average ingestion latency.
- API reads consumed.
- Estimated API cost.

Keep API pricing in configuration rather than hardcoding it in business logic.

Verify current X API billing rules and daily deduplication rules from official documentation. Do not assume that every request costs the same as every returned post.

Track actual returned resources and clearly label cost figures as estimates where billing metadata is incomplete.

## 8. Security and environment configuration

Create/update `.env.example`.

Include appropriate variables such as:

```env
DATABASE_URL=

X_API_BEARER_TOKEN=

APP_DATA_MODE=database

DEFAULT_POLL_INTERVAL_SECONDS=300

WORKER_CONCURRENCY=3

POLL_LEASE_SECONDS=180

POLL_BATCH_SIZE=10
```

Add other variables only when necessary.

Requirements:

- Never commit `.env` or actual API credentials.
- Validate required environment variables at startup.
- Keep secrets on the server.
- Avoid logging bearer tokens or sensitive headers.
- Do not expose unauthenticated write or management APIs on a public deployment. Reuse existing authentication if present; document any remaining local-only limitation.

Add a Docker Compose configuration for local PostgreSQL development if the repository does not already have one.

## 9. Testing requirements

Write real tests for:

- X API response parsing.
- Username-to-user-ID resolution.
- Pagination.
- `since_id` cursor handling.
- Duplicate post prevention.
- Link extraction and normalization.
- Review decision persistence.
- Concurrent worker execution.
- Expired lease recovery.
- 429 and retry handling.
- Cursor update after successful persistence.
- Cursor not advancing after failed persistence.
- API filtering and pagination.

Use mocked X API responses for automated tests. Do not require real API credentials to run the test suite.

Add database integration tests for migrations and critical transaction behaviour where feasible.

Update GitHub Actions CI to run:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

## 10. Implementation order

Work in this order and keep the application working after each milestone.

**Milestone 1 — Database foundation**
- PostgreSQL setup.
- Migrations.
- Repository/data-access layer.
- Demo seed support.
- Database connection.

**Milestone 2 — Application API**
- Sources API.
- Posts API.
- Review API.
- Monitoring statistics API.
- Connect dashboard to PostgreSQL.

**Milestone 3 — X API integration**
- Official API adapter.
- User resolution.
- Incremental timeline fetching.
- Pagination.
- Response parsing.
- Mocked tests.

**Milestone 4 — Background worker**
- Due-source scheduling.
- Safe source leasing.
- Polling.
- Deduplication.
- Cursor management.
- Retry and recovery logic.
- Poll run metrics.

**Milestone 5 — Monitoring dashboard**
- Real source health.
- Poll history.
- API consumption.
- Cost estimates.
- Actual post counts.

Do not start AI-based deal classification, automatic publishing, affiliate link generation or advanced product grouping in this milestone. Those are future features.

## 11. Definition of done

I should be able to:

1. Start PostgreSQL locally.
2. Run migrations.
3. Start the Next.js application.
4. Start the background worker independently.
5. Add one real X account from the dashboard.
6. Resolve its X user ID.
7. Fetch its latest posts using the official X API.
8. See those posts appear in the dashboard.
9. Restart the application without losing posts or review decisions.
10. Wait for the next polling cycle and receive only new posts.
11. Add the remaining accounts until we have 20 monitored accounts.
12. See polling history, errors and API consumption.

The initial 5-minute interval should be configurable per account. We will later use collected data over 7–14 days to calculate actual deal-post frequency and implement adaptive polling.

## 12. How I expect you to work

- Work directly in the repository and modify the actual files.
- Do not stop after producing a plan or architecture diagram.
- Inspect existing implementation before replacing anything.
- Avoid unnecessary dependencies and excessive abstraction.
- Use proper TypeScript types and meaningful error handling.
- Keep business logic separate from API routes and UI components.
- Create clear migrations and scripts.
- Run all available checks and fix the issues you find.
- Do not claim X integration works unless it has been tested against real credentials. Mocked tests and real API verification must be reported separately.
- Do not hardcode unverified usernames as production sources.
- Do not push changes or force-push to GitHub without my explicit instruction.

At the end, provide:

1. What you implemented.
2. Updated repository structure.
3. Database schema and migration details.
4. How to run the application and worker.
5. Required environment variables.
6. Tests executed and their actual results.
7. What is working without X credentials.
8. What still needs real X API credentials.
9. Any remaining limitations or known issues.

**Start by inspecting the repository, then implement the milestones. Do not just return a theoretical solution.**