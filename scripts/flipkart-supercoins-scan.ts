import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type Page, type Response } from 'playwright';
import {
  deriveSuperCoinPercentage,
  findSuperCoinEvidence,
  normalizeFlipkartProductUrl,
  parseSuperCoinText,
  type SuperCoinEvidence,
} from '../src/lib/flipkart-supercoins';

const searchQuery = process.argv.slice(2).join(' ').trim();
if (!searchQuery) throw new Error('Provide a Flipkart search, for example: npx tsx scripts/flipkart-supercoins-scan.ts -- "watches for men"');

const profileDir = path.resolve(process.env.FLIPKART_PLAYWRIGHT_PROFILE_DIR ?? '.playwright/flipkart-profile');
const outputPath = path.resolve(process.env.FLIPKART_SUPERCOINS_OUTPUT ?? 'samples/flipkart-supercoins-scan.sanitized.json');
const pagesToScan = positiveInteger(process.env.FLIPKART_SCAN_PAGES, 3);
const maxProducts = positiveInteger(process.env.FLIPKART_SCAN_MAX_PRODUCTS, 100);
const delayMs = positiveInteger(process.env.FLIPKART_SCAN_DELAY_MS, 1_200);
const loginWaitMs = positiveInteger(process.env.FLIPKART_LOGIN_WAIT_MS, 300_000);

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function endpointWithoutQuery(value: string) {
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return value.split('?')[0]; }
}

