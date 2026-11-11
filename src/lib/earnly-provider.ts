import { getEnv } from './env';
import { resolveShortLink } from './link-utils';

export function parseEarnlyResponse(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim()) {
      throw new Error(`Earnly: ${record.error}`);
    }
    if (typeof record.message === 'string' && /unauthor|expired|invalid|forbidden/i.test(record.message)) {
      throw new Error(`Earnly: ${record.message}`);
    }
    if (typeof record.link === 'string' && /^https?:\/\//i.test(record.link)) {
      return record.link.trim();
    }
  }
  if (typeof payload === 'string' && /^https?:\/\//i.test(payload.trim())) {
    return payload.trim();
  }
  throw new Error('Earnly did not return a converted link. The session may have expired.');
}

export async function convertWithEarnly(originalUrl: string): Promise<string> {
  const input = new URL(await resolveShortLink(originalUrl));
  if (!['http:', 'https:'].includes(input.protocol)) {
    throw new Error('Only HTTP product links can be converted.');
  }
  const env = getEnv();
  if (!env.EARNLY_AUTH_TOKEN) {
    throw new Error('Earnly is not configured. Add EARNLY_AUTH_TOKEN to .env.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(env.EARNLY_CONVERT_URL, {
      method: 'POST',
      headers: {
        accept: '*/*',
        'content-type': 'application/json',
        authorization: env.EARNLY_AUTH_TOKEN,
        origin: 'https://www.earnly.in',
        referer: 'https://www.earnly.in/',
      },
      body: JSON.stringify({
        text: input.toString(),
        multiLinks: 1,
        source: 1,
      }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('Earnly authentication expired. Refresh EARNLY_AUTH_TOKEN in .env.');
    }
    if (!response.ok) {
      throw new Error(`Earnly conversion failed (${response.status}).`);
    }
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Some responses may be plain text URLs.
    }
    return parseEarnlyResponse(payload);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Earnly conversion timed out.');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
