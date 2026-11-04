export type ExtractedLink = { originalUrl: string; normalizedUrl: string; domain: string; linkType: 'outbound' };

const urlPattern = /https?:\/\/[^\s<>()]+/gi;
export function normalizeUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(key)) url.searchParams.delete(key);
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString();
  } catch { return null; }
}
export function extractLinks(text: string): ExtractedLink[] {
  const seen = new Set<string>();
  return [...text.matchAll(urlPattern)].flatMap(match => {
    const originalUrl = match[0].replace(/[.,!?;:]+$/, '');
    const normalizedUrl = normalizeUrl(originalUrl);
    if (!normalizedUrl || seen.has(normalizedUrl)) return [];
    seen.add(normalizedUrl);
    return [{ originalUrl, normalizedUrl, domain: new URL(normalizedUrl).hostname.toLowerCase(), linkType: 'outbound' as const }];
  });
}

export async function resolveShortLink(value: string, fetcher: typeof fetch = fetch): Promise<string> {
  const input = new URL(value);
  if (input.hostname.toLowerCase() !== 't.co') return input.toString();
  const request = async (method: 'HEAD' | 'GET') => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetcher(input, {
        method, redirect: 'manual', cache: 'no-store', signal: controller.signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; DealRadar/0.1; +local)',
          ...(method === 'GET' ? { range: 'bytes=0-0' } : {}),
        },
      });
      const location = response.headers.get('location');
      if (!location) return null;
      const resolved = new URL(location, input);
      return ['http:', 'https:'].includes(resolved.protocol) ? resolved.toString() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return await request('HEAD') ?? await request('GET') ?? input.toString();
}

export async function resolveExtractedLinks(urls: string[]): Promise<ExtractedLink[]> {
  const resolved = await Promise.all(urls.slice(0, 4).map(async originalUrl => {
    const destination = await resolveShortLink(originalUrl);
    const normalizedUrl = normalizeUrl(destination) ?? originalUrl;
    return { originalUrl, normalizedUrl, domain: new URL(normalizedUrl).hostname.toLowerCase(), linkType: 'outbound' as const };
  }));
  return [...new Map(resolved.map(link => [link.normalizedUrl, link])).values()];
}
