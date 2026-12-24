import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { Counter, Histogram } from 'prom-client';
import { withTx } from '../db/pool';
import { log } from '../log';
import { registry } from '../metrics';
import { claimBatch, type Batch } from './batches';
import { ingestChunk } from './ingestChunk';
import { settleChunk } from './settleChunk';

const chunkDuration = new Histogram({
  name: 'payout_chunk_duration_seconds',
  help: 'Time to process and commit one chunk',
  labelNames: ['phase'],
  registers: [registry],
});
const chunkErrors = new Counter({ name: 'payout_chunk_errors_total', help: 'Chunks rolled back', registers: [registry] });

const DEFAULTS = { ingestRows: 2_000, settleRows: 1_000, idleMs: 500 };

/** Works through batches one chunk, and one transaction, at a time. On abort it finishes the current chunk. */
export async function runPayoutWorker(
  deps: { pool: Pool },
  signal: AbortSignal,
  options: Partial<typeof DEFAULTS> = {},
): Promise<void> {
  const { ingestRows, settleRows, idleMs } = { ...DEFAULTS, ...options };
  while (!signal.aborted) {
    const worked = await processNext(deps.pool, ingestRows, settleRows);
    if (!worked) await sleep(idleMs, undefined, { signal }).catch(() => undefined);
  }
}

/** Returns false when there was nothing to do, or when the attempt failed and the caller should pause. */
async function processNext(pool: Pool, ingestRows: number, settleRows: number): Promise<boolean> {
  let batch: Batch | null = null;
  const started = performance.now();
  try {
    await withTx(pool, async (c) => {
      batch = await claimBatch(c);
      if (!batch) return;
      if (batch.status === 'SETTLING') await settleChunk(c, batch, settleRows);
      else await ingestChunk(c, batch, ingestRows);
    });
    const done = batch as Batch | null;
    if (!done) return false;
    const phase = done.status === 'SETTLING' ? 'settle' : 'ingest';
    const seconds = (performance.now() - started) / 1000;
    chunkDuration.observe({ phase }, seconds);
    log.debug({ batchId: done.id, tenantId: done.tenantId, phase, seconds }, 'chunk committed');
    // The first settle chunk proves that ingestion committed, so the upload is no longer needed.
    if (phase === 'settle') await rm(done.filePath, { force: true });
    return true;
  } catch (err) {
    chunkErrors.inc();
    log.error({ err, batchId: (batch as Batch | null)?.id }, 'chunk rolled back');
    if (batch) await recordFailure(pool, batch, err as NodeJS.ErrnoException);
    return false;
  }
}

/**
 * Sends a failing batch to the back of the queue so other tenants keep moving, and leaves the
 * reason visible. A lost upload can never succeed, so what was ingested is settled and the batch
 * then ends as FAILED.
 */
async function recordFailure(pool: Pool, batch: Batch, err: NodeJS.ErrnoException): Promise<void> {
  const lost = err.code === 'ENOENT';
  await pool
    .query(
      `UPDATE payout_batches SET last_chunk_at = clock_timestamp(), last_error = $2,
         status = CASE WHEN $3 THEN 'SETTLING' ELSE status END WHERE id = $1`,
      [batch.id, lost ? 'The uploaded file is missing; upload it again' : err.message.slice(0, 500), lost],
    )
    .catch((updateErr: Error) => log.error({ err: updateErr, batchId: batch.id }, 'could not record batch failure'));
}
