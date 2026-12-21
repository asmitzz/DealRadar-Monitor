/**
 * Published cashback catalog (brand-hunt.json) served by the VM.
 * Written by PUT /catalog/brand-hunt.json. Not a git deploy.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function repoRoot() {
  const candidates = [
    process.cwd(),
    join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'package.json')) && existsSync(join(dir, 'scripts'))) return dir;
  }
  return process.cwd();
}

const root = repoRoot();

export const CATALOG_PUBLIC_PATH = '/catalog/brand-hunt.json';
export const REDEEM_PUBLIC_PATH = '/catalog/redeem.json';
export const CATALOG_MAX_BYTES = 8_000_000;

export function catalogFilePath() {
  return join(root, 'data', 'tapworthy-public', 'brand-hunt.json');
}

export function redeemFilePath() {
  return join(root, 'data', 'tapworthy-public', 'redeem.json');
}

/** Public URL path → file on disk. */
export const PUBLIC_CATALOG_FILES = {
  [CATALOG_PUBLIC_PATH]: catalogFilePath,
  [REDEEM_PUBLIC_PATH]: redeemFilePath,
};

export function catalogPublishToken() {
  return String(process.env.CATALOG_PUBLISH_TOKEN || process.env.APP_ADMIN_TOKEN || '').trim();
}

export function catalogTokenMatches(presented) {
  const required = catalogPublishToken();
  const sent = String(presented || '').trim();
  if (!required || !sent) return false;
  const a = createHash('sha256').update(required).digest();
  const b = createHash('sha256').update(sent).digest();
  return timingSafeEqual(a, b);
}

export function bearerFromAuthorization(header) {
  const value = String(header || '').trim();
  if (!value.toLowerCase().startsWith('bearer ')) return '';
  return value.slice(7).trim();
}

export function catalogHitCount(payload) {
  const sections = payload && typeof payload === 'object' ? payload.sections : null;
  if (!sections || typeof sections !== 'object') return 0;
  return Object.values(sections).reduce(
    (n, section) => n + (Array.isArray(section?.hits) ? section.hits.length : 0),
    0,
  );
}

export function assertCatalogPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('catalog_not_object');
  }
  if (!payload.sections || typeof payload.sections !== 'object') {
    throw new Error('catalog_missing_sections');
  }
  if (!Array.isArray(payload.visibleSections) || payload.visibleSections.length === 0) {
    throw new Error('catalog_missing_sections');
  }
  if (catalogHitCount(payload) <= 0) {
    throw new Error('catalog_empty');
  }
}

export function writeCatalogFile(payload, path = catalogFilePath()) {
  assertCatalogPayload(payload);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload));
  renameSync(tmp, path);
  return { path, hits: catalogHitCount(payload) };
}

export function readCatalogFile(path = catalogFilePath()) {
  if (!existsSync(path)) return null;
  return readFileSync(path);
}
