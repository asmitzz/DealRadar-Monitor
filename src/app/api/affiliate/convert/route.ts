import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import { convertWithExtraPe } from '@/lib/extrape-provider';

export const runtime = 'nodejs';
const schema = z.object({ url: z.string().url().max(2048) });

export async function POST(request: NextRequest) {
  try {
    requireWriteAccess(request);
    const { url } = schema.parse(await request.json());
    const affiliateUrl = await convertWithExtraPe(url);
    return NextResponse.json({ affiliateUrl, provider: 'extrape' });
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof Error && (error.message.startsWith('ExtraPe') || error.message.startsWith('Only HTTP'))) return NextResponse.json({ error: error.message }, { status: 502 });
    return errorResponse(error);
  }
}
