import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { requireDatabaseUrl } from './env';

declare global { var dealRadarPool: Pool | undefined; }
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
