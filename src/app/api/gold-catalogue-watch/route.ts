import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { requireWriteAccess } from '@/lib/api';
import {
  DEFAULT_GOLD_CATALOGUE_SETTINGS,
  mergeLiveItems,
  recomputeDeals,
  type GoldCatalogueItem,
  type GoldCatalogueSettings,
  type GoldCatalogueSnapshot,
} from '@/lib/gold-catalogue-watch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SNAPSHOT = path.join(process.cwd(), '.dealradar', 'gold-catalogue-watch.json');
const STOP_FILE = path.join(process.cwd(), '.dealradar', 'gold-catalogue-watch.stop');
const CATALOGUE = path.join(process.cwd(), 'data', 'gold-catalogue.json');
const PROCESS_MATCH = 'scripts/gold-catalogue-watch.py';

function catalogueBrands() {
  try {
    const payload = JSON.parse(readFileSync(CATALOGUE, 'utf8')) as { brands?: string[]; products?: Array<{ brand?: string | null }> };
    if (Array.isArray(payload.brands) && payload.brands.length) return payload.brands;
    return [...new Set((payload.products ?? []).map(product => product.brand).filter((value): value is string => Boolean(value)))].sort();
  } catch {
    return [] as string[];
  }
}

function emptySnapshot(): GoldCatalogueSnapshot & { brands: string[] } {
  return {
    status: 'not_started',
    settings: {
      maxRatePerGram: Number(process.env.GOLD_CATALOGUE_MAX_RATE) || DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram,
      referenceRatePerGram: Number(process.env.GOLD_CATALOGUE_REFERENCE_RATE) || DEFAULT_GOLD_CATALOGUE_SETTINGS.referenceRatePerGram,
    },
    coverage: { total: 0, checked: 0, failed: 0, deals: 0, inStock: 0 },
    items: [],
    brands: catalogueBrands(),
    message: 'The gold catalogue has not been scanned yet.',
  };
}

function coverageFrom(items: GoldCatalogueItem[], total?: number) {
  return {
    total: total ?? items.length,
    checked: items.length,
    failed: items.filter(item => item.failed).length,
    deals: items.filter(item => item.isDeal).length,
    inStock: items.filter(item => item.stockStatus === 'in_stock').length,
  };
}

function applySettings(snapshot: GoldCatalogueSnapshot): GoldCatalogueSnapshot {
  const settings = {
    maxRatePerGram: snapshot.settings?.maxRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram,
    referenceRatePerGram: snapshot.settings?.referenceRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.referenceRatePerGram,
  };
  const liveItems = snapshot.live?.items ? recomputeDeals(snapshot.live.items, settings.maxRatePerGram) : undefined;
  const items = recomputeDeals(mergeLiveItems(snapshot.items ?? [], liveItems), settings.maxRatePerGram);
  return {
    ...snapshot,
    settings,
    items,
    coverage: snapshot.coverage ? { ...snapshot.coverage, deals: items.filter(item => item.isDeal).length } : coverageFrom(items),
    live: snapshot.live
      ? {
          ...snapshot.live,
          items: liveItems,
          coverage: snapshot.live.coverage
            ? { ...snapshot.live.coverage, deals: (liveItems ?? []).filter(item => item.isDeal).length }
            : coverageFrom(liveItems ?? []),
        }
      : snapshot.live,
  };
}

