/**
 * Apply deal-finder price-history schema to Mac Docker Postgres only.
 * Uses DEAL_FINDER_DATABASE_URL (localhost:5432). Never DATABASE_URL / VM.
 * Does not SSH, scp, or touch the VM in any way.
 *
 *   npx tsx --env-file=.env scripts/migrate-deal-finder-local.ts
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { requireDealFinderDatabaseUrl } from '../src/lib/deal-finder-db';

const MIGRATION = '030_flipkart_product_price_history.sql';

async function main() {
  const url = requireDealFinderDatabaseUrl();
  console.log(`Migrating deal-finder DB (Mac local): ${url.replace(/:[^:@/]+@/, ':***@')}`);
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    await pool.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = await pool.query<{ name: string }>(
      'SELECT name FROM schema_migrations WHERE name = $1',
      [MIGRATION],
    );
    if (applied.rows.length) {
      console.log(`Already applied ${MIGRATION}`);
      return;
    }
    const sql = await readFile(path.join(process.cwd(), 'db/migrations-local', MIGRATION), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [MIGRATION]);
      await client.query('COMMIT');
      console.log(`Applied ${MIGRATION}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
