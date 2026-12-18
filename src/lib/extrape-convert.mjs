import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const urlPattern = /https?:\/\/[^\s"'<>]+/g;

/** pm2 workers do not always inherit .env; fall back to the repo file. */
function envValue(key) {
  const fromEnv = String(process.env[key] || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const prefix = `${key}=`;
    for (const line of readFileSync(join(process.cwd(), '.env'), 'utf8').split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      let value = line.slice(prefix.length).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      return value.trim();
    }
  } catch { /* no .env */ }
  return '';
}

function collectUrls(value, found = []) {
  if (typeof value === 'string') {
    const variants = [value];
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) variants.push(decoded);
    } catch {
      // not URI encoded
    }
    for (const variant of variants) {
      for (const candidate of variant.match(urlPattern) ?? []) {
        try {
          found.push(new URL(candidate.replace(/[),.;]+$/, '')).toString());
        } catch {
          // ignore malformed
        }
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, found);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectUrls(item, found);
  }
  return found;
}

export function parseExtraPeResponse(payload, originalUrl) {
  if (payload && typeof payload === 'object' && typeof payload.errorMessage === 'string' && payload.errorMessage) {
    throw new Error(`ExtraPe: ${payload.errorMessage}`);
  }
  const original = new URL(originalUrl).toString();
  const urls = [...new Set(collectUrls(payload))];
  const converted = urls.find((candidate) => {
    const host = new URL(candidate).hostname.toLowerCase();
    return candidate !== original && (
      host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in')
    );
  }) ?? urls.find((candidate) => candidate !== original);
  if (!converted) {
    throw new Error('ExtraPe did not return a converted link');
  }
  return converted;
}

export function looksLikeExtraPe(url, productUrl) {
  if (url === productUrl) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('extrape')
      || host.includes('bit.ly')
      || host.includes('fkrt.co')
      || host === 'myntr.in'
      || host.endsWith('.myntr.in');
  } catch {
    return false;
  }
}

export async function convertWithExtraPe(originalUrl) {
  const input = new URL(originalUrl);
  if (!['http:', 'https:'].includes(input.protocol)) {
    throw new Error('Only HTTP product links can be converted');
  }
  const accessToken = envValue('EXTRAPE_ACCESS_TOKEN');
  if (!accessToken) {
    throw new Error('ExtraPe is not configured on the catalogue server');
  }
  const remember = envValue('EXTRAPE_REMEMBER_ME_TOKEN');
  const convertUrl = envValue('EXTRAPE_CONVERT_URL') || 'https://www.extrape.com/handler/convertText';
  const cookie = envValue('EXTRAPE_COOKIE') || [
    `accessToken=${accessToken}`,
    remember ? `rm=${remember}` : '',
  ].filter(Boolean).join('; ');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(convertUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*',
        'content-type': 'application/json',
        accesstoken: accessToken,
        ...(remember ? { remembermetoken: remember } : {}),
        ...(cookie ? { cookie } : {}),
        origin: 'https://www.extrape.com',
        referer: 'https://www.extrape.com/link-converter',
      },
      body: JSON.stringify({
        inputText: encodeURIComponent(input.toString()),
        bitlyConvert: false,
        advanceMode: false,
      }),
      signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error('ExtraPe authentication expired');
    }
    if (!response.ok) {
      throw new Error(`ExtraPe conversion failed (${response.status})`);
    }
    const text = await response.text();
    let payload = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // plain text
    }
    return parseExtraPeResponse(payload, input.toString());
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('ExtraPe conversion timed out');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
