import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { deriveSuperCoinPercentage, findSuperCoinEvidence, parseSuperCoinText, type SuperCoinEvidence } from '../src/lib/flipkart-supercoins';

const DEFAULT_URL = 'https://www.flipkart.com/x/p/itmefa393605c5c2?&affid=adminnxtify&affExtParam1=EPTG3175063&affExtParam2=SszkbZ_p__p_&pwsvid=PW1793807053266SSszkbZRAL7uwaSF&src=ot';
const productUrl = process.argv.find(value => value.startsWith('https://www.flipkart.com/')) ?? DEFAULT_URL;
const profileDir = path.resolve(process.env.FLIPKART_PLAYWRIGHT_PROFILE_DIR ?? '.playwright/flipkart-profile');
const outputPath = path.resolve('samples/flipkart-supercoins-poc.sanitized.json');

const endpointWithoutQuery = (url: string) => { try { const parsed = new URL(url); return `${parsed.origin}${parsed.pathname}`; } catch { return url.split('?')[0]; } };
const rupees = (value: unknown) => typeof value === 'number' ? value : Number(String(value ?? '').replace(/[^\d.]/g, '')) || null;

async function productDetails(page: Page) {
  return page.evaluate(() => {
    const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(script => {
      try { const parsed = JSON.parse(script.textContent || 'null'); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; }
    }).find(value => value?.['@type'] === 'Product');
    const title = document.querySelector('h1')?.textContent?.trim() || jsonLd?.name || null;
    return { title, price: jsonLd?.offers?.price ?? null, sku: jsonLd?.sku ?? null, loggedIn: ![...document.querySelectorAll('a')].some(link => link.textContent?.trim() === 'Login') };
  });
}

async function domOffer(page: Page) {
  return page.evaluate(() => {
    const element = [...document.querySelectorAll('#product-0 a, #product-0 div, body a')]
      .find(node => /\d[\d,]*\s*SuperCoins?\s+cashback\s+on\s+this\s+product/i.test(node.textContent || ''));
    if (!element) return null;
    return { text: element.textContent?.trim() ?? '', selector: '#product-0 a', textPattern: '\\d[\\d,]* SuperCoins cashback on this product' };
  });
}

async function run() {
  let context: BrowserContext | null = null;
  const networkEvidence: Array<SuperCoinEvidence & { endpoint: string }> = [];
  const pending = new Set<Promise<void>>();
  try {
    context = await chromium.launchPersistentContext(profileDir, { channel: process.env.FLIPKART_BROWSER_CHANNEL ?? 'chrome', headless: process.env.FLIPKART_HEADLESS === 'true', viewport: { width: 1440, height: 1000 } });
    const page = context.pages()[0] ?? await context.newPage();
    page.on('response', response => {
      const task = (async () => {
        if (!response.url().includes('flipkart.com')) return;
        if (!/json/i.test(response.headers()['content-type'] ?? '')) return;
        const length = Number(response.headers()['content-length'] ?? 0); if (length > 2_000_000) return;
        try {
          const body = await response.json();
          findSuperCoinEvidence(body).forEach(evidence => networkEvidence.push({ ...evidence, endpoint: endpointWithoutQuery(response.url()) }));
        } catch { /* Non-JSON or body unavailable after navigation; DOM remains authoritative fallback. */ }
      })().finally(() => pending.delete(task));
      pending.add(task);
    });
    await page.goto(productUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(5_000);
    await Promise.allSettled([...pending]);
    const product = await productDetails(page);
    const dom = await domOffer(page);
    const selectedNetwork = networkEvidence.find(value => value.coinAmount !== null) ?? networkEvidence[0] ?? null;
    const sourceText = selectedNetwork?.text ?? dom?.text ?? '';
    const parsed = parseSuperCoinText(sourceText);
    const coinAmount = selectedNetwork?.coinAmount ?? parsed.coinAmount;
    const explicitPercentage = selectedNetwork?.explicitPercentage ?? parsed.explicitPercentage;
    const price = rupees(product.price);
    const derivedPercentage = deriveSuperCoinPercentage(coinAmount, price);
    const result = {
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      product: { url: endpointWithoutQuery(productUrl), title: product.title, sku: product.sku, price, currency: 'INR' },
      offer: {
        status: sourceText ? 'detected' : product.loggedIn ? 'unknown' : 'unknown',
        type: sourceText ? 'supercoins_cashback' : null,
        coinAmount,
        explicitPercentage,
        derivedPercentage,
        isHundredPercent: explicitPercentage === 100 ? true : explicitPercentage !== null ? false : 'unknown',
        conditions: null,
        rawDisplayText: sourceText || null,
      },
      source: selectedNetwork
        ? { type: 'api_json', endpoint: selectedNetwork.endpoint, jsonPath: selectedNetwork.path }
        : dom ? { type: 'rendered_dom', selector: dom.selector, textPattern: dom.textPattern } : null,
      authenticated: product.loggedIn,
      diagnostics: { networkCandidateCount: networkEvidence.length, note: !product.loggedIn ? 'Sign in in the opened persistent Chrome profile, then rerun.' : sourceText ? 'Offer verified from page evidence.' : 'No verifiable SuperCoins offer evidence found.' },
    };
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(result, null, 2));
  } finally { await context?.close(); }
}

void run().catch(error => { console.error(JSON.stringify({ status: 'error', message: error instanceof Error ? error.message : String(error) })); process.exitCode = 1; });
