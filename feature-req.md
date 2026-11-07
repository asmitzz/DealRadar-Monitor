# DealRadar – Integrate Decodo Web Data API for Gold Deal Discovery

Repository: https://github.com/asmitzz/DealRadar

Our current gold deal data is inaccurate. I want you to investigate the existing implementation and build a reliable, scalable, near-real-time gold deal discovery engine.

## 1. Decodo Integration (Highest Priority)

Use Decodo Web Data Playground as the primary data discovery and extraction solution:

https://dashboard.decodo.com/web-data/playground?product=scrape

**Read the complete official documentation before implementation:**
https://decodo.com/web-data-api

All four endpoints are critical. Understand their API specifications, request/response formats, authentication, SDKs, CLI, MCP integration, callbacks and limitations.

- **/search:** Find newly listed gold products and relevant pages through live Google search results.
- **/map:** Discover product listing, category and sitemap URLs. Supports up to 147K URLs per call.
- **/crawl:** Extract data from multiple relevant pages, supporting up to 10K pages per job.
- **/scrape:** Extract detailed information from individual product pages, including prices, specifications and offers.

Understand how these four capabilities work together and implement the complete workflow in DealRadar.

Evaluate the official TypeScript SDK, API and CLI. Choose the best production integration for our existing tech stack. MCP can be used for AI-assisted workflows, but production data collection must work reliably through our backend.

Use `DECODO_AUTH_TOKEN` through environment variables. Never hardcode credentials.

## 2. Platform Coverage

Discover genuine gold deals from:

- Flipkart
- Myntra
- AJIO
- Shopsy
- Blinkit
- Zepto
- Swiggy Instamart

Use Decodo Search and Map for discovery, Crawl for bulk extraction and Scrape for individual product verification. Optimize this workflow separately for each platform.

## 3. Data Accuracy

Extract and validate:

- Product name, URL, seller and availability.
- Gold purity (24K, 22K, 18K).
- Actual gold weight in grams.
- Selling price and MRP.
- Coupons, discounts and bank offers.
- Cashback and reward points.
- Delivery charges and location-specific availability.

Calculate the genuine effective price per gram. Never confuse gross jewellery weight with actual gold weight.

Use structured JSON/XHR extraction wherever supported. Validate extracted information against the actual product page.

Never fabricate missing information. Mark uncertain products UNVERIFIED and do not publish them as confirmed deals.

## 4. Scalable Automation

Build a modular, event-driven discovery system using:

- Intelligent polling and price-change detection.
- Scheduled Search, Map and Crawl jobs.
- Individual Scrape requests for final verification.
- Asynchronous Crawl jobs and callbacks/webhooks where supported.
- Queues, concurrency control, retries and deduplication.
- Historical price tracking and monitoring.

Optimize API usage, request frequency and cost. Avoid repeatedly crawling entire websites unnecessarily.

## 5. Implementation

Actually implement this in the existing DealRadar repository.

1. Audit the current implementation and identify accuracy problems.
2. Study Decodo's documentation and test actual responses for all four endpoints.
3. Design the best integration architecture.
4. Implement all four endpoints and platform-specific workflows.
5. Integrate verified data into our existing database and deal-scoring engine.
6. Add tests, error handling, logging and monitoring.
7. Run tests, type checks and production builds.
8. Update documentation.

Do not stop at research or proposals. Do not use mocked responses or pretend an unsupported platform integration works.

**Final objective:** Make Decodo's Search + Map + Crawl + Scrape capabilities work together as DealRadar's gold product intelligence engine, discovering genuine gold deals as early as possible with accurate pricing, purity, weight and purchase availability.

Accuracy comes before coverage. Fail closed when critical information cannot be verified.

### 6. Free-Tier Testing First — Strict Usage Limits

We currently have Decodo's Free tier with:
- $5 worth of usage.
- /scrape: Up to 10K pages.
- /crawl: Up to 5K pages.
- /map: Up to 5K pages.
- /search: 6K queries.
- Rate limit: 10 requests/second.

**Do not start integrating all seven platforms immediately.**

First, conduct a small Proof of Concept (PoC) using only **Zepto and Blinkit** (or Instamart if either is inaccessible).

1. Select a small sample of genuine gold products.
2. Test all four Decodo endpoints: Search, Map, Crawl and Scrape.
3. Extract product details, purity, weight, price, offers and availability.
4. Compare extracted results against the actual product pages.
5. Measure data accuracy, completeness, discovery speed and API consumption.
6. Test whether location-specific product availability can be retrieved.
7. Identify which endpoint combination provides the best results at the lowest cost.

**Strict requirements:**
- Stay well within the $5 free allowance.
- Use a small, controlled dataset (initially 5–10 product URLs per platform).
- Do not perform broad website crawls or large-scale searches.
- Track every API request and estimated credit consumption.
- Avoid duplicate requests.
- Do not proceed to full implementation across all platforms until the PoC results are evaluated.

### PoC Deliverable

Provide an actual test report containing API request/response samples, extracted product data, accuracy results, endpoint-wise costs, limitations and a recommendation for production integration.

Only expand to all seven platforms after the approach is technically validated.