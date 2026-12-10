import { NextResponse } from 'next/server';
import {
  CATALOG_MAX_BYTES,
  bearerFromAuthorization,
  catalogTokenMatches,
  readCatalogFile,
  writeCatalogFile,
} from '@/lib/tapworthy-public-catalog.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = {
  'Cache-Control': 'public, max-age=60',
  'Access-Control-Allow-Origin': '*',
};

export async function GET() {
  const file = readCatalogFile();
  if (!file) {
    return NextResponse.json({ error: 'catalog_not_published' }, { status: 404 });
  }
  return new NextResponse(file, {
    status: 200,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export async function PUT(request: Request) {
  const presented = bearerFromAuthorization(request.headers.get('authorization'))
    || (request.headers.get('x-catalog-token') || '').trim();
  if (!catalogTokenMatches(presented)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const text = await request.text();
  if (Buffer.byteLength(text) > CATALOG_MAX_BYTES) {
    return NextResponse.json({ error: 'body_too_large' }, { status: 413 });
  }
  try {
    const saved = writeCatalogFile(JSON.parse(text));
    return NextResponse.json({ ok: true, hits: saved.hits });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'bad_catalog';
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
