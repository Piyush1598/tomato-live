import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pool = null;
let pglite = null;
let mode = 'uninitialized';

// PGlite runs a single embedded Postgres instance, so serialize transactions via a promise queue.
let pgliteTxChain = Promise.resolve();

function runSerialized(fn) {
  const next = pgliteTxChain.then(fn, fn);
  pgliteTxChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Strip `FOR UPDATE` / `FOR UPDATE SKIP LOCKED` is NOT needed on PGlite —
 * PGlite is full Postgres 16 WASM and understands Postgres locking syntax natively!
 */
export async function initDb(customOptions = {}) {
  if (mode !== 'uninitialized') {
    return { mode };
  }

  const databaseUrl = customOptions.databaseUrl ?? env.databaseUrl;
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  if (databaseUrl) {
    pool = new Pool({
      connectionString: databaseUrl,
      ssl: env.databaseSsl ? { rejectUnauthorized: false } : false,
      max: Number(process.env.PG_POOL_MAX) || 20,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    pool.on('error', (err) => {
      logger.error('Unexpected PostgreSQL pool error', { error: err.message });
    });

    // Verify connectivity and apply idempotent schema migrations
    await pool.query('SELECT 1');
    await pool.query(schemaSql);
    mode = 'postgres';
    logger.info('Connected to PostgreSQL database and applied schema');
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dataDir = customOptions.pgliteDir ?? env.pgliteDir;
    pglite = dataDir ? new PGlite(dataDir) : new PGlite();
    await pglite.exec(schemaSql);
    mode = 'pglite';
    logger.info('Started embedded PGlite database (set DATABASE_URL for production PostgreSQL)', {
      storage: dataDir || 'memory',
    });
  }

  return { mode };
}

export function getDbMode() {
  return mode;
}

function normalizePgLiteResult(res) {
  if (res && res.rowCount === undefined && Array.isArray(res.rows)) {
    return { ...res, rowCount: res.rows.length };
  }
  return res;
}

/**
 * Run a single parameterized SQL query.
 */
export async function query(text, params = []) {
  if (mode === 'postgres') {
    return pool.query(text, params);
  }
  if (mode === 'pglite') {
    return runSerialized(async () => normalizePgLiteResult(await pglite.query(text, params)));
  }
  throw new Error('Database not initialized. Call initDb() first.');
}

/**
 * Execute a callback inside an ACID transaction (`BEGIN` ... `COMMIT` / `ROLLBACK`).
 * On error, automatically rolls back and rethrows.
 */
export async function withTransaction(fn) {
  if (mode === 'postgres') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  if (mode === 'pglite') {
    return runSerialized(async () => {
      const client = {
        query: async (text, params = []) => normalizePgLiteResult(await pglite.query(text, params)),
      };
      await client.query('BEGIN');
      try {
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
  }

  throw new Error('Database not initialized. Call initDb() first.');
}

export async function closeDb() {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (pglite) {
    await pglite.close();
    pglite = null;
  }
  mode = 'uninitialized';
}
