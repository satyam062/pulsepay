import { Pool, type PoolClient } from 'pg';
import { config } from '../config';
import { log } from '../log';

export function createPool(max: number, connectionString: string = config.databaseUrl): Pool {
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 30_000,
    // Frees row locks if a worker hangs (rather than dies) inside a transaction.
    idle_in_transaction_session_timeout: 30_000,
  });
  pool.on('error', (err) => log.warn({ err: err.message }, 'idle postgres connection lost'));
  return pool;
}

export async function withTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  // The pool only listens to idle connections. Without this, losing one in use would crash the process.
  const onLost = (err: Error): void => {
    broken = err;
  };
  client.on('error', onLost);
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr: Error) => {
      broken = rollbackErr;
    });
    throw err;
  } finally {
    client.off('error', onLost);
    client.release(broken); // a connection that cannot roll back is discarded
  }
}
