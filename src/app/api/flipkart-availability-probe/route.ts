import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import { query } from '@/lib/db';
import {
  AVAILABILITY_PROBE_FILE,
  emptyAvailabilityProbeReport,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';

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

async function alertsOffIds() {
  const result = await query<{ productId: string }>(
    `SELECT product_id AS "productId"
     FROM flipkart_manual_supercoin_watches
     WHERE scan_notify = false`,
  );
  return new Set(result.rows.map(row => row.productId));
}

export async function GET() {
  const report = await readReport();
  const hidden = await alertsOffIds();
  const rows = report.rows.filter(row => !hidden.has(row.productId));
  const hiddenCount = report.rows.length - rows.length;
  return NextResponse.json({
    ...report,
    rows,
    done: Math.max(0, report.done - hiddenCount),
    total: Math.max(0, report.total - hiddenCount),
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
