import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import {
  isTelegramPollRunning,
  listTelegramPollPids,
  startTelegramPollProcess,
  stopTelegramPollProcess,
} from '@/lib/telegram-poll-process';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const controlSchema = z.object({
  action: z.enum(['start', 'stop']),
});

export async function GET() {
  try {
    const pids = await listTelegramPollPids();
    const running = pids.length > 0;
    return NextResponse.json({
      running,
      pid: pids[0] ?? null,
      pids,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
    const body = controlSchema.parse(await request.json());
    if (body.action === 'stop') {
      const result = await stopTelegramPollProcess();
      return NextResponse.json({
        running: false,
        ...result,
      }, { headers: { 'Cache-Control': 'no-store' } });
    }

    const result = await startTelegramPollProcess();
    const running = await isTelegramPollRunning();
    return NextResponse.json({
      running,
      ...result,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
