import { AsyncLocalStorage } from 'node:async_hooks';
import { neon, neonConfig, Pool as NeonPool } from '@neondatabase/serverless';
import { Pool } from 'pg';
import WebSocket from 'ws';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL environment variable is required');

const isLocal = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
const options = { connectionString: databaseUrl, connectionTimeoutMillis: 10_000 };
if (!isLocal && !globalThis.WebSocket) neonConfig.webSocketConstructor = WebSocket;
const pool = isLocal ? new Pool(options) : new NeonPool(options);
// Both drivers remove failed idle connections and emit an error on the pool.
// Driver errors can contain connection details.
pool.on('error', () => console.error('[db] idle connection lost'));
const http = isLocal ? null : neon(databaseUrl);

// Keep the existing tagged queries on one leased connection for the entire
// read / validate / write sequence, even across calls to different accessors.
interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; command: string }>;
}
interface Session extends Queryable {
  release(discard?: boolean): void;
}
const session = new AsyncLocalStorage<Session>();

export async function sql(strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]> {
  const client = session.getStore();
  if (!client && http) return http(strings, ...values);
  const text = strings.reduce((acc, str, i) => acc + '$' + i + str);
  const db: Queryable = client ?? pool;
  const result = await db.query(text, values);
  return result.rows;
}

// The parent row exists before either game has any state. Lock it before
// reading the roster or checking a turn, including on another server process.
export function gameAction<A extends unknown[], T>(
  action: (gameId: string, ...args: A) => Promise<T>,
  key: 'id' | 'join_code' | 'create' = 'id',
) {
  return async (id: string, ...args: A): Promise<T> => {
    if (session.getStore()) throw new Error('Nested game transaction');
    const client: Session = await pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '10s'");
      if (key === 'id') await client.query('SELECT id FROM games WHERE id = $1 FOR UPDATE', [id]);
      if (key === 'join_code') await client.query('SELECT id FROM games WHERE join_code = $1 FOR UPDATE', [id]);
      const result = await session.run(client, () => action(id, ...args));
      const committed = await client.query('COMMIT');
      if (committed.command !== 'COMMIT') throw new Error('Game transaction did not commit');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
      throw err;
    } finally {
      client.release(discard);
    }
  };
}
