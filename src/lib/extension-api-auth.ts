/** Shared auth for `/api/extension/*` routes used by the Flipkart assist extension. */

export function extensionTokenFrom(request: Request) {
  return (
    request.headers.get('x-dealradar-extension-token')
    || request.headers.get('x-extension-token')
    || ''
  ).trim();
}

export function requireExtensionAccess(request: Request) {
  const extensionToken = (process.env.EXTENSION_API_TOKEN || '').trim();
  // Production may fall back to APP_ADMIN_TOKEN. Local/dev stays open unless
  // EXTENSION_API_TOKEN is explicitly set, so APP_ADMIN_TOKEN alone does not block installs.
  const required = extensionToken
    || (process.env.NODE_ENV === 'production' ? (process.env.APP_ADMIN_TOKEN || '').trim() : '');

  if (!required) return;
  if (extensionTokenFrom(request) !== required) {
    throw new Response('Unauthorized extension token.', { status: 401 });
  }
}

export const EXTENSION_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, x-dealradar-extension-token, x-extension-token',
} as const;
