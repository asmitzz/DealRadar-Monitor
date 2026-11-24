import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import { listExtensionProbeScanMatches } from '@/lib/extension-probe-scan';

export async function POST(request: Request) {
  try {
    requireExtensionAccess(request);
    const body = await request.json().catch(() => ({}));
    const productIds = Array.isArray(body?.productIds) ? body.productIds : [];
    const matches = await listExtensionProbeScanMatches(productIds);
    const ready = matches.filter(row => row.inStock === true);
    return NextResponse.json({
      wishlistCount: productIds.length,
      matched: matches.length,
      readyCount: ready.length,
      matches,
    }, {
      headers: {
        'Cache-Control': 'no-store',
        ...EXTENSION_CORS_HEADERS,
      },
    });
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
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Max-Age': '86400',
    },
  });
}
