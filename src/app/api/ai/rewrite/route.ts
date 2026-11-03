import { NextRequest, NextResponse } from 'next/server';
import { aiRewriteSchema, errorResponse, requireWriteAccess } from '@/lib/api';
import { rewriteDealWithOllama } from '@/lib/ai-content-provider';

export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    requireWriteAccess(request);
    const input = aiRewriteSchema.parse(await request.json());
    return NextResponse.json(await rewriteDealWithOllama(input));
  } catch (error) {
    if (error instanceof Response) return error;
    if (error instanceof Error && /Ollama|Local AI/.test(error.message)) return NextResponse.json({ error: error.message }, { status: 503 });
    return errorResponse(error);
  }
}
