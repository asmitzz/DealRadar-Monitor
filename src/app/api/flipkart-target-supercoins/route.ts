import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { requireWriteAccess } from '@/lib/api';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const file = path.join(process.cwd(), '.dealradar', 'flipkart-target-supercoins.json');
  try {
    const snapshot = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return NextResponse.json(snapshot, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return NextResponse.json({
        status: 'not_started',
        thresholdPercentage: 50,
        coverage: { total: 0, checked: 0, failed: 0, deals: 0 },
        items: [],
        message: 'The assured watch list has not been scanned yet.',
      }, { headers: { 'Cache-Control': 'no-store' } });
    }
    return NextResponse.json({ error: 'Could not read the assured SuperCoins scan.' }, { status: 500 });
  }
}

const STOP_FILE = path.join(process.cwd(), '.dealradar', 'flipkart-supercoin-scan.stop');

function scanPids() {
  return new Promise<number[]>(resolve => {
    execFile('pgrep', ['-f', 'scripts/flipkart-supercoin-refresh.ts'], (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      resolve(stdout.trim().split('\n').map(value => Number(value)).filter(pid => pid > 0));
    });
  });
}

function markStopped() {
  const file = path.join(process.cwd(), '.dealradar', 'flipkart-target-supercoins.json');
  try {
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as {
      status?: string;
      live?: { status?: string; message?: string | null } | null;
      items?: unknown;
      coverage?: unknown;
    };
    if (snapshot.status !== 'running' && snapshot.status !== 'waiting' && !snapshot.live) return;
    const waiting = snapshot.status === 'waiting';
    const next = {
      ...snapshot,
      status: waiting ? 'complete' : 'failed',
      message: 'Scan stopped. Automatic scanning is off.',
      live: waiting ? null : { ...(snapshot.live ?? {}), status: 'failed', message: 'Scan stopped. Automatic scanning is off.' },
    };
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, JSON.stringify(next));
    renameSync(temporary, file);
  } catch {
    // A missing snapshot has nothing to mark as stopped.
  }
}

async function stopScan() {
  mkdirSync(path.dirname(STOP_FILE), { recursive: true });
  writeFileSync(STOP_FILE, new Date().toISOString());
  const pids = await scanPids();
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* The scan already exited. */ }
  }
  markStopped();
  return NextResponse.json({ stopped: true }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  const body = await request.json().catch(() => ({})) as { action?: string };
  if (body.action === 'stop') return stopScan();
  if (existsSync(STOP_FILE)) unlinkSync(STOP_FILE);
  if ((await scanPids()).length > 0) {
    return NextResponse.json({ error: 'A SuperCoins scan is already running.' }, { status: 409, headers: { 'Cache-Control': 'no-store' } });
  }
  const directory = path.join(process.cwd(), '.dealradar');
  mkdirSync(directory, { recursive: true });
  const log = openSync(path.join(directory, 'flipkart-supercoin-scan.log'), 'a');
  const tsx = path.join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const child = spawn(tsx, ['--env-file=.env', 'scripts/flipkart-supercoin-refresh.ts', '--targets', 'data/flipkart-watch-targets.json'], {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', log, log],
  });
  child.unref();
  return NextResponse.json({ started: true }, { headers: { 'Cache-Control': 'no-store' } });
}
