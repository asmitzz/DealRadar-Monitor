import { NextResponse } from 'next/server';
import { errorResponse } from '@/lib/api';
import {
  EXTENSION_CORS_HEADERS,
  requireExtensionAccess,
} from '@/lib/extension-api-auth';
import { listExtensionWishlistWatches } from '@/lib/extension-watches';

export async function GET(request: Request) {
  try {
    requireExtensionAccess(request);
    const watches = await listExtensionWishlistWatches();
    return NextResponse.json({
      total: watches.length,
      watches,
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
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Max-Age': '86400',
    },
  });
}
