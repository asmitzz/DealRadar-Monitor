import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  availabilityProbeWorkerFromPath,
  emptyAvailabilityProbeReport,
  resolveAvailabilityProbeReports,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';
import { fetchVmAvailabilityProbeRaw, vmSshConfig } from '@/lib/vm-logs';
import { decorateAvailabilityProbeRows } from '@/lib/availability-probe-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function parseVmProbePayload(text: string): AvailabilityProbeReport {
  const chunks = text.split('---FILE---').map(part => part.trim()).filter(Boolean);
  const shards: AvailabilityProbeReport[] = [];
  let legacy: AvailabilityProbeReport | null = null;
  for (const chunk of chunks) {
    const nl = chunk.indexOf('\n');
    const filePath = nl >= 0 ? chunk.slice(0, nl).trim() : '';
    const body = nl >= 0 ? chunk.slice(nl + 1).trim() : chunk;
    if (!body || body === '{}') continue;
    try {
      const parsed = JSON.parse(body) as AvailabilityProbeReport;
      if (!parsed || !Array.isArray(parsed.rows)) continue;
      const fromPath = availabilityProbeWorkerFromPath(filePath);
      if (fromPath) {
        shards.push({ ...parsed, worker: parsed.worker ?? fromPath });
      } else {
        legacy = parsed;
      }
    } catch {
      // skip bad chunk
    }
  }
  if (!shards.length && !legacy) {
    // Legacy: raw single JSON without ---FILE--- markers
    try {
      const parsed = JSON.parse(text) as AvailabilityProbeReport;
      if (parsed && Array.isArray(parsed.rows)) return parsed;
    } catch {
      // empty
    }
    return emptyAvailabilityProbeReport();
  }
  return resolveAvailabilityProbeReports({ shards, legacy });
}

export async function GET() {
  try {
    const { text, host, file } = await fetchVmAvailabilityProbeRaw();
    const report = parseVmProbePayload(text);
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
