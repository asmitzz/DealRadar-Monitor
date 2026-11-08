import { execFile, spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import { getBlinkDealDashboard } from '@/lib/blinkdeal-repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PROCESS_MATCH = 'src/blinkdeal-worker/index.ts';

function workerPids() {
  return new Promise<number[]>((resolve) => {
    execFile('pgrep', ['-f', PROCESS_MATCH], (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(stdout.trim().split('\n').map((value) => Number(value)).filter((pid) => pid > 0));
    });
  });
}

export async function GET() {
  try {
    const dashboard = await getBlinkDealDashboard();
    const workerRunning = (await workerPids()).length > 0;
    return NextResponse.json({ ...dashboard, workerRunning }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  const body = await request.json().catch(() => ({})) as { action?: string };
  const pids = await workerPids();
  if (body.action === 'stop') {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
    }
    return NextResponse.json({ stopped: true, workerRunning: false }, { headers: { 'Cache-Control': 'no-store' } });
  }
  if (pids.length > 0) {
    return NextResponse.json({ error: 'BLINKDEAL monitor is already running.', workerRunning: true }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }
  const directory = path.join(process.cwd(), '.dealradar');
  mkdirSync(directory, { recursive: true });
  const log = openSync(path.join(directory, 'blinkdeal-worker.log'), 'a');
  const child = spawn('npm', ['run', 'worker:blinkdeal'], {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return NextResponse.json({ started: true, workerRunning: true }, { headers: { 'Cache-Control': 'no-store' } });
}
