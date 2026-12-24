import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { DomainError } from '../http/errors';

export interface LockedAccount {
  id: string;
  kind: 'MERCHANT' | 'RECIPIENT' | 'ESCROW';
  status: 'ACTIVE' | 'FROZEN';
  balance: bigint;
}

/**
 * Locks accounts in id order, so two transactions can never wait on each other in a cycle.
 * NO KEY UPDATE lets foreign-key checks from unrelated inserts proceed.
 */
export async function lockAccounts(c: PoolClient, ids: string[]): Promise<Map<string, LockedAccount>> {
  const { rows } = await c.query<{ id: string; kind: LockedAccount['kind']; status: LockedAccount['status']; balance_cents: string }>(
    'SELECT id, kind, status, balance_cents FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [ids],
  );
  return new Map(rows.map((r) => [r.id, { id: r.id, kind: r.kind, status: r.status, balance: BigInt(r.balance_cents) }]));
}

export async function transfer(
  c: PoolClient,
  input: { fromAccountId: string; toAccountId: string; amountCents: bigint },
): Promise<{ id: string }> {
  const from = input.fromAccountId.toLowerCase();
  const to = input.toAccountId.toLowerCase();
  if (from === to) throw new DomainError(422, 'SAME_ACCOUNT', 'Cannot transfer to the same account');

  const accounts = await lockAccounts(c, [from, to]);
  for (const id of [from, to]) {
    const account = accounts.get(id);
    if (!account) throw new DomainError(422, 'ACCOUNT_NOT_FOUND', `Account ${id} does not exist`);
    if (account.kind === 'ESCROW') throw new DomainError(422, 'ACCOUNT_NOT_ALLOWED', 'The escrow account cannot take part in transfers');
    if (account.status === 'FROZEN') throw new DomainError(422, 'ACCOUNT_FROZEN', `Account ${id} is frozen`);
  }
  if (accounts.get(from)!.balance < input.amountCents) {
    throw new DomainError(422, 'INSUFFICIENT_FUNDS', 'The balance is too low for this transfer');
  }

  const id = randomUUID();
  const amount = input.amountCents.toString();
  await c.query('INSERT INTO transfers (id, from_account_id, to_account_id, amount_cents) VALUES ($1, $2, $3, $4)', [id, from, to, amount]);
  await c.query(
    `UPDATE accounts SET balance_cents = balance_cents + CASE WHEN id = $1 THEN -$3::bigint ELSE $3::bigint END
     WHERE id IN ($1, $2)`,
    [from, to, amount],
  );
  await c.query(
    `INSERT INTO ledger_entries (kind, debit_account_id, credit_account_id, amount_cents, transfer_id)
     VALUES ('TRANSFER', $1, $2, $3, $4)`,
    [from, to, amount, id],
  );
  return { id };
}
