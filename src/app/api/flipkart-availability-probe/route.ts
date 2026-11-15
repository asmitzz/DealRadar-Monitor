import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import {
  AVAILABILITY_PROBE_FILE,
  emptyAvailabilityProbeReport,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';
import { decorateAvailabilityProbeRows } from '@/lib/availability-probe-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const reportPath = path.join(process.cwd(), AVAILABILITY_PROBE_FILE);
async function readReport(): Promise<AvailabilityProbeReport> {
  try {
    const raw = await readFile(reportPath, 'utf8');
    const parsed = JSON.parse(raw) as AvailabilityProbeReport;
    if (!parsed || !Array.isArray(parsed.rows)) return emptyAvailabilityProbeReport();
    return parsed;
  } catch {
    return emptyAvailabilityProbeReport();
  }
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