function priceNumber(value: unknown) {
  if (typeof value === 'number') return value;
  const parsed = Number(String(value ?? '').replace(/[^\d.]/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function discover(page: Page) {
  const urls = new Set<string>();
  for (let pageNumber = 1; pageNumber <= pagesToScan && urls.size < maxProducts; pageNumber += 1) {
    const url = `https://www.flipkart.com/search?q=${encodeURIComponent(searchQuery)}&page=${pageNumber}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(2_000);
    const hrefs = await page.locator('a[href*="/p/"]').evaluateAll(nodes => nodes.map(node => (node as HTMLAnchorElement).href));
    for (const href of hrefs) {
      const normalized = normalizeFlipkartProductUrl(href);
      if (normalized) urls.add(normalized);
      if (urls.size >= maxProducts) break;
    }
    console.log(JSON.stringify({ event: 'discovery_page_checked', searchQuery, page: pageNumber, candidates: urls.size }));
    await page.waitForTimeout(delayMs);
  }
  return [...urls];
}

async function waitForLogin(page: Page) {
  await page.goto('https://www.flipkart.com/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const deadline = Date.now() + loginWaitMs;
  let announced = false;
  while (Date.now() < deadline) {
    const loggedIn = await page.evaluate(() => ![...document.querySelectorAll('a')]
      .some(link => link.textContent?.trim() === 'Login'));
    if (loggedIn) {
      console.log(JSON.stringify({ event: 'flipkart_login_verified' }));
      return;
    }
    if (!announced) {
      console.log(JSON.stringify({ event: 'flipkart_waiting_for_login', timeoutMs: loginWaitMs, message: 'Log in in the opened Chrome window. Scanning will start automatically after login.' }));
      announced = true;
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error(`Flipkart login was not detected within ${Math.round(loginWaitMs / 1000)} seconds.`);
}

async function inspect(page: Page, url: string) {
  const networkEvidence: Array<SuperCoinEvidence & { endpoint: string }> = [];
  const pending = new Set<Promise<void>>();
  const onResponse = (response: Response) => {
    const task = (async () => {
      if (!response.url().includes('flipkart.com') || !/json/i.test(response.headers()['content-type'] ?? '')) return;
      if (Number(response.headers()['content-length'] ?? 0) > 2_000_000) return;
      try {
        const json = await response.json();
        findSuperCoinEvidence(json).forEach(item => networkEvidence.push({ ...item, endpoint: endpointWithoutQuery(response.url()) }));
      } catch { /* Rendered DOM is checked below. */ }
    })().finally(() => pending.delete(task));
    pending.add(task);
  };

  page.on('response', onResponse);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(3_000);
    await Promise.allSettled([...pending]);
    const details = await page.evaluate(() => {
      const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(script => {
        try { const parsed = JSON.parse(script.textContent || 'null'); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; }
      }).find(item => item?.['@type'] === 'Product');
      const banner = [...document.querySelectorAll('#product-0 a, #product-0 div, body a')]
        .find(node => /\d[\d,]*\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i.test(node.textContent || ''));
      return {
        title: document.querySelector('h1')?.textContent?.trim() || jsonLd?.name || null,
        sku: jsonLd?.sku ?? null,
        price: jsonLd?.offers?.price ?? null,
        bannerText: banner?.textContent?.trim() ?? null,
        authenticated: ![...document.querySelectorAll('a')].some(link => link.textContent?.trim() === 'Login'),
      };
    });
    // Generic SuperCoin labels and icons appear on products without this offer.
    // Only evidence containing the exact product-cashback amount is authoritative.
    const apiEvidence = networkEvidence.find(item => item.coinAmount !== null) ?? null;
    const text = apiEvidence?.text ?? details.bannerText;
    if (!text) return { matched: false, authenticated: details.authenticated } as const;
    const parsed = parseSuperCoinText(text);
    const price = priceNumber(details.price);
    const coinAmount = apiEvidence?.coinAmount ?? parsed.coinAmount;
    return {
      matched: true,
      authenticated: details.authenticated,
      product: { title: details.title, sku: details.sku, price, currency: 'INR', url },
      offer: {
        coinAmount,
        explicitPercentage: apiEvidence?.explicitPercentage ?? parsed.explicitPercentage,
        derivedPercentage: deriveSuperCoinPercentage(coinAmount, price),
        rawDisplayText: text,
        conditions: null,
      },
      source: apiEvidence
        ? { type: 'api_json', endpoint: apiEvidence.endpoint, jsonPath: apiEvidence.path }
        : { type: 'rendered_dom', selector: '#product-0 a', textPattern: '\\d[\\d,]* SuperCoins cashback on this product' },
    } as const;
  } finally {
    page.off('response', onResponse);
  }
}

async function writeScanOutput(output: unknown) {
  await mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  await rename(temporaryPath, outputPath);
}

async function run() {
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: process.env.FLIPKART_BROWSER_CHANNEL ?? 'chrome',
    headless: process.env.FLIPKART_HEADLESS === 'true',
    viewport: { width: 1440, height: 1000 },
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await waitForLogin(page);
    const candidates = await discover(page);
    const offerProducts: Array<Extract<Awaited<ReturnType<typeof inspect>>, { matched: true }>> = [];
    let productsChecked = 0;
    let productsFailed = 0;
    const output = (status: 'running' | 'complete') => ({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      searchQuery,
      status,
      coverage: {
        pagesScanned: pagesToScan,
        candidatesDiscovered: candidates.length,
        candidatesChecked: productsChecked,
        candidatesFailed: productsFailed,
        exhaustive: false,
      },
      offerProducts,
      note: status === 'running'
        ? 'Scan is in progress. This file is updated after every checked product.'
        : 'Every discovered candidate was checked. Increase FLIPKART_SCAN_PAGES for wider coverage.',
    });
    await writeScanOutput(output('running'));
    for (const [index, url] of candidates.entries()) {
      try {
        const result = await inspect(page, url);
        if (result.matched) offerProducts.push(result);
        productsChecked += 1;
        console.log(JSON.stringify({ event: 'product_checked', current: index + 1, total: candidates.length, matched: result.matched, offersFound: offerProducts.length }));
      } catch (error) {
        productsFailed += 1;
        console.error(JSON.stringify({ event: 'product_check_failed', url, error: error instanceof Error ? error.message : String(error) }));
      }
      await writeScanOutput(output('running'));
      await page.waitForTimeout(delayMs);
    }
    const finalOutput = output('complete');
    await writeScanOutput(finalOutput);
    console.log(JSON.stringify(finalOutput, null, 2));
  } finally {
    await context.close();
  }
}

void run().catch(error => {
  console.error(JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
