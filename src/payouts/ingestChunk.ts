import type { PoolClient } from 'pg';
import { insertPayoutEvents } from '../webhooks/events';
import type { Batch } from './batches';
import { parseRow, readLines, type PayoutRow } from './csv';
import { feeFor } from './fee';

interface RowError {
  rowNumber: number;
  code: string;
  message: string;
  rawLine: string;
}
interface ExistingPayout {
  id: string;
  status: 'CREATED' | 'SETTLED' | 'FAILED';
  updatedAt: number;
}

/**
 * Ingests the next chunk of a claimed batch. The rows, their errors, their events and the new
 * file position commit together, so a crash at any point repeats the whole chunk or none of it.
 */
export async function ingestChunk(c: PoolClient, batch: Batch, chunkRows: number): Promise<void> {
  const { lines, nextOffset, eof } = await readLines(batch.filePath, batch.byteOffset, chunkRows);
  const errors: RowError[] = [];
  const candidates: { row: PayoutRow; rowNumber: number; rawLine: string }[] = [];
  const now = new Date();
  lines.forEach((rawLine, i) => {
    const rowNumber = batch.rowsProcessed + i + 2; // as shown in a spreadsheet: line 1 is the header
    const parsed = parseRow(rawLine, now);
    if (parsed.ok) candidates.push({ row: parsed.row, rowNumber, rawLine });
    else errors.push({ rowNumber, code: parsed.code, message: parsed.message, rawLine });
  });

  const accountKinds = await loadAccountKinds(c, [...new Set(candidates.map((x) => x.row.recipientAccountId))]);
  const existing = await loadExisting(c, batch.tenantId, [...new Set(candidates.map((x) => x.row.externalRef))]);

  // Rows are judged in file order against the newest version seen so far, in the database or
  // earlier in this chunk. Counts therefore do not depend on where chunks happen to split.
  const winners = new Map<string, PayoutRow>();
  let accepted = 0;
  let stale = 0;
  for (const { row, rowNumber, rawLine } of candidates) {
    const reject = (code: string, message: string) => errors.push({ rowNumber, code, message, rawLine });
    const kind = accountKinds.get(row.recipientAccountId);
    const stored = existing.get(row.externalRef);
    const newest = winners.get(row.externalRef)?.updatedAt.getTime() ?? stored?.updatedAt;
    if (!kind) reject('RECIPIENT_UNKNOWN', 'recipient_account_id does not exist');
    else if (kind === 'ESCROW' || row.recipientAccountId === batch.walletAccountId) {
      reject('RECIPIENT_NOT_ALLOWED', 'This account cannot receive payouts from this tenant');
    } else if (newest !== undefined && row.updatedAt.getTime() <= newest) {
      stale++;
      reject('STALE_ROW', 'A row with the same or a newer updated_at was already processed');
    } else if (stored?.status === 'SETTLED') {
      reject('ALREADY_SETTLED', 'The payout has settled and can no longer change');
    } else {
      accepted++;
      winners.set(row.externalRef, row);
    }
  }

  const inserted = await insertNew(c, batch, [...winners.values()].filter((r) => !existing.has(r.externalRef)));
  const reopened = await updateExisting(
    c,
    batch,
    [...winners.values()].flatMap((r) => {
      const stored = existing.get(r.externalRef);
      return stored ? [{ id: stored.id, row: r }] : [];
    }),
  );
  await insertPayoutEvents(c, [...inserted, ...reopened]);
  await insertErrors(c, batch.id, errors);
  await c.query(
    `UPDATE payout_batches SET
       status = CASE WHEN $2 THEN 'SETTLING' ELSE 'INGESTING' END,
       byte_offset = $3, rows_processed = rows_processed + $4, rows_accepted = rows_accepted + $5,
       rows_invalid = rows_invalid + $6, rows_stale = rows_stale + $7, last_error = NULL,
       started_at = coalesce(started_at, now()),
       last_chunk_at = clock_timestamp(), consecutive_failures = 0, retry_at = NULL,
       ingested_at = CASE WHEN $2 THEN clock_timestamp() END
     WHERE id = $1`,
    [batch.id, eof, nextOffset, lines.length, accepted, errors.length - stale, stale],
  );
}

