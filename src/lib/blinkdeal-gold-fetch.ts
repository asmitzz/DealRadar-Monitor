/** Myntra gold-coin HTML fetch with browser-like headers + short retries (cart catalogue writer). */

import { parseBlinkDealHtml, type BlinkDealProduct } from './blinkdeal';
import {
  MYNTRA_BROWSER_UA,
  formatFetchFailureMessage,
  isRetryableCartFetchError,
} from './blinkdeal-cart-fetch';

export const MYNTRA_GOLD_PAGE_URL = 'https://www.myntra.com/gold-coin';

const DEFAULT_MAX_ATTEMPTS = 3;

export type FetchMyntraGoldCatalogueInput = {
  url?: string;
  timeoutMs: number;
  cookie?: string;
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  retryDelayMs?: number;
};

export function myntraGoldPageHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-IN,en;q=0.9',
    referer: 'https://www.myntra.com/',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'same-origin',
    'upgrade-insecure-requests': '1',
    'user-agent': MYNTRA_BROWSER_UA,
  };
  const trimmed = String(cookie || '').trim();
  if (trimmed) headers.cookie = trimmed;
  return headers;
}

async function defaultSleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(input: FetchMyntraGoldCatalogueInput, attempt: number): number {
  if (input.retryDelayMs != null) return Math.max(0, input.retryDelayMs);
  const base = 400 + attempt * 350;
  const jitter = Math.floor(Math.random() * 750);
  return Math.min(1500, base + jitter);
}

function networkError(caught: unknown): Error & { retryable?: boolean } {
  const message = formatFetchFailureMessage(caught);
  const name = caught instanceof Error ? caught.name : 'Error';
  const retryable =
    name === 'AbortError'
    || /abort|timeout|fetch failed|econnreset|etimedout|enotfound|network/i.test(message);
  return Object.assign(new Error(message), {
    name: name === 'AbortError' ? 'AbortError' : 'Error',
    retryable,
  });
}

async function fetchOnce(input: {
  url: string;
  timeoutMs: number;
  cookie?: string;
  fetchImpl: typeof fetch;
}): Promise<BlinkDealProduct[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    let response: Response;
    try {
      response = await input.fetchImpl(input.url, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'follow',
        signal: controller.signal,
        headers: myntraGoldPageHeaders(input.cookie),
      });
    } catch (caught) {
      throw networkError(caught);
    }

    const html = await response.text();
    if (!response.ok) {
      const retryable = response.status === 403 || response.status === 429 || response.status >= 500;
      throw Object.assign(
        new Error(`Myntra gold page returned HTTP ${response.status}: ${html.slice(0, 300)}`),
        { status: response.status, retryable },
      );
    }
    if (!html.trim()) {
      throw Object.assign(new Error('Myntra gold page returned empty HTML.'), { retryable: true });
    }
    return parseBlinkDealHtml(html).products;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * GET gold-coin catalogue HTML with cookie + browser headers.
 * Retries transient 403 / 429 / 5xx / network / abort.
 */
export async function fetchMyntraGoldCatalogueProducts(
  input: FetchMyntraGoldCatalogueInput,
): Promise<BlinkDealProduct[]> {
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleep = input.sleep ?? defaultSleep;
  const url = input.url ?? MYNTRA_GOLD_PAGE_URL;

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fetchOnce({
        url,
        timeoutMs: input.timeoutMs,
        cookie: input.cookie,
        fetchImpl,
      });
    } catch (caught) {
      lastError = caught;
      const canRetry = attempt < maxAttempts - 1 && isRetryableCartFetchError(caught);
      if (!canRetry) throw caught;
      await sleep(retryDelayMs(input, attempt));
    }
  }
  throw lastError;
}
