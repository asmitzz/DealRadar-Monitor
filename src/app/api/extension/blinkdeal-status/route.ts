import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import { getBlinkDealAppStatus } from '@/lib/blinkdeal-status';

export async function GET(request: Request) {
  try {
    requireExtensionAccess(request);
    const state = await getBlinkDealAppStatus();
    const active = state.status === 'active';
    return NextResponse.json(
      {
        status: state.status,
        coupon_codes: active ? state.coupon_codes : [],
        last_active: state.last_active,
        last_ended_at: state.last_ended_at,
        signature: state.signature,
      },
      {
        headers: { 'Cache-Control': 'no-store', ...EXTENSION_CORS_HEADERS },
      },
    );
  } catch (error) {
    if (error instanceof Response) return error;
    return errorResponse(error);
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...EXTENSION_CORS_HEADERS,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age': '86400',
    },
  });
}
