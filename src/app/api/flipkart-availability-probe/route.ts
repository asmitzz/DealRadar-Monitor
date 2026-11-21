import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import {
  AVAILABILITY_PROBE_FILE,
  AVAILABILITY_PROBE_WORKERS,
  availabilityProbePaths,
  resolveAvailabilityProbeReports,
  type AvailabilityProbeReport,
  type AvailabilityProbeWorkerId,
} from '@/lib/manual-supercoin-availability-probe';
import { decorateAvailabilityProbeRows } from '@/lib/availability-probe-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const root = process.cwd();

async function readJsonReport(filePath: string): Promise<AvailabilityProbeReport | null> {
  // One retry — non-atomic writers can briefly expose truncated JSON.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const parsed = JSON.parse(await readFile(filePath, 'utf8')) as AvailabilityProbeReport;
      if (!parsed || !Array.isArray(parsed.rows)) return null;
      return parsed;
    } catch {
      if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  return null;
}

async function pidIsAlive(pidFile: string): Promise<boolean> {
  try {
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Mark hard-killed local shards stopped even before updatedAt heartbeat exists. */
async function withLocalPidFreshness(
  report: AvailabilityProbeReport,
  worker: AvailabilityProbeWorkerId,
): Promise<AvailabilityProbeReport> {
  if (report.status !== 'running') return report;
  const alive = await pidIsAlive(path.join(root, availabilityProbePaths(worker).pidFile));
  if (alive) return report;
  return { ...report, status: 'stopped', current: null };
}

/** Prefer both shard files; a lone leftover shard must not mask legacy. */
async function readReport(): Promise<AvailabilityProbeReport> {
  const shards: AvailabilityProbeReport[] = [];
  for (const worker of AVAILABILITY_PROBE_WORKERS) {
    const filePath = path.join(root, availabilityProbePaths(worker).reportFile);
    const parsed = await readJsonReport(filePath);
    if (!parsed) continue;
    const tagged = { ...parsed, worker: parsed.worker ?? worker };
    shards.push(await withLocalPidFreshness(tagged, worker));
  }
  const legacy = await readJsonReport(path.join(root, AVAILABILITY_PROBE_FILE));
  return resolveAvailabilityProbeReports({ shards, legacy });
}

export async function GET() {
  const report = await readReport();
  const rows = await decorateAvailabilityProbeRows(report.rows);
  return NextResponse.json({
    ...report,
    rows,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

/** Disabled — Mac must not auto-start while the VM owns dealradar-probe. */
export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
    return NextResponse.json({
      started: false,
      reason: 'mac_probe_disabled',
      error: 'Mac probe start is disabled. Use the VM dealradar-probe process.',
    }, { status: 403 });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
