import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  emptyHotCartReport,
  resolveHotCartReportStatus,
  type HotCartReport,
} from '@/lib/hot-cart-stock';
import { fetchVmHotCartReportRaw, vmSshConfig } from '@/lib/vm-logs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseReport(text: string): HotCartReport {
  try {
    const parsed = JSON.parse(text) as HotCartReport;
    if (!parsed || typeof parsed !== 'object') return emptyHotCartReport();
    return {
      ...emptyHotCartReport(),
      ...parsed,
      status: resolveHotCartReportStatus(parsed),
      stats: { ...emptyHotCartReport().stats, ...(parsed.stats || {}) },
      shards: Array.isArray(parsed.shards) ? parsed.shards : [],
    };
  } catch {
    return emptyHotCartReport();
  }
}

export async function GET() {
  try {
    const { text, host, file } = await fetchVmHotCartReportRaw();
    const report = parseReport(text);
    return NextResponse.json({
      ...report,
      host: vmSshConfig().host || host,
      file,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
