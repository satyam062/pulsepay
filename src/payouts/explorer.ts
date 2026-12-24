import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../http/app';
import { DomainError } from '../http/errors';
import { idParams, requireTenant } from '../http/params';

interface PayoutQuery {
  limit: number;
  cursor?: string;
  status?: string;
}

const schema = {
  ...idParams,
  querystring: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      cursor: { type: 'string', maxLength: 64 },
      status: { enum: ['CREATED', 'SETTLED', 'FAILED'] },
    },
  },
};

const encodeCursor = (id: string): string => Buffer.from(id).toString('base64url');
function decodeCursor(cursor: string): string {
  const id = Buffer.from(cursor, 'base64url').toString('latin1');
  if (!/^[0-9]{1,18}$/.test(id)) throw new DomainError(400, 'INVALID_CURSOR', 'Use the next_cursor of a previous page');
  return id;
}

/**
 * Newest first, continuing below the last id seen. New payouts always get higher ids and, because
 * a tenant's chunks commit one at a time, none can appear below a cursor later.
 */
export function explorerRoutes(app: FastifyInstance, { pool }: AppDeps): void {
  app.get<{ Params: { id: string }; Querystring: PayoutQuery }>('/tenants/:id/payouts', { schema }, async (req) => {
    const { limit, cursor, status } = req.query;
    const params: unknown[] = [req.params.id, limit + 1];
    const where = ['tenant_id = $1'];
    if (cursor !== undefined) where.push(`id < $${params.push(decodeCursor(cursor))}`);
    if (status !== undefined) where.push(`status = $${params.push(status)}`);
    await requireTenant(pool, req.params.id);
    const { rows } = await pool.query(
      `SELECT id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, status, failure_reason, version,
              created_at, finalized_at
       FROM payouts WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $2`,
      params,
    );
    const data = rows.slice(0, limit); // the extra row only tells us whether another page exists
    return { data, next_cursor: rows.length > limit ? encodeCursor(data[data.length - 1].id) : null };
  });
}
