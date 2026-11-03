import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess, reviewSchema } from '@/lib/api';
import { setReview } from '@/lib/repositories';
export const runtime = 'nodejs';
export async function PUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try { requireWriteAccess(request); const body = reviewSchema.parse(await request.json()); const post = await setReview((await context.params).id, body.status, body.notes); return post ? NextResponse.json({ post }) : NextResponse.json({ error: 'Post not found' }, { status: 404 }); } catch (error) { if (error instanceof Response) return error; return errorResponse(error); }
}
