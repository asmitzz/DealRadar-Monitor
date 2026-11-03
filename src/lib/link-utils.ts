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