async function loadAccountKinds(c: PoolClient, ids: string[]): Promise<Map<string, string>> {
  const { rows } = await c.query<{ id: string; kind: string }>('SELECT id, kind FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
  return new Map(rows.map((r) => [r.id, r.kind]));
}

async function loadExisting(c: PoolClient, tenantId: string, refs: string[]): Promise<Map<string, ExistingPayout>> {
  const { rows } = await c.query<{ id: string; external_ref: string; status: ExistingPayout['status']; source_updated_at: Date }>(
    `SELECT id, external_ref, status, source_updated_at FROM payouts
     WHERE tenant_id = $1 AND external_ref = ANY($2::text[]) ORDER BY id FOR NO KEY UPDATE`,
    [tenantId, refs],
  );
  return new Map(rows.map((r) => [r.external_ref, { id: r.id, status: r.status, updatedAt: r.source_updated_at.getTime() }]));
}

/** One array per column, for set-based writes through unnest(). */
const columns = (rows: PayoutRow[]) => [
  rows.map((r) => r.recipientAccountId),
  rows.map((r) => r.amountCents.toString()),
  rows.map((r) => feeFor(r.amountCents).toString()),
  rows.map((r) => r.updatedAt.toISOString()),
];

async function insertNew(c: PoolClient, batch: Batch, rows: PayoutRow[]): Promise<string[]> {
  if (rows.length === 0) return [];
  const result = await c.query<{ id: string }>(
    `INSERT INTO payouts (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, source_updated_at)
     SELECT $1, $2, x.ref, x.recipient, x.amount, x.fee, x.at
     FROM unnest($3::text[], $4::uuid[], $5::bigint[], $6::bigint[], $7::timestamptz[]) WITH ORDINALITY
       AS x (ref, recipient, amount, fee, at, n)
     ORDER BY x.n
     RETURNING id`,
    [batch.tenantId, batch.id, rows.map((r) => r.externalRef), ...columns(rows)],
  );
  return result.rows.map((r) => r.id);
}

/** Returns the ids that went from FAILED back to CREATED. Edits to a CREATED payout are not a state change. */
async function updateExisting(c: PoolClient, batch: Batch, changes: { id: string; row: PayoutRow }[]): Promise<string[]> {
  if (changes.length === 0) return [];
  const result = await c.query<{ id: string; was: string }>(
    `UPDATE payouts p SET batch_id = $1, recipient_account_id = x.recipient, amount_cents = x.amount, fee_cents = x.fee,
       source_updated_at = x.at, version = p.version + 1, status = 'CREATED', failure_reason = NULL, finalized_at = NULL
     FROM unnest($2::bigint[], $3::uuid[], $4::bigint[], $5::bigint[], $6::timestamptz[]) AS x (id, recipient, amount, fee, at)
     JOIN payouts old ON old.id = x.id
     WHERE p.id = x.id
     RETURNING p.id, old.status AS was`,
    [batch.id, changes.map((x) => x.id), ...columns(changes.map((x) => x.row))],
  );
  return result.rows.filter((r) => r.was === 'FAILED').map((r) => r.id);
}

async function insertErrors(c: PoolClient, batchId: string, errors: RowError[]): Promise<void> {
  if (errors.length === 0) return;
  await c.query(
    `INSERT INTO batch_errors (batch_id, row_number, code, message, raw_line)
     SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::text[])`,
    [
      batchId,
      errors.map((e) => e.rowNumber),
      errors.map((e) => e.code),
      errors.map((e) => e.message),
      errors.map((e) => e.rawLine.slice(0, 500).replaceAll('\u0000', '\uFFFD')), // Postgres text cannot hold NUL
    ],
  );
}
