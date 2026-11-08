import { NextResponse } from 'next/server';
import { killAllPincodeStockScripts } from '@/lib/flipkart-pincode-stock-process';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Stop every Flipkart / Minutes pincode scanner process. */
export async function POST() {
  killAllPincodeStockScripts();
  return NextResponse.json(
    { ok: true, message: 'Stopped Flipkart pincode scanners.' },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
