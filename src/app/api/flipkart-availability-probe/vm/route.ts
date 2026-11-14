import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import { query } from '@/lib/db';
import {
  emptyAvailabilityProbeReport,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';
import { fetchVmAvailabilityProbeRaw, vmSshConfig } from '@/lib/vm-logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function alertsOffIds() {
  const result = await query<{ productId: string }>(
    `SELECT product_id AS "productId"
     FROM flipkart_manual_supercoin_watches
     WHERE scan_notify = false`,
  );
  return new Set(result.rows.map(row => row.productId));
}

export async function GET() {
  try {
    const { text, host, file } = await fetchVmAvailabilityProbeRaw();
    let report: AvailabilityProbeReport = emptyAvailabilityProbeReport();
    try {
      const parsed = JSON.parse(text) as AvailabilityProbeReport;
      if (parsed && Array.isArray(parsed.rows)) report = parsed;
    } catch {
      // empty / missing remote file → idle report
    }
    const hidden = await alertsOffIds();
    const rows = report.rows.filter(row => !hidden.has(row.productId));
    const hiddenCount = report.rows.length - rows.length;
    return NextResponse.json({
      ...report,
      rows,
      done: Math.max(0, Number(report.done ?? 0) - hiddenCount),
      total: Math.max(0, Number(report.total ?? 0) - hiddenCount),
      host: vmSshConfig().host || host,
      file,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
