import type { FastifyInstance } from 'fastify';
import { withTx } from '../db/pool';
import type { AppDeps } from '../http/app';
import { DomainError } from '../http/errors';
import { hashRequest, requireIdempotencyKey, sendStored, withIdempotency } from '../idempotency/idempotency';
import { transfer } from './transfer';

const MAX_AMOUNT_CENTS = 1_000_000_000_000n;

/** Accepts an integer or a digit string, so callers in any language can avoid float rounding. */
export function parseAmount(value: unknown): bigint {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text === 'string' && /^[0-9]{1,13}$/.test(text)) {
    const amount = BigInt(text);
    if (amount > 0n && amount <= MAX_AMOUNT_CENTS) return amount;
  }
  throw new DomainError(400, 'INVALID_AMOUNT', `amount_cents must be a whole number from 1 to ${MAX_AMOUNT_CENTS}`);
}

interface TransferBody {
  from_account_id: string;
  to_account_id: string;
  amount_cents: unknown;
}

const transferSchema = {
  body: {
    type: 'object',
    required: ['from_account_id', 'to_account_id', 'amount_cents'],
    properties: { from_account_id: { type: 'string', format: 'uuid' }, to_account_id: { type: 'string', format: 'uuid' } },
  },
};

export function walletRoutes(app: FastifyInstance, { pool }: AppDeps): void {
  app.post<{ Body: TransferBody }>('/transfers', { schema: transferSchema }, async (req, reply) => {
    const key = requireIdempotencyKey(req);
    const amountCents = parseAmount(req.body.amount_cents);
    const fromAccountId = req.body.from_account_id.toLowerCase();
    const toAccountId = req.body.to_account_id.toLowerCase();
    const result = await withTx(pool, (c) =>
      withIdempotency(
        c,
        { scope: 'transfers', key, requestHash: hashRequest(fromAccountId, toAccountId, amountCents.toString()) },
        async () => {
          const { id } = await transfer(c, { fromAccountId, toAccountId, amountCents });
          return {
            status: 201,
            body: { id, from_account_id: fromAccountId, to_account_id: toAccountId, amount_cents: amountCents.toString() },
          };
        },
      ),
    );
    return sendStored(reply, result);
  });

  app.get('/tenants', async () => {
    const { rows } = await pool.query(
      `SELECT t.id, t.name, t.wallet_account_id, a.balance_cents, t.webhook_url
       FROM tenants t JOIN accounts a ON a.id = t.wallet_account_id ORDER BY t.name`,
    );
    return { data: rows };
  });

  app.get('/accounts', async () => {
    const { rows } = await pool.query(
      `SELECT id, name, kind, status, balance_cents FROM accounts
       ORDER BY CASE kind WHEN 'MERCHANT' THEN 0 WHEN 'ESCROW' THEN 1 ELSE 2 END, id LIMIT 50`,
    );
    return { data: rows };
  });

  // One statement is one snapshot, so transfers in progress can never make the total look wrong.
  app.get('/system/balance', async () => {
    const { rows } = await pool.query(`SELECT
      (SELECT sum(balance_cents) FROM accounts)::text AS total_cents,
      (SELECT coalesce(sum(amount_cents), 0) FROM ledger_entries WHERE kind = 'OPENING')::text AS expected_cents,
      (SELECT balance_cents FROM accounts WHERE kind = 'ESCROW')::text AS escrow_cents`);
    return { ...rows[0], consistent: rows[0].total_cents === rows[0].expected_cents };
  });
}
