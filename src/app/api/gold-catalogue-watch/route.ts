import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { requireWriteAccess } from '@/lib/api';
import {
  DEFAULT_GOLD_CATALOGUE_SETTINGS,
  GOLD_CATALOGUE_LANES,
  mergeLiveItems,
  recomputeDeals,
  type GoldCatalogueItem,
  type GoldCatalogueLaneName,
  type GoldCatalogueSettings,
  type GoldCatalogueSnapshot,
} from '@/lib/gold-catalogue-watch';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SNAPSHOT = path.join(process.cwd(), '.dealradar', 'gold-catalogue-watch.json');
const STOP_FILE = path.join(process.cwd(), '.dealradar', 'gold-catalogue-watch.stop');
const LANE_CONTROL_FILE = path.join(process.cwd(), '.dealradar', 'gold-catalogue-watch.lanes.json');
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
    controls: { enabled: Object.fromEntries(GOLD_CATALOGUE_LANES.map(lane => [lane, false])) },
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
  const controls = readLaneControls();
  return {
    ...snapshot,
    settings,
    controls: { enabled: controls },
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

function normalizeLanes(input: unknown): GoldCatalogueLaneName[] {
  const values = Array.isArray(input) ? input : typeof input === 'string' ? [input] : [];
  return values
    .map(value => String(value).trim().toLowerCase())
    .filter((value): value is GoldCatalogueLaneName => (GOLD_CATALOGUE_LANES as string[]).includes(value));
}

function defaultControls() {
  return Object.fromEntries(GOLD_CATALOGUE_LANES.map(lane => [lane, false])) as Record<GoldCatalogueLaneName, boolean>;
}

function readLaneControls() {
  const controls = defaultControls();
  try {
    const payload = JSON.parse(readFileSync(LANE_CONTROL_FILE, 'utf8')) as unknown;
    const enabled =
      payload &&
      typeof payload === 'object' &&
      'enabled' in payload &&
      (payload as { enabled?: unknown }).enabled &&
      typeof (payload as { enabled?: unknown }).enabled === 'object'
        ? (payload as { enabled: Record<string, boolean> }).enabled
        : (payload as Record<string, boolean>);
    for (const lane of GOLD_CATALOGUE_LANES) {
      if (lane in enabled) controls[lane] = Boolean(enabled[lane]);
    }
  } catch {
    // Missing control file means every lane is off until Scan.
  }
  return controls;
}

function writeLaneControls(controls: Record<GoldCatalogueLaneName, boolean>) {
  mkdirSync(path.dirname(LANE_CONTROL_FILE), { recursive: true });
  const temporary = `${LANE_CONTROL_FILE}.tmp`;
  writeFileSync(temporary, JSON.stringify({ enabled: controls, updatedAt: new Date().toISOString() }));
  renameSync(temporary, LANE_CONTROL_FILE);
}

function anyEnabled(controls: Record<GoldCatalogueLaneName, boolean>) {
  return GOLD_CATALOGUE_LANES.some(lane => controls[lane]);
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

function markLanesStopped(lanes: GoldCatalogueLaneName[] | null, message: string) {
  try {
    const snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot;
    const targets = new Set(lanes ?? GOLD_CATALOGUE_LANES);
    const nextLanes = snapshot.lanes
      ? Object.fromEntries(Object.entries(snapshot.lanes).map(([name, lane]) => {
          if (!targets.has(name as GoldCatalogueLaneName)) return [name, lane];
          if (lane.status !== 'running' && lane.status !== 'waiting') return [name, lane];
          return [name, { ...lane, status: 'idle', message, nextRunAt: null, items: [] }];
        }))
      : snapshot.lanes;
    const controls = readLaneControls();
    const stillActive = GOLD_CATALOGUE_LANES.some(name => controls[name] || nextLanes?.[name]?.status === 'running' || nextLanes?.[name]?.status === 'waiting');
    writeSnapshot({
      ...snapshot,
      status: stillActive ? snapshot.status : (snapshot.items?.length ? 'complete' : 'failed'),
      message,
      controls: { enabled: controls },
      lanes: nextLanes,
      live: stillActive ? snapshot.live : null,
    });
  } catch {
    // A missing snapshot has nothing to mark as stopped.
  }
}

async function reclaimOrphanedScan(snapshot: GoldCatalogueSnapshot) {
  const active = snapshot.status === 'running' || snapshot.status === 'waiting' || Boolean(snapshot.live);
  if (!active) return snapshot;
  if ((await scanPids()).length > 0) return snapshot;
  writeLaneControls(defaultControls());
  markLanesStopped(null, 'Scan process exited. Press Scan to start again.');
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

async function hardStopAll() {
  mkdirSync(path.dirname(STOP_FILE), { recursive: true });
  writeFileSync(STOP_FILE, new Date().toISOString());
  writeLaneControls(defaultControls());
  const pids = await scanPids();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
  }
  markLanesStopped(null, 'Scan stopped. Automatic scanning is off.');
  return NextResponse.json({ stopped: true, lanes: GOLD_CATALOGUE_LANES }, { headers: { 'Cache-Control': 'no-store' } });
}

async function stopLanes(lanes: GoldCatalogueLaneName[]) {
  if (!lanes.length) return hardStopAll();
  const controls = readLaneControls();
  for (const lane of lanes) controls[lane] = false;
  writeLaneControls(controls);
  markLanesStopped(lanes, 'Stopped.');
  if (!anyEnabled(controls)) return hardStopAll();
  return NextResponse.json({ stopped: true, lanes, controls: { enabled: controls } }, { headers: { 'Cache-Control': 'no-store' } });
}

function updateSettings(body: { maxRatePerGram?: number; referenceRatePerGram?: number }) {
  let snapshot: GoldCatalogueSnapshot = emptySnapshot();
  try {
    snapshot = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as GoldCatalogueSnapshot;
  } catch {
    // Seed a new settings file when the first scan has not run yet.
  }
  const maxRatePerGram = typeof body.maxRatePerGram === 'number' && body.maxRatePerGram > 0
    ? body.maxRatePerGram
    : snapshot.settings?.maxRatePerGram ?? DEFAULT_GOLD_CATALOGUE_SETTINGS.maxRatePerGram;
  // Threshold is the only user-facing rate. Keep referenceRatePerGram aligned for older readers.
  const settings: GoldCatalogueSettings = {
    maxRatePerGram,
    referenceRatePerGram: maxRatePerGram,
  };
  const next = applySettings({ ...snapshot, settings });
  writeSnapshot(next);
  return NextResponse.json(next, { headers: { 'Cache-Control': 'no-store' } });
}

async function ensureWatcher(body: { limit?: number; brand?: string; once?: boolean; lanes: GoldCatalogueLaneName[] }) {
  if (existsSync(STOP_FILE)) unlinkSync(STOP_FILE);
  const controls = readLaneControls();
  for (const lane of body.lanes) controls[lane] = true;
  writeLaneControls(controls);

  if ((await scanPids()).length > 0) {
    return NextResponse.json({ started: true, resumed: true, lanes: body.lanes, controls: { enabled: controls } }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const directory = path.join(process.cwd(), '.dealradar');
  mkdirSync(directory, { recursive: true });
  const log = openSync(path.join(directory, 'gold-catalogue-watch.log'), 'a');
  // Control file already holds the merged enabled set — do not pass --lanes or a
  // fresh process would wipe other running lanes back to disabled.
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
  return NextResponse.json({ started: true, resumed: false, lanes: body.lanes, controls: { enabled: controls } }, { headers: { 'Cache-Control': 'no-store' } });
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
    lane?: string;
    lanes?: string[];
  };
  const lanes = normalizeLanes(body.lanes ?? body.lane);
  if (body.action === 'stop') return stopLanes(lanes);
  if (body.action === 'settings') return updateSettings(body);

  const startLanes = lanes.length ? lanes : [...GOLD_CATALOGUE_LANES];
  return ensureWatcher({ ...body, lanes: startLanes });
}
