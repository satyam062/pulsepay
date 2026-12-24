import type { PoolClient } from 'pg';

export interface Batch {
  id: string;
  tenantId: string;
  walletAccountId: string;
  status: 'QUEUED' | 'INGESTING' | 'SETTLING';
  filePath: string;
  byteOffset: number;
  rowsProcessed: number;
  totalRows: number;
}

/**
 * Picks the next batch to work on and locks it, and its tenant, until the transaction ends.
 *
 * - The locks are the worker's lease. A killed worker's connection closes, Postgres rolls the
 *   chunk back and the batch is free again immediately.
 * - Locking the tenant row means one chunk per tenant at a time, so a tenant's payout ids
 *   commit in increasing order. Cursor pagination depends on that.
 * - Least recently worked first: a 500k-row batch cannot starve another tenant's small one.
 */
export async function claimBatch(c: PoolClient): Promise<Batch | null> {
  const { rows } = await c.query(`
    SELECT b.id, b.tenant_id, t.wallet_account_id, b.status, b.file_path, b.byte_offset, b.rows_processed, b.total_rows
    FROM payout_batches b JOIN tenants t ON t.id = b.tenant_id
    WHERE b.status IN ('QUEUED', 'INGESTING', 'SETTLING')
      AND (b.retry_at IS NULL OR b.retry_at <= now())
      AND NOT EXISTS (
        SELECT 1 FROM payout_batches older
        WHERE older.tenant_id = b.tenant_id AND older.seq < b.seq
          AND older.status IN ('QUEUED', 'INGESTING', 'SETTLING'))
    ORDER BY b.last_chunk_at NULLS FIRST, b.seq
    LIMIT 1
    FOR NO KEY UPDATE OF b, t SKIP LOCKED`);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    tenantId: r.tenant_id,
    walletAccountId: r.wallet_account_id,
    status: r.status,
    filePath: r.file_path,
    byteOffset: Number(r.byte_offset),
    rowsProcessed: r.rows_processed,
    totalRows: r.total_rows,
  };
}
