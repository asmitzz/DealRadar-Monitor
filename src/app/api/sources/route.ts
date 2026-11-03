import { NextRequest, NextResponse } from 'next/server';
import { errorResponse, requireWriteAccess, sourceSchema } from '@/lib/api';
import { createSource, listSources } from '@/lib/repositories';
export const runtime = 'nodejs';
export async function GET() { try { return NextResponse.json({ sources: await listSources() }); } catch (error) { return errorResponse(error); } }
export async function POST(request: NextRequest) { try { requireWriteAccess(request); return NextResponse.json({ source: await createSource(sourceSchema.parse(await request.json())) }, { status: 201 }); } catch (error) { if (error instanceof Response) return error; return errorResponse(error); } }
