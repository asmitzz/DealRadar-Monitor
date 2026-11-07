import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';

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
