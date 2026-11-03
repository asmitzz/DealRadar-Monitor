import { NextRequest, NextResponse } from 'next/server';
import { draftSchema, errorResponse, requireWriteAccess } from '@/lib/api';
import { savePostDraft, setReview } from '@/lib/repositories';

export const runtime = 'nodejs';

export async function PUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    requireWriteAccess(request);
    const input = draftSchema.parse(await request.json());
    const { id } = await context.params;
    const draft = await savePostDraft(id, input);
    if (!draft) return NextResponse.json({ error: 'Post not found' }, { status: 404 });
    await setReview(id, 'shortlisted');
    return NextResponse.json({ draft });
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}
