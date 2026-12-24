import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { parseRow, readLines } from '../../src/payouts/csv';
import { recipientId } from '../../src/db/seed';

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pp-csv-'));
});
afterAll(() => rm(dir, { recursive: true }));

const NOW = new Date('2026-12-24T12:00:00Z');
const R = recipientId(1);
const T = '2026-12-24T10:00:00Z';

test('reading resumes at any returned offset, including multi-byte text and CRLF', async () => {
  const path = join(dir, 'a.csv');
  const lines = Array.from({ length: 25 }, (_, i) => `réf-${i}`);
  await writeFile(path, lines.join('\r\n')); // no final newline
  const seen: string[] = [];
  let offset = 0;
  for (let eof = false; !eof; ) {
    const chunk = await readLines(path, offset, 4);
    seen.push(...chunk.lines);
    ({ nextOffset: offset, eof } = chunk);
  }
  expect(seen).toEqual(lines);
});

test('a huge line is truncated, not buffered, and the next line still reads correctly', async () => {
  const path = join(dir, 'b.csv');
  await writeFile(path, `${'x'.repeat(1_000_000)}\nnext\n`);
  const { lines, eof } = await readLines(path, 0, 10);
  expect(lines.map((l) => l.length)).toEqual([4097, 4]);
  expect(eof).toBe(true);
});

test('parses plain and quoted rows', () => {
  const expected = { externalRef: 'a,"1"', recipientAccountId: R, amountCents: 100n, updatedAt: new Date(T) };
  expect(parseRow(`"a,""1""","${R.toUpperCase()}", 100 ,${T}`, NOW)).toEqual({ ok: true, row: expected });
});

test.each([
  ['', 'COLUMN_COUNT'],
  [`a,${R},100`, 'COLUMN_COUNT'],
  [`"a,${R},100,${T}`, 'COLUMN_COUNT'],
  [`,${R},100,${T}`, 'EXTERNAL_REF'],
  [`a\u0000b,${R},100,${T}`, 'EXTERNAL_REF'],
  [`${'a'.repeat(129)},${R},100,${T}`, 'EXTERNAL_REF'],
  [`a,not-a-uuid,100,${T}`, 'RECIPIENT_ID'],
  [`a,${R},0,${T}`, 'AMOUNT'],
  [`a,${R},-5,${T}`, 'AMOUNT'],
  [`a,${R},10.5,${T}`, 'AMOUNT'],
  [`a,${R},99999999999999999999,${T}`, 'AMOUNT'],
  [`a,${R},100,yesterday`, 'UPDATED_AT'],
  [`a,${R},100,2026-12-24T10:00:00`, 'UPDATED_AT'], // no zone: ambiguous
  [`a,${R},100,2026-02-30T10:00:00Z`, 'UPDATED_AT'],
  [`a,${R},100,2026-12-25T12:00:01Z`, 'UPDATED_AT'], // more than 24h ahead
  [`a,${R},100,0000-01-01T00:00:00Z`, 'UPDATED_AT'], // Postgres has no year 0
  [`a,${R},100,0001-01-01T00:00:00+05:30`, 'UPDATED_AT'], // a zero date that is year 0 in UTC
  [`r\uFFFDf,${R},100,${T}`, 'EXTERNAL_REF'], // bytes that were not UTF-8: distinct refs would merge
  ['x'.repeat(4097), 'LINE_TOO_LONG'],
])('rejects %j as %s', (line, code) => {
  expect(parseRow(line, NOW)).toMatchObject({ ok: false, code });
});
