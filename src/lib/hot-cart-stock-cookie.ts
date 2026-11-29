/**
 * Server/script-only cookie helpers for Hot cart workers.
 * Kept out of `hot-cart-stock.ts` so client panels can import pure helpers
 * without pulling `node:fs` into the browser/Turbopack graph.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isLikelyValidFlipkartCookie,
  workerCookieEnvKey,
} from './hot-cart-stock';

function readWorkerCookieFromDotEnv(key: string, cwd = process.cwd()): string | null {
  try {
    const text = readFileSync(join(cwd, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith(`${key}=`)) continue;
      let value = line.slice(key.length + 1).trim();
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
    // no .env
  }
  return null;
}

/**
 * Prefer process.env; if truncated (common with unquoted `;` cookies / broken exports),
 * re-read the full line from `.env`.
 */
export function resolveWorkerCartCookie(
  worker: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): string | null {
  const key = workerCookieEnvKey(worker);
  if (!key) return null;
  const fromEnv = String(env[key] || '').trim();
  if (isLikelyValidFlipkartCookie(fromEnv)) return fromEnv;
  const fromFile = readWorkerCookieFromDotEnv(key, cwd);
  if (isLikelyValidFlipkartCookie(fromFile)) {
    env[key] = fromFile!;
    return fromFile;
  }
  return null;
}
