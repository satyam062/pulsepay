import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { DomainError, errorBody } from '../http/errors';

export interface StoredResponse {
  status: number;
  body: unknown;
}

export const hashRequest = (...parts: string[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function requireIdempotencyKey(req: FastifyRequest): string {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length === 0 || key.length > 255) {
    throw new DomainError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header of 1 to 255 characters');
  }
  return key;
}

export function sendStored(reply: FastifyReply, result: StoredResponse & { replayed: boolean }): FastifyReply {
  if (result.replayed) reply.header('idempotency-replayed', 'true');
  return reply.code(result.status).send(result.body);
}

/**
 * Runs `work` at most once per key, inside the caller's transaction.
 *
 * The key is inserted first. A concurrent duplicate blocks on the primary key until this
 * transaction ends: if it commits, the duplicate replays the response; if it rolls back
 * (crash or unexpected error), the duplicate does the work itself.
 */
export async function withIdempotency(
  c: PoolClient,
  k: { scope: string; key: string; requestHash: string },
  work: () => Promise<StoredResponse>,
): Promise<StoredResponse & { replayed: boolean }> {
  const inserted = await c.query(
    'INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [k.scope, k.key, k.requestHash],
  );
  if (inserted.rowCount === 0) {
    const { rows } = await c.query<{ request_hash: string; status_code: number; response: unknown }>(
      'SELECT request_hash, status_code, response FROM idempotency_keys WHERE scope = $1 AND key = $2',
      [k.scope, k.key],
    );
    const stored = rows[0]!;
    if (stored.request_hash !== k.requestHash) {
      throw new DomainError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was already used with a different payload');
    }
    return { status: stored.status_code, body: stored.response, replayed: true };
  }

  // A business rejection undoes the work but is still the original response to this key.
  await c.query('SAVEPOINT work');
  let result: StoredResponse;
  try {
    result = await work();
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    await c.query('ROLLBACK TO SAVEPOINT work');
    result = { status: err.status, body: errorBody(err.code, err.message) };
  }
  await c.query('UPDATE idempotency_keys SET status_code = $3, response = $4 WHERE scope = $1 AND key = $2', [
    k.scope,
    k.key,
    result.status,
    JSON.stringify(result.body),
  ]);
  return { ...result, replayed: false };
}
