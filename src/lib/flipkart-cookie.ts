import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * `source .env` / broken shell exports often keep only the first `name=value`
 * before `;`, so SuperCoins banners disappear (logged-out buy-box). Detect that
 * and re-read the full line from `.env` (quoted values supported).
 */
function looksLikeTruncatedFlipkartCookie(cookie: string) {
  return cookie.length > 0 && !cookie.includes(';');
}

function readFlipkartCookieFromDotEnv(): string | null {
  try {
    const text = readFileSync(path.join(process.cwd(), '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('FLIPKART_COOKIE=')) continue;
      let value = line.slice('FLIPKART_COOKIE='.length).trim();
      if (
        (value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      value = value.trim();
      return value || null;
    }
  } catch {
    // no .env — fall through
  }
  return null;
}

/** Sync cookie for scripts; repairs truncated shell `FLIPKART_COOKIE`. */
export function resolveFlipkartCookieEnv() {
  const fromEnv = (process.env.FLIPKART_COOKIE || process.env.FLIPKART_COOKIE_HEADER || '').trim();
  if (fromEnv && !looksLikeTruncatedFlipkartCookie(fromEnv)) return fromEnv;
  const fromFile = readFlipkartCookieFromDotEnv();
  if (fromFile && (!fromEnv || fromFile.length > fromEnv.length)) {
    process.env.FLIPKART_COOKIE = fromFile;
    return fromFile;
  }
  return fromEnv;
}
