import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess, sourceSchema } from '@/lib/api';
import { updateSource } from '@/lib/repositories';
export const runtime = 'nodejs';
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try { requireWriteAccess(request); const source = await updateSource((await context.params).id, sourceSchema.partial().parse(await request.json())); return source ? NextResponse.json({ source }) : NextResponse.json({ error: 'Source not found' }, { status: 404 }); } catch (error) { if (error instanceof Response) return error; return errorResponse(error); }
}
