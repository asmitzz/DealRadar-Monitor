import { spawn } from 'node:child_process';
import { openSync, mkdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import { query } from '@/lib/db';
import {
  AVAILABILITY_PROBE_FILE,
  AVAILABILITY_PROBE_PID,
  emptyAvailabilityProbeReport,
  type AvailabilityProbeReport,
} from '@/lib/manual-supercoin-availability-probe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const reportPath = path.join(process.cwd(), AVAILABILITY_PROBE_FILE);
const pidPath = path.join(process.cwd(), AVAILABILITY_PROBE_PID);
const scriptPath = path.join(process.cwd(), 'scripts/flipkart-manual-supercoin-availability-probe.ts');

function loopAlive() {
  try {
    const pid = Number(readFileSync(pidPath, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
    if (loopAlive()) {
      return NextResponse.json({ started: false, reason: 'already_running' }, { status: 409 });
    }
    const directory = path.join(process.cwd(), '.dealradar');
    mkdirSync(directory, { recursive: true });
    const log = openSync(path.join(directory, 'manual-supercoin-availability-probe.log'), 'a');
    const child = spawn(
      process.execPath,
      ['./node_modules/tsx/dist/cli.mjs', '--env-file=.env', scriptPath],
      { cwd: process.cwd(), detached: true, stdio: ['ignore', log, log] },
    );
    child.unref();
    return NextResponse.json({ started: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
