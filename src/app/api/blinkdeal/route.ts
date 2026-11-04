import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import { getBlinkDealDashboard } from '@/lib/blinkdeal-repository';
export const runtime = 'nodejs'; export const dynamic = 'force-dynamic';
export async function GET() { try { return NextResponse.json(await getBlinkDealDashboard(), { headers: { 'Cache-Control': 'no-store' } }); } catch (error) { return errorResponse(error); } }
