import { createHash, randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { DomainError } from '../http/errors';
import { CSV_COLUMNS, splitFields } from './csv';

export const MAX_ROWS = 500_000;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_HEADER_BYTES = 1_024;
const NEWLINE = 0x0a;

export interface StoredUpload {
  path: string;
  size: number;
  sha256: string;
  /** Byte offset of the first data row. */
  dataOffset: number;
  totalRows: number;
}

/** Streams an upload to disk while hashing it, checking the header and counting rows. Deletes the file on any failure. */
export async function storeUpload(source: Readable, dir: string): Promise<StoredUpload> {
  const path = join(dir, `${randomUUID()}.csv`);
  const file = await open(path, 'wx');
  try {
    const hash = createHash('sha256');
    let header = Buffer.alloc(0);
    let dataOffset = -1;
    let size = 0;
    let newlines = 0;
    let lastByte = NEWLINE;
    for await (const chunk of source as AsyncIterable<Buffer>) {
      if (dataOffset === -1) {
        header = Buffer.concat([header, chunk]);
        const end = header.indexOf(NEWLINE);
        if (end === -1 && header.length > MAX_HEADER_BYTES) throw invalidHeader();
        if (end !== -1) {
          checkHeader(header.subarray(0, end));
          dataOffset = end + 1;
        }
      }
      hash.update(chunk);
      for (let i = chunk.indexOf(NEWLINE); i !== -1; i = chunk.indexOf(NEWLINE, i + 1)) newlines++;
      lastByte = chunk[chunk.length - 1] ?? lastByte;
      size += chunk.length;
      if (size > MAX_FILE_BYTES || newlines > MAX_ROWS + 1) {
        throw new DomainError(413, 'FILE_TOO_LARGE', `A batch may have at most ${MAX_ROWS} rows and ${MAX_FILE_BYTES} bytes`);
      }
      await file.write(chunk);
    }
    if ((source as Readable & { truncated?: boolean }).truncated) {
      throw new DomainError(413, 'FILE_TOO_LARGE', `A batch may have at most ${MAX_FILE_BYTES} bytes`);
    }
    if (dataOffset === -1) {
      checkHeader(header); // a header with no newline after it is valid but has no rows
      throw emptyFile();
    }
    const totalRows = newlines - 1 + (lastByte === NEWLINE ? 0 : 1);
    if (totalRows === 0) throw emptyFile();
    if (totalRows > MAX_ROWS) throw new DomainError(413, 'FILE_TOO_LARGE', `A batch may have at most ${MAX_ROWS} rows`);
    await file.sync(); // the batch row must never point at bytes that a power loss could drop
    return { path, size, sha256: hash.digest('hex'), dataOffset, totalRows };
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  } finally {
    await file.close();
  }
}

const invalidHeader = () =>
  new DomainError(400, 'INVALID_HEADER', `The first line must be: ${CSV_COLUMNS.join(',')}`);
const emptyFile = () => new DomainError(400, 'EMPTY_FILE', 'The file has no data rows');

function checkHeader(line: Buffer): void {
  const fields = splitFields(line.toString('utf8').replace(/^\uFEFF/, '').replace(/\r$/, ''));
  if (fields?.join(',') !== CSV_COLUMNS.join(',')) throw invalidHeader();
}
