import fs from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  emptyHotCartReport,
  HOT_CART_REPORT_FILE,
  resolveHotCartReportStatus,
  type HotCartReport,
} from '@/lib/hot-cart-stock';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function readLocalReport(): Promise<HotCartReport> {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), HOT_CART_REPORT_FILE), 'utf8');
    const parsed = JSON.parse(raw) as HotCartReport;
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
    const report = await readLocalReport();
    return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
