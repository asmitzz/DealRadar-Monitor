import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import { monitoringStats } from '@/lib/repositories';
export const runtime = 'nodejs';
export async function GET() { try { return NextResponse.json(await monitoringStats()); } catch (error) { return errorResponse(error); } }
