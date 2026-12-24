import { open } from 'node:fs/promises';

export const CSV_COLUMNS = ['external_ref', 'recipient_account_id', 'amount_cents', 'updated_at'] as const;
export const MAX_LINE_BYTES = 4_096;

export interface PayoutRow {
  externalRef: string;
  recipientAccountId: string;
  amountCents: bigint;
  updatedAt: Date;
}
export type ParsedRow = { ok: true; row: PayoutRow } | { ok: false; code: string; message: string };

const NEWLINE = 0x0a;
const READ_BYTES = 256 * 1024;

/**
 * Reads up to `maxLines` lines starting at a byte offset. A newline always ends a record, even
 * inside quotes, so any returned offset is a safe place to resume. Lines over MAX_LINE_BYTES are
 * cut to one byte more than the limit, which marks them as too long without holding them in memory.
 */
export async function readLines(
  path: string,
  offset: number,
  maxLines: number,
): Promise<{ lines: string[]; nextOffset: number; eof: boolean }> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    const lines: string[] = [];
    let partial: Buffer[] = [];
    let partialBytes = 0;
    let nextOffset = offset;
    let position = offset;

    const keep = (piece: Buffer): void => {
      const kept = piece.subarray(0, Math.max(0, MAX_LINE_BYTES + 1 - partialBytes));
      if (kept.length > 0) partial.push(Buffer.from(kept)); // copy: the read buffer is reused
      partialBytes += kept.length;
    };
    const finishLine = (): void => {
      const text = Buffer.concat(partial).toString('utf8');
      lines.push(text.endsWith('\r') ? text.slice(0, -1) : text);
      partial = [];
      partialBytes = 0;
    };

    while (lines.length < maxLines && position < size) {
      const { bytesRead } = await file.read(buffer, 0, READ_BYTES, position);
      if (bytesRead === 0) break;
      let start = 0;
      while (lines.length < maxLines) {
        const end = buffer.subarray(0, bytesRead).indexOf(NEWLINE, start);
        if (end === -1) {
          keep(buffer.subarray(start, bytesRead));
          break;
        }
        keep(buffer.subarray(start, end));
        finishLine();
        start = end + 1;
        nextOffset = position + start;
      }
      position += bytesRead;
    }
    if (lines.length < maxLines && nextOffset < size) {
      finishLine(); // the last line has no newline
      nextOffset = size;
    }
    return { lines, nextOffset, eof: nextOffset >= size };
  } finally {
    await file.close();
  }
}

/** Splits one line into fields, or returns null when its quotes do not balance. */
export function splitFields(line: string): string[] | null {
  if (!line.includes('"')) return line.split(',').map((f) => f.trim());
  const fields: string[] = [];
  let i = 0;
  for (;;) {
    let field = '';
    if (line[i] === '"') {
      for (i++; ; i++) {
        if (i >= line.length) return null;
        if (line[i] !== '"') field += line[i];
        else if (line[i + 1] === '"') field += line[i++];
        else break;
      }
      i++;
      if (i < line.length && line[i] !== ',') return null;
    } else {
      const end = line.indexOf(',', i);
      field = line.slice(i, end === -1 ? line.length : end).trim();
      i = end === -1 ? line.length : end;
    }
    fields.push(field);
    if (i >= line.length) return fields;
    i++; // the comma
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_AMOUNT_CENTS = 1_000_000_000_000n;
/** Earlier years are zero dates from other systems, some of which Postgres cannot store. */
const MIN_YEAR = 2000;
const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

const invalid = (code: string, message: string): ParsedRow => ({ ok: false, code, message });

export function parseRow(line: string, now: Date): ParsedRow {
  if (line.length > MAX_LINE_BYTES) return invalid('LINE_TOO_LONG', `Lines may have at most ${MAX_LINE_BYTES} bytes`);
  const fields = splitFields(line);
  if (fields?.length !== CSV_COLUMNS.length) {
    return invalid('COLUMN_COUNT', `Expected ${CSV_COLUMNS.length} columns: ${CSV_COLUMNS.join(', ')}`);
  }
  const [externalRef, rawRecipient, amount, updatedAt] = fields as [string, string, string, string];

  // Undecodable bytes all become U+FFFD, so two different references could look the same.
  if (externalRef.includes('\uFFFD')) return invalid('EXTERNAL_REF', 'external_ref is not valid UTF-8; save the file as "CSV UTF-8"');
  if (externalRef.length < 1 || externalRef.length > 128 || /[\u0000-\u001f\u007f]/.test(externalRef)) {
    return invalid('EXTERNAL_REF', 'external_ref must be 1 to 128 printable characters');
  }
  const recipientAccountId = rawRecipient.toLowerCase();
  if (!UUID.test(recipientAccountId)) return invalid('RECIPIENT_ID', 'recipient_account_id must be a UUID');
  if (!/^\d{1,13}$/.test(amount) || BigInt(amount) < 1n || BigInt(amount) > MAX_AMOUNT_CENTS) {
    return invalid('AMOUNT', `amount_cents must be a whole number from 1 to ${MAX_AMOUNT_CENTS}`);
  }
  const at = parseTimestamp(updatedAt);
  if (!at) return invalid('UPDATED_AT', 'updated_at must be ISO 8601 from the year 2000 on, with a time zone, like 2026-01-31T09:30:00Z');
  // A far-future timestamp would block every later correction to this payout.
  if (at.getTime() > now.getTime() + MAX_CLOCK_SKEW_MS) return invalid('UPDATED_AT', 'updated_at is more than 24 hours in the future');
  return { ok: true, row: { externalRef, recipientAccountId, amountCents: BigInt(amount), updatedAt: at } };
}

function parseTimestamp(text: string): Date | null {
  const match = TIMESTAMP.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  // Date silently rolls 30 February over to March.
  if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < MIN_YEAR ? null : date;
}