export async function GET() {
  try {
    const snapshot = await reclaimOrphanedScan(JSON.parse(await readFile(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot);
    return NextResponse.json({ ...applySettings(snapshot), brands: catalogueBrands() }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return NextResponse.json(emptySnapshot(), { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({ error: 'Could not read the gold catalogue watch scan.' }, { status: 500 });
  }
}

function scanPids() {
  return new Promise<number[]>(resolve => {
    execFile('pgrep', ['-f', PROCESS_MATCH], (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(stdout.trim().split('\n').map(value => Number(value)).filter(pid => pid > 0));
    });
  });
}

function writeSnapshot(next: GoldCatalogueSnapshot) {
  mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
  const temporary = `${SNAPSHOT}.tmp`;
  writeFileSync(temporary, JSON.stringify(next));
  renameSync(temporary, SNAPSHOT);
}

function markStopped(message = 'Scan stopped. Automatic scanning is off.') {
  try {
    const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot;
    if (snapshot.status !== 'running' && snapshot.status !== 'waiting' && !snapshot.live) return;
    const waiting = snapshot.status === 'waiting';
    const lanes = snapshot.lanes
      ? Object.fromEntries(Object.entries(snapshot.lanes).map(([name, lane]) => [
          name,
          {
            ...lane,
            status: waiting || lane.status === 'complete' || lane.status === 'idle' ? (lane.status === 'waiting' ? 'complete' : lane.status) : 'failed',
            message: lane.status === 'running' || lane.status === 'waiting' ? message : lane.message,
            items: [],
          },
        ]))
      : snapshot.lanes;
    writeSnapshot({
      ...snapshot,
      status: waiting || snapshot.items?.length ? 'complete' : 'failed',
      message,
      lanes,
      live: null,
    });
  } catch {
    // A missing snapshot has nothing to mark as stopped.
  }
}

async function reclaimOrphanedScan(snapshot: GoldCatalogueSnapshot) {
  const active = snapshot.status === 'running' || snapshot.status === 'waiting' || Boolean(snapshot.live);
  if (!active) return snapshot;
  if ((await scanPids()).length > 0) return snapshot;
  markStopped('Scan process exited. Press Scan to start again.');
  try {
    return JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot;
  } catch {
    return {
      ...snapshot,
      status: 'complete' as const,
      live: null,
      message: 'Scan process exited. Press Scan to start again.',
    };
  }
}

async function stopScan() {
  mkdirSync(path.dirname(STOP_FILE), { recursive: true });
  writeFileSync(STOP_FILE, new Date().toISOString());
  const pids = await scanPids();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
  }
  markStopped();
  return NextResponse.json({ stopped: true }, { headers: { 'Cache-Control': 'no-store' } });
}

function updateSettings(body: { maxRatePerGram?: number; referenceRatePerGram?: number }) {
  let snapshot: GoldCatalogueSnapshot = emptySnapshot();
  try {
    snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot;
  } catch {
    // Seed a new settings file when the first scan has not run yet.
  }
  const settings: GoldCatalogueSettings = {
    maxRatePerGram: typeof body.maxRatePerGram === 'number' && body.maxRatePerGram > 0
      ? body.maxRatePerGram
      : snapshot.settings?.maxRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram,
    referenceRatePerGram: typeof body.referenceRatePerGram === 'number' && body.referenceRatePerGram > 0
      ? body.referenceRatePerGram
      : snapshot.settings?.referenceRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.referenceRatePerGram,
  };
  const next = applySettings({ ...snapshot, settings });
  writeSnapshot(next);
  return NextResponse.json(next, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  const body = await request.json().catch(() => ({})) as {
    action?: string;
    maxRatePerGram?: number;
    referenceRatePerGram?: number;
    limit?: number;
    brand?: string;
    once?: boolean;
  };
  if (body.action === 'stop') return stopScan();
  if (body.action === 'settings') return updateSettings(body);

  if (existsSync(STOP_FILE)) unlinkSync(STOP_FILE);
  if ((await scanPids()).length > 0) {
    return NextResponse.json({ error: 'A gold catalogue scan is already running.' }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }
  const directory = path.join(process.cwd(), '.dealradar');
  mkdirSync(directory, { recursive: true });
  const log = openSync(path.join(directory, 'gold-catalogue-watch.log'), 'a');
  const args = ['run', 'scan:gold-catalogue-watch', '--'];
  if (typeof body.limit === 'number' && body.limit > 0) args.push('--limit', String(body.limit));
  if (typeof body.brand === 'string' && body.brand.trim()) args.push('--brand', body.brand.trim());
  if (body.once) args.push('--once');
  const child = spawn('npm', args, {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return NextResponse.json({ started: true }, { headers: { 'Cache-Control': 'no-store' } });
}
