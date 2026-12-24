import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { withTx } from '../db/pool';
import type { AppDeps } from '../http/app';
import { DomainError } from '../http/errors';
import { idParams, requireTenant } from '../http/params';
import { requireIdempotencyKey, sendStored, withIdempotency } from '../idempotency/idempotency';
import { storeUpload } from './upload';

const BATCH_COLUMNS = `id, tenant_id, status, total_rows, rows_processed, rows_accepted, rows_invalid, rows_stale,
  settled_count, failed_count, last_error, created_at, started_at, ingested_at, finished_at,
  coalesce(round(rows_processed / nullif(extract(epoch FROM coalesce(ingested_at, now()) - started_at), 0)), 0)::int AS rows_per_second`;

export function payoutRoutes(app: FastifyInstance, { pool, uploadDir }: AppDeps): void {
  app.post<{ Params: { id: string } }>('/tenants/:id/payout-batches', { schema: idParams }, async (req, reply) => {
    const key = requireIdempotencyKey(req);
    const tenantId = req.params.id.toLowerCase();
    await requireTenant(pool, tenantId);
    const part = await req.file();
    if (!part) throw new DomainError(400, 'FILE_REQUIRED', 'Send the CSV as a multipart file');

    // The transaction starts after the upload, so a slow client never holds a database connection.
    const upload = await storeUpload(part.file, uploadDir);
    try {
      const result = await withTx(pool, (c) =>
        withIdempotency(c, { scope: `payout-batches:${tenantId}`, key, requestHash: upload.sha256 }, async () => {
          const id = randomUUID();
          await c.query(
            `INSERT INTO payout_batches (id, tenant_id, file_path, file_size, total_rows, byte_offset) VALUES ($1, $2, $3, $4, $5, $6)`,
            [id, tenantId, upload.path, upload.size, upload.totalRows, upload.dataOffset],
          );
          return { status: 202, body: { id, status: 'QUEUED', total_rows: upload.totalRows } };
        }),
      );
      if (result.replayed) await rm(upload.path, { force: true });
      return sendStored(reply, result);
    } catch (err) {
      // After any other error the batch may have been committed, and it would still need its file.
      if (err instanceof DomainError) await rm(upload.path, { force: true });
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/tenants/:id/payout-batches', { schema: idParams }, async (req) => {
    await requireTenant(pool, req.params.id);
    const { rows } = await pool.query(
      `SELECT ${BATCH_COLUMNS} FROM payout_batches WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 20`,
      [req.params.id],
    );
    return { data: rows };
  });

  app.get<{ Params: { id: string } }>('/payout-batches/:id', { schema: idParams }, async (req) => {
    const { rows } = await pool.query(`SELECT ${BATCH_COLUMNS} FROM payout_batches WHERE id = $1`, [req.params.id]);
    if (!rows[0]) throw new DomainError(404, 'BATCH_NOT_FOUND', 'No such batch');
    return rows[0];
  });

  app.get<{ Params: { id: string } }>('/payout-batches/:id/errors.csv', { schema: idParams }, async (req, reply) => {
    return reply
      .type('text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="errors-${req.params.id}.csv"`)
      .send(Readable.from(errorReport(pool, req.params.id)));
  });
}

/** Pages through the errors so that neither the API nor Postgres holds the whole report. */
async function* errorReport(pool: Pool, batchId: string): AsyncGenerator<string> {
  yield 'row_number,code,message,raw_line\n';
  for (let after = 0; ; ) {
    const { rows } = await pool.query<{ row_number: number; code: string; message: string; raw_line: string }>(
      `SELECT row_number, code, message, raw_line FROM batch_errors
       WHERE batch_id = $1 AND row_number > $2 ORDER BY row_number LIMIT 1000`,
      [batchId, after],
    );
    const last = rows[rows.length - 1];
    if (!last) return;
    after = last.row_number;
    yield rows.map((r) => `${r.row_number},${r.code},${csvCell(r.message)},${csvCell(r.raw_line)}\n`).join('');
  }
}

/** Quotes a cell, and defuses text that a spreadsheet would run as a formula. */
function csvCell(text: string): string {
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}
