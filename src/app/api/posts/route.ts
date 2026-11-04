import { NextRequest, NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import { listPosts } from '@/lib/repositories';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  try { const p = request.nextUrl.searchParams; return NextResponse.json(await listPosts({ category: p.get('category') ?? undefined, status: p.get('status') ?? undefined, sourceId: p.get('sourceId') ?? undefined, query: p.get('query') ?? undefined, limit: p.get('limit') ? Number(p.get('limit')) : undefined, cursorCreatedAt: p.get('cursorCreatedAt') ?? undefined, cursorId: p.get('cursorId') ?? undefined }), { headers: { 'Cache-Control': 'no-store' } }); } catch (error) { return errorResponse(error); }
}
