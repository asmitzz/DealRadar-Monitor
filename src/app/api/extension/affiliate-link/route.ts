import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import { getManualSupercoinReadyAffiliateHop } from '@/lib/manual-supercoin-watches';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    requireExtensionAccess(request);
    const productId = new URL(request.url).searchParams.get('productId')?.trim().toUpperCase() || '';
    if (!/^[A-Z0-9]{16}$/.test(productId)) {
      return NextResponse.json(
        { error: 'productId must be a 16-character Flipkart PID.' },
        { status: 400, headers: EXTENSION_CORS_HEADERS },
      );
    }
    const hop = await getManualSupercoinReadyAffiliateHop(productId);
    return NextResponse.json(
      {
        productId,
        url: hop?.url ?? null,
        provider: hop?.provider ?? null,
        ready: Boolean(hop?.url),
        fallback: Boolean(hop?.fallback),
      },
      {
        headers: {
          'Cache-Control': 'no-store',
          ...EXTENSION_CORS_HEADERS,
        },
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
