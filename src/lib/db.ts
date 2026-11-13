import dns from 'node:dns';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { requireDatabaseUrl } from './env';

declare global { var dealRadarPool: Pool | undefined; var dealRadarDnsFallbackInstalled: boolean | undefined; }

const PUBLIC_DNS = ['8.8.8.8', '1.1.1.1'];

/**
 * Router/ISP DNS sometimes breaks libc getaddrinfo (ENOTFOUND) while public
 * resolvers still answer. node-pg uses dns.lookup; wrap it once per process so
 * Neon connects via resolve4 fallback (8.8.8.8 / 1.1.1.1).
 */
function installDnsLookupFallback() {
  if (global.dealRadarDnsFallbackInstalled) return;
  global.dealRadarDnsFallbackInstalled = true;
  // Router DNS often returns IPv6 first while the v6 path is slow/flaky; prefer A records.
  try {
    dns.setDefaultResultOrder('ipv4first');
  } catch {
    /* older Node */
  }
  const originalLookup = dns.lookup.bind(dns);

  const lookupViaPublicDns = (
    hostname: string,
    wantAll: boolean,
    finish: dns.LookupCallback,
    allCb: dns.LookupAllCallback,
    lookupError?: NodeJS.ErrnoException | null,
  ) => {
    const previous = dns.getServers();
    try {
      dns.setServers([...PUBLIC_DNS, ...previous.filter(server => !PUBLIC_DNS.includes(server))]);
    } catch {
      /* keep previous */
    }
    dns.resolve4(hostname, (resolveError, addresses) => {
      try {
        dns.setServers(previous);
      } catch {
        /* ignore */
      }
      const ip = addresses?.[0];
      if (resolveError || !ip) {
        finish(lookupError ?? resolveError ?? Object.assign(new Error(`ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' }));
        return;
      }
      console.error(JSON.stringify({
        level: 'warn',
        event: 'pg_dns_fallback',
        at: new Date().toISOString(),
        hostname,
        ip,
        lookupError: lookupError?.code ?? lookupError?.message ?? null,
      }));
      if (wantAll) allCb(null, [{ address: ip, family: 4 }]);
      else finish(null, ip, 4);
    });
  };

  const lookupWithFallback: typeof dns.lookup = ((
    hostname: string,
    options?: dns.LookupOneOptions | dns.LookupAllOptions | number,
    callback?: dns.LookupCallback | dns.LookupAllCallback,
  ) => {
    let opts: dns.LookupOneOptions | dns.LookupAllOptions | undefined;
    let cb: dns.LookupCallback | dns.LookupAllCallback | undefined;
    if (typeof options === 'function') {
      cb = options;
      opts = undefined;
    } else {
      opts = typeof options === 'number' ? { family: options } : options;
      cb = callback;
    }
    if (!cb) throw new Error('dns.lookup callback required');

    const wantAll = Boolean(opts && 'all' in opts && opts.all);
    const finish = cb as dns.LookupCallback;
    const allCb = cb as dns.LookupAllCallback;
    // Prefer IPv4 unless the caller explicitly asked for IPv6-only.
    const forcedFamily = typeof opts === 'object' && opts && 'family' in opts ? opts.family : undefined;
    const lookupOpts: dns.LookupOneOptions = {
      ...(typeof opts === 'object' && opts ? opts : {}),
      family: forcedFamily === 6 ? 6 : 4,
      all: false,
      verbatim: false,
    };

    originalLookup(hostname, lookupOpts, (error, address, family) => {
      if (!error && address) {
        if (wantAll) allCb(null, [{ address: address as string, family: (family as number) || 4 }]);
        else finish(null, address as string, family as number);
        return;
      }
      lookupViaPublicDns(hostname, wantAll, finish, allCb, error);
    });
  }) as typeof dns.lookup;

  (dns as { lookup: typeof dns.lookup }).lookup = lookupWithFallback;
}

installDnsLookupFallback();

export const db = global.dealRadarPool ?? new Pool({ connectionString: requireDatabaseUrl(), max: 10 });
if (process.env.NODE_ENV !== 'production') global.dealRadarPool = db;
// Neon/idle disconnects emit 'error' on the pool; without a listener Node can crash the worker.
db.on('error', (error) => {
  console.error(JSON.stringify({
    level: 'error',
    event: 'pg_pool_error',
    at: new Date().toISOString(),
    error: error instanceof Error ? error.message : String(error),
  }));
});

export async function query<T extends QueryResultRow = QueryResultRow>(text: string, values: unknown[] = []) {
  return db.query<T>(text, values);
}
export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
