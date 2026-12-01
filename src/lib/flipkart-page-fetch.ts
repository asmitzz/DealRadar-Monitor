/**
 * Shared Flipkart `/api/4/page/fetch` helper (availability probe / hot-cart live SC).
 */

const PAGE_FETCH_URL = 'https://www.flipkart.com/api/4/page/fetch';
const PAGE_FETCH_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function pageUriFromProductUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    const uri = `${parsed.pathname}${parsed.search}`;
    return uri.length > 1 ? uri : null;
  } catch {
    return null;
  }
}

/**
 * POST page/fetch and return stringified JSON payload.
 * Requires buy-box CTA markers (same as availability probe).
 */
export async function fetchFlipkartPageFetchRaw(
  url: string,
  options?: { cookie?: string; timeoutMs?: number },
): Promise<string> {
  const pageUri = pageUriFromProductUrl(url);
  if (!pageUri) throw new Error('bad pageUri');
  const cookie = String(options?.cookie || '').trim();
  const timeoutMs = Math.max(1_000, Math.floor(options?.timeoutMs ?? 25_000));
  const response = await fetch(PAGE_FETCH_URL, {
    method: 'POST',
    headers: {
      Accept: '*/*',
      'Content-Type': 'application/json',
      'User-Agent': PAGE_FETCH_UA,
      'X-User-Agent': `${PAGE_FETCH_UA} FKUA/website/42/website/Desktop`,
      Origin: 'https://www.flipkart.com',
      Referer: url,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify({
      pageUri,
      pageContext: { trackingContext: { context: {} }, networkSpeed: 10000 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const payload = await response.json() as unknown;
  if (!payload || typeof payload !== 'object') throw new Error('empty page/fetch');
  const raw = JSON.stringify(payload);
  if (!raw.includes('productActionButtonType')) {
    throw new Error('page/fetch missing buy-box signals');
  }
  return raw;
}
