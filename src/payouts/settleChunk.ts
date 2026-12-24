import type { PoolClient } from 'pg';
import { ESCROW_ID } from '../db/seed';
import { lockAccounts } from '../wallets/transfer';
import { insertPayoutEvents } from '../webhooks/events';
import type { Batch } from './batches';

interface Unsettled {
  id: string;
  recipient_account_id: string;
  amount_cents: string;
  fee_cents: string;
}

/**
 * Settles the next chunk of a claimed batch. Statuses, balances, ledger entries and events commit
 * together. The merchant wallet and escrow are the hottest rows in the system, so they are locked
 * once per chunk rather than once per payout.
 */
export async function settleChunk(c: PoolClient, batch: Batch, chunkRows: number): Promise<void> {
  const { rows: payouts } = await c.query<Unsettled>(
    `SELECT id, recipient_account_id, amount_cents, fee_cents FROM payouts
     WHERE batch_id = $1 AND status = 'CREATED' ORDER BY id LIMIT $2 FOR NO KEY UPDATE`,
    [batch.id, chunkRows],
  );
  const accounts = await lockAccounts(c, [batch.walletAccountId, ...new Set(payouts.map((p) => p.recipient_account_id))]);
  const wallet = accounts.get(batch.walletAccountId)!;

  let available = wallet.balance;
  let fees = 0n;
  const settled: string[] = [];
  const failed: { id: string; reason: string }[] = [];
  const credits = new Map<string, bigint>();
  for (const p of payouts) {
    const amount = BigInt(p.amount_cents);
    if (wallet.status === 'FROZEN') failed.push({ id: p.id, reason: 'WALLET_FROZEN' });
    else if (accounts.get(p.recipient_account_id)!.status === 'FROZEN') failed.push({ id: p.id, reason: 'RECIPIENT_FROZEN' });
    else if (amount > available) failed.push({ id: p.id, reason: 'INSUFFICIENT_FUNDS' });
    else {
      const fee = BigInt(p.fee_cents);
      available -= amount;
      fees += fee;
      credits.set(p.recipient_account_id, (credits.get(p.recipient_account_id) ?? 0n) + amount - fee);
      settled.push(p.id);
    }
  }

  if (settled.length > 0) {
    await c.query(
      `UPDATE payouts SET status = 'SETTLED', version = version + 1, finalized_at = now() WHERE id = ANY($1::bigint[])`,
      [settled],
    );
    // Unique (payout_id, kind) makes a second settlement of the same payout abort the transaction.
    await c.query(
      `INSERT INTO ledger_entries (kind, debit_account_id, credit_account_id, amount_cents, payout_id)
       SELECT 'PAYOUT', $2::uuid, recipient_account_id, amount_cents - fee_cents, id FROM payouts WHERE id = ANY($1::bigint[])
       UNION ALL
       SELECT 'FEE', $2::uuid, $3::uuid, fee_cents, id FROM payouts WHERE id = ANY($1::bigint[]) AND fee_cents > 0`,
      [settled, batch.walletAccountId, ESCROW_ID],
    );
    const deltas = [[batch.walletAccountId, available - wallet.balance] as const, ...credits];
    await c.query(
      `UPDATE accounts a SET balance_cents = a.balance_cents + d.delta
       FROM unnest($1::uuid[], $2::bigint[]) AS d (id, delta) WHERE a.id = d.id`,
      [deltas.map(([id]) => id), deltas.map(([, delta]) => delta.toString())],
    );
  }
  if (failed.length > 0) {
    await c.query(
      `UPDATE payouts p SET status = 'FAILED', failure_reason = x.reason, version = p.version + 1, finalized_at = now()
       FROM unnest($1::bigint[], $2::text[]) AS x (id, reason) WHERE p.id = x.id`,
      [failed.map((f) => f.id), failed.map((f) => f.reason)],
    );
  }
  await insertPayoutEvents(c, payouts.map((p) => p.id));

  const done = payouts.length < chunkRows;
  await c.query(
    `UPDATE payout_batches SET settled_count = settled_count + $2, failed_count = failed_count + $3,
       last_chunk_at = clock_timestamp(), consecutive_failures = 0, retry_at = NULL,
       last_error = CASE WHEN rows_processed < total_rows THEN last_error END,
       status = CASE WHEN NOT $4 THEN 'SETTLING' WHEN rows_processed < total_rows THEN 'FAILED' ELSE 'COMPLETED' END,
       finished_at = CASE WHEN $4 THEN clock_timestamp() END
     WHERE id = $1`,
    [batch.id, settled.length, failed.length, done],
  );
  // Escrow is shared by every tenant, so it is locked last and held only until commit.
  if (fees > 0n) {
    await c.query('UPDATE accounts SET balance_cents = balance_cents + $2 WHERE id = $1', [ESCROW_ID, fees.toString()]);
  }
}
