import { getEnv } from './env';
import { resolveShortLink } from './link-utils';

const urlPattern = /https?:\/\/[^\s"'<>]+/g;

function collectUrls(value: unknown, found: string[] = []): string[] {
  if (typeof value === 'string') {
    const variants = [value];
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) variants.push(decoded);
    } catch { /* not URI encoded */ }
    for (const variant of variants) for (const candidate of variant.match(urlPattern) ?? []) {
      try { found.push(new URL(candidate.replace(/[),.;]+$/, '')).toString()); } catch { /* ignore malformed URLs */ }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, found);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectUrls(item, found);
  }
  return found;
}

export function parseExtraPeResponse(payload: unknown, originalUrl: string): string {
  if (payload && typeof payload === 'object') {
    const errorMessage = 'errorMessage' in payload && typeof payload.errorMessage === 'string' ? payload.errorMessage : null;
    if (errorMessage) throw new Error(`ExtraPe: ${errorMessage}`);
  }
  const original = new URL(originalUrl);
  const urls = [...new Set(collectUrls(payload))];
  const converted = urls.find(candidate => {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    return candidate !== original.toString() && (
      host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in')
    );
  }) ?? urls.find(candidate => candidate !== original.toString());
  if (!converted) throw new Error('ExtraPe did not return a converted link. The session may have expired or the store may be unsupported.');
  return converted;
}

export async function convertWithExtraPe(originalUrl: string): Promise<string> {
  const input = new URL(await resolveShortLink(originalUrl));
  if (!['http:', 'https:'].includes(input.protocol)) throw new Error('Only HTTP product links can be converted.');
  const env = getEnv();
  if (!env.EXTRAPE_ACCESS_TOKEN) throw new Error('ExtraPe is not configured. Add fresh ExtraPe credentials to .env.');
  const cookie = env.EXTRAPE_COOKIE || [
    `accessToken=${env.EXTRAPE_ACCESS_TOKEN}`,
    env.EXTRAPE_REMEMBER_ME_TOKEN ? `rm=${env.EXTRAPE_REMEMBER_ME_TOKEN}` : '',
  ].filter(Boolean).join('; ');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(env.EXTRAPE_CONVERT_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        accesstoken: env.EXTRAPE_ACCESS_TOKEN,
        ...(env.EXTRAPE_REMEMBER_ME_TOKEN ? { remembermetoken: env.EXTRAPE_REMEMBER_ME_TOKEN } : {}),
        ...(cookie ? { cookie } : {}),
        origin: 'https://www.extrape.com',
        referer: 'https://www.extrape.com/link-converter',
      },
      body: JSON.stringify({ inputText: encodeURIComponent(input.toString()), bitlyConvert: false, advanceMode: false }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) throw new Error('ExtraPe authentication expired. Refresh the credentials in .env.');
    if (!response.ok) throw new Error(`ExtraPe conversion failed (${response.status}).`);
    const text = await response.text();
    let payload: unknown = text;
    try { payload = JSON.parse(text); } catch { /* some responses may be plain text */ }
    return parseExtraPeResponse(payload, input.toString());
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('ExtraPe conversion timed out.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
