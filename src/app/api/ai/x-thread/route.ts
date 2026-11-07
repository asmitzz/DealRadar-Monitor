import { NextResponse } from 'next/server';
import { z } from 'zod';
import { errorResponse, requireWriteAccess } from '@/lib/api';
import { generateXHook } from '@/lib/x-thread';
import type { XThreadInput } from '@/lib/x-thread-copy';

export const runtime = 'nodejs';

const schema = z.object({
  title: z.string().trim().max(300).nullable(),
  price: z.number().nonnegative().nullable(),
  seller: z.string().trim().max(160).nullable(),
  productUrl: z.string().url().max(2048),
  checked: z.number().int().min(0).max(5000),
  deliverable: z.array(z.object({
    pincode: z.string().trim().regex(/^\d{6}$/),
    place: z.string().trim().max(80),
    delivery: z.string().trim().max(80).nullable(),
  })).max(500),
});

export async function POST(request: Request) {
  try {
    requireWriteAccess(request);
    const input = schema.parse(await request.json()) satisfies XThreadInput;
    const result = await generateXHook(input);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
