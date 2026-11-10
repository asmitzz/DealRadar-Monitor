import { NextResponse } from 'next/server';
import {
  handleManualSupercoinPinsCallback,
  type TelegramUpdate,
} from '@/lib/manual-supercoin-telegram-pins';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const update = await request.json() as TelegramUpdate;
    const result = await handleManualSupercoinPinsCallback(update);
    return NextResponse.json({ ok: true, ...result }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('telegram_webhook_failed', error);
    // Always 200 so Telegram does not retry aggressively on app errors.
    return NextResponse.json({ ok: false }, { status: 200 });
  }
}
