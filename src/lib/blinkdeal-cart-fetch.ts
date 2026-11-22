/** Shared Myntra cart coupon PUT: browser-like headers + short retries for Akamai blips. */

export const BLINKDEAL_CART_CODES = ['BLINKDEAL6', 'BLINKDEAL8', 'BLINKDEAL60'] as const;

export const MYNTRA_BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_MAX_ATTEMPTS = 3;

export type BlinkDealCartFetchError = Error & {
  status?: number;
  retryAfterSeconds?: number;
  retryable?: boolean;
};

export type FetchMyntraCartCouponPayloadInput = {
  url: string;
  timeoutMs: number;
  cookie?: string;
  codes?: readonly string[];
  maxAttempts?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Fixed delay between retries (tests). Default: 400–1500ms jitter. */
  retryDelayMs?: number;
};

export function myntraCartCouponHeaders(cookie?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'en-IN,en;q=0.9',
    'content-type': 'application/json',
    origin: 'https://www.myntra.com',
    referer: 'https://www.myntra.com/checkout/cart',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'x-myntra-public-endpoint': 'true',
    'user-agent': MYNTRA_BROWSER_UA,
  };
  const trimmed = String(cookie || '').trim();
  if (trimmed) headers.cookie = trimmed;
  return headers;
}

function causeMessage(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error) return cause.message;
  if (cause != null) return String(cause);
  return null;
}

export function formatFetchFailureMessage(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error);
  const cause = causeMessage(error);
  if (cause && !base.includes(cause)) return `${base} (${cause})`;
  return base;
}

export function isRetryableCartFetchError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as BlinkDealCartFetchError;
  if (err.retryable === true) return true;
  if (err.retryable === false) return false;
  const status = err.status;
  if (status === 403 || status === 429 || (typeof status === 'number' && status >= 500)) {
    return true;
  }
  const name = err.name || '';
  const message = String(err.message || '').toLowerCase();
  if (name === 'AbortError' || message.includes('aborted') || message.includes('timeout')) {
    return true;
  }
  if (message === 'fetch failed' || message.includes('fetch failed')) return true;
  if (message.includes('econnreset') || message.includes('etimedout') || message.includes('enotfound')) {
    return true;
  }
  return false;
}

function httpError(status: number, raw: string, retryAfterSeconds?: number): BlinkDealCartFetchError {
  const retryable = status === 403 || status === 429 || status >= 500;
  return Object.assign(
    new Error(`Myntra coupon endpoint returned HTTP ${status}: ${raw.slice(0, 500)}`),
    { status, retryAfterSeconds, retryable },
  );
}

function networkError(caught: unknown): BlinkDealCartFetchError {
  const message = formatFetchFailureMessage(caught);
  const name = caught instanceof Error ? caught.name : 'Error';
  const retryable =
    name === 'AbortError'
    || /abort|timeout|fetch failed|econnreset|etimedout|enotfound|network/i.test(message);
  return Object.assign(new Error(message), {
    name: name === 'AbortError' ? 'AbortError' : 'Error',
    retryable,
    cause: caught instanceof Error ? caught : undefined,
  });
}

async function defaultSleep(ms: number) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelayMs(input: FetchMyntraCartCouponPayloadInput, attempt: number): number {
  if (input.retryDelayMs != null) return Math.max(0, input.retryDelayMs);
  // attempt is 0-based for the attempt that just failed
  const base = 400 + attempt * 350;
  const jitter = Math.floor(Math.random() * 750);
  return Math.min(1500, base + jitter);
}

async function fetchOnce(input: {
  url: string;
  timeoutMs: number;
  cookie?: string;
  codes: readonly string[];
  fetchImpl: typeof fetch;
}): Promise<{ status: number; payload: unknown; raw: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    let response: Response;
    try {
      response = await input.fetchImpl(input.url, {
        method: 'PUT',
        cache: 'no-store',
        signal: controller.signal,
        headers: myntraCartCouponHeaders(input.cookie),
        body: JSON.stringify(input.codes.map((code) => ({ code, type: 'coupon' }))),
      });
    } catch (caught) {
      throw networkError(caught);
    }

    const raw = await response.text();
    if (!response.ok) {
      const retryHeader = response.headers.get('retry-after');
      throw httpError(
        response.status,
        raw,
        retryHeader ? Number(retryHeader) || undefined : undefined,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw Object.assign(
        new Error(`Myntra coupon endpoint returned invalid JSON: ${raw.slice(0, 500)}`),
        { status: response.status, retryable: false },
      );
    }

    return { status: response.status, payload, raw };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * PUT Myntra cart coupon/edit with browser-like headers.
 * Retries transient Akamai 403 / 429 / 5xx / network / abort up to maxAttempts.
 */
export async function fetchMyntraCartCouponPayload(
  input: FetchMyntraCartCouponPayloadInput,
): Promise<{ status: number; payload: unknown; raw: string }> {
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const codes = input.codes ?? BLINKDEAL_CART_CODES;
  const fetchImpl = input.fetchImpl ?? fetch;
  const sleep = input.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fetchOnce({
        url: input.url,
        timeoutMs: input.timeoutMs,
        cookie: input.cookie,
        codes,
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
