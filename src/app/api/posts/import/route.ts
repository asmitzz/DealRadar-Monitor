import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, importSchema, requireWriteAccess } from '@/lib/api';
import { importPost } from '@/lib/repositories';
export const runtime = 'nodejs';
export async function POST(request: NextRequest) { try { requireWriteAccess(request); return NextResponse.json({ post: await importPost(importSchema.parse(await request.json())) }, { status: 201 }); } catch (error) { if (error instanceof Response) return error; return errorResponse(error); } }
