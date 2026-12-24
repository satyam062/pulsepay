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

const DEFAULTS = {
  ingestRows: 2_000,
  settleRows: 1_000,
  idleMs: 500,
  /** A failing batch waits this long, doubling each time up to a minute. */
  retryBaseMs: 1_000,
  /** About five minutes of failures: long enough to outlast a database restart. */
  maxIngestFailures: 10,
};
type Options = typeof DEFAULTS;

/** Works through batches one chunk, and one transaction, at a time. On abort it finishes the current chunk. */
export async function runPayoutWorker(
  deps: { pool: Pool },
  signal: AbortSignal,
  options: Partial<Options> = {},
): Promise<void> {
  const opts = { ...DEFAULTS, ...options };
  while (!signal.aborted) {
    const worked = await processNext(deps.pool, opts);
    if (!worked) await sleep(opts.idleMs, undefined, { signal }).catch(() => undefined);
  }
}

/** Returns false when the caller should pause: there was nothing to do, or the database is unavailable. */
async function processNext(pool: Pool, opts: Options): Promise<boolean> {
  let batch: Batch | null = null;
  const started = performance.now();
  try {
    await withTx(pool, async (c) => {
      batch = await claimBatch(c);
      if (!batch) return;
      if (batch.status === 'SETTLING') await settleChunk(c, batch, opts.settleRows);
      else await ingestChunk(c, batch, opts.ingestRows);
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
    return batch !== null && (await recordFailure(pool, batch, err as NodeJS.ErrnoException, opts));
  }
}

/**
 * Makes a failing batch wait on its own backoff, so other tenants keep moving, and leaves the
 * reason visible. Ingestion ends when the upload is lost or keeps failing: what was ingested is
 * settled and the batch then becomes FAILED, which lets the tenant's next batch start. Settlement
 * is retried for as long as it takes, because giving up would strand payouts in CREATED.
 */
async function recordFailure(pool: Pool, batch: Batch, err: NodeJS.ErrnoException, opts: Options): Promise<boolean> {
  const lost = err.code === 'ENOENT';
  try {
    await pool.query(
      `UPDATE payout_batches SET last_chunk_at = clock_timestamp(), last_error = $2,
         consecutive_failures = consecutive_failures + 1,
         retry_at = now() + least(60000, $3 * 2 ^ least(consecutive_failures, 16)) * interval '1 ms',
         status = CASE WHEN status <> 'SETTLING' AND ($4 OR consecutive_failures + 1 >= $5) THEN 'SETTLING' ELSE status END
       WHERE id = $1`,
      [batch.id, lost ? 'The uploaded file is missing; upload it again' : err.message.slice(0, 500), opts.retryBaseMs, lost, opts.maxIngestFailures],
    );
    return true;
  } catch (updateErr) {
    log.error({ err: updateErr, batchId: batch.id }, 'could not record batch failure');
    return false;
  }
}
