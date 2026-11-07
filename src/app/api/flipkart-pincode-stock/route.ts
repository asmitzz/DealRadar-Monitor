import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const SCRIPT = path.join(process.cwd(), 'scripts', 'flipkart-pincode-stock.py');

function runCheck(url: string, output: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('python3', [SCRIPT, url, '--workers', '4', '--output', output], { cwd: process.cwd() });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('The pincode check took too long. Try again.'));
    }, 110_000);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
        return;
      }
      const message = stderr.trim().split('\n').filter(Boolean).at(-1) ?? '';
      reject(new Error(message && !message.startsWith('Traceback') ? message : 'Flipkart did not return a pincode check.'));
    });
  });
}

export async function POST(request: Request) {
  let body: { url?: unknown };
  try {
    body = await request.json() as { url?: unknown };
  } catch {
    return NextResponse.json({ error: 'Paste a Flipkart product URL.' }, { status: 400 });
  }
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  if (!url || url.length > 2000) return NextResponse.json({ error: 'Paste a Flipkart product URL.' }, { status: 400 });

  const directory = await mkdtemp(path.join(os.tmpdir(), 'fk-pin-'));
  const output = path.join(directory, 'report.json');
  try {
    await runCheck(url, output);
    const report = JSON.parse(await readFile(output, 'utf8')) as unknown;
    return NextResponse.json(report, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not check pincodes.';
    const status = message.includes('pid') || message.includes('pincode') || message.includes('Paste') ? 400 : 502;
    return NextResponse.json({ error: message }, { status });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
