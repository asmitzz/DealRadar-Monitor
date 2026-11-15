import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  emptyAvailabilityProbeReport,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';
import { fetchVmAvailabilityProbeRaw, vmSshConfig } from '@/lib/vm-logs';
import { decorateAvailabilityProbeRows } from '@/lib/availability-probe-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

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
    const rows = await decorateAvailabilityProbeRows(report.rows);
    return NextResponse.json({
      ...report,
      rows,
      host: vmSshConfig().host || host,
      file,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
