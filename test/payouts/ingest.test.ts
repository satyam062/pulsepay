import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool, PoolClient } from 'pg';
import { createTenant, createTestDb, CSV_HEADER, TEST_REDIS_URL, uploadPayload, type TestTenant } from '../helpers';
import { withTx } from '../../src/db/pool';
import { ESCROW_ID, recipientId } from '../../src/db/seed';
import { buildApp } from '../../src/http/app';
import { claimBatch } from '../../src/payouts/batches';
import { ingestChunk } from '../../src/payouts/ingestChunk';
import { createRedis } from '../../src/redis';

let pool: Pool;
let drop: () => Promise<void>;
let redis: Redis;
let app: FastifyInstance;
let uploadDir: string;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
  uploadDir = await mkdtemp(join(tmpdir(), 'pp-up-'));
  redis = createRedis(TEST_REDIS_URL);
  app = await buildApp({ pool, redis, uploadDir });
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
  await drop();
  await rm(uploadDir, { recursive: true });
});

const T1 = '2026-12-01T00:00:00.000Z';
const T2 = '2026-12-02T00:00:00.000Z';
const T3 = '2026-12-03T00:00:00.000Z';
const R = recipientId(1);
const row = (ref: string, amount: number | string = 100, at = T1, to = R) => `${ref},${to},${amount},${at}`;

const upload = (t: TestTenant, csv: string | Buffer, key: string = randomUUID()) => {
  const { payload, headers } = uploadPayload(csv);
  return app.inject({
    method: 'POST',
    url: `/tenants/${t.id}/payout-batches`,
    headers: { ...headers, 'idempotency-key': key },
    payload,
  });
};
const uploadRows = async (t: TestTenant, ...rows: string[]): Promise<string> => {
  const res = await upload(t, [CSV_HEADER, ...rows].join('\n'));
  expect(res.statusCode).toBe(202);
  return res.json().id;
};
const batch = async (id: string) => (await app.inject(`/payout-batches/${id}`)).json();

/** Runs ingestion chunks for the batch, then closes it so the tenant's next batch can start. */
async function ingest(id: string, chunkRows = 2_000): Promise<Record<string, unknown>> {
  for (;;) {
    const status = (await pool.query('SELECT status FROM payout_batches WHERE id = $1', [id])).rows[0].status;
    if (status === 'SETTLING') break;
    await withTx(pool, async (c) => {
      const claimed = await claimBatch(c);
      if (claimed) await ingestChunk(c, claimed, chunkRows);
    });
  }
  await pool.query("UPDATE payout_batches SET status = 'COMPLETED' WHERE id = $1", [id]);
  return batch(id);
}
const payouts = async (t: TestTenant) =>
  (
    await pool.query(
      'SELECT external_ref AS ref, amount_cents::int AS amount, status, version FROM payouts WHERE tenant_id = $1 ORDER BY id',
      [t.id],
    )
  ).rows;
const eventTypes = async (t: TestTenant) =>
  (await pool.query('SELECT type FROM webhook_events WHERE tenant_id = $1 ORDER BY id', [t.id])).rows.map((r) => r.type);
const errorCodes = async (id: string) =>
  (await pool.query('SELECT row_number, code FROM batch_errors WHERE batch_id = $1 ORDER BY row_number', [id])).rows.map(
    (r) => `${r.row_number} ${r.code}`,
  );
const finalize = (t: TestTenant, status: string) =>
  pool.query('UPDATE payouts SET status = $2, finalized_at = now() WHERE tenant_id = $1', [t.id, status]);

test('new rows become CREATED payouts with one event each', async () => {
  const t = await createTenant(pool);
  const result = await ingest(await uploadRows(t, row('a', 100), row('b', 250)));
  expect(result).toMatchObject({ total_rows: 2, rows_processed: 2, rows_accepted: 2, rows_invalid: 0, rows_stale: 0 });
  expect(await payouts(t)).toEqual([
    { ref: 'a', amount: 100, status: 'CREATED', version: 1 },
    { ref: 'b', amount: 250, status: 'CREATED', version: 1 },
  ]);
  expect(await eventTypes(t)).toEqual(['payout.created', 'payout.created']);
});

test('an older or equal updated_at never overwrites', async () => {
  const t = await createTenant(pool);
  await ingest(await uploadRows(t, row('a', 100, T2)));
  const id = await uploadRows(t, row('a', 999, T1), row('a', 999, T2));
  expect(await ingest(id)).toMatchObject({ rows_accepted: 0, rows_stale: 2, rows_invalid: 0 });
  expect(await payouts(t)).toMatchObject([{ amount: 100, version: 1 }]);
  expect(await errorCodes(id)).toEqual(['2 STALE_ROW', '3 STALE_ROW']);
});

test('a newer row updates an unsettled payout without a new event', async () => {
  const t = await createTenant(pool);
  await ingest(await uploadRows(t, row('a', 100, T1)));
  await ingest(await uploadRows(t, row('a', 300, T2)));
  expect(await payouts(t)).toEqual([{ ref: 'a', amount: 300, status: 'CREATED', version: 2 }]);
  expect(await eventTypes(t)).toEqual(['payout.created']);
});

test('a newer row reopens a failed payout', async () => {
  const t = await createTenant(pool);
  await ingest(await uploadRows(t, row('a', 100, T1)));
  await finalize(t, 'FAILED');
  await ingest(await uploadRows(t, row('a', 100, T2)));
  expect(await payouts(t)).toEqual([{ ref: 'a', amount: 100, status: 'CREATED', version: 2 }]);
  expect(await eventTypes(t)).toEqual(['payout.created', 'payout.created']);
});

test('a settled payout is immutable', async () => {
  const t = await createTenant(pool);
  await ingest(await uploadRows(t, row('a', 100, T1)));
  await finalize(t, 'SETTLED');
  const id = await uploadRows(t, row('a', 300, T2), row('a', 300, T1));
  expect(await ingest(id)).toMatchObject({ rows_accepted: 0, rows_invalid: 1, rows_stale: 1 });
  expect(await payouts(t)).toEqual([{ ref: 'a', amount: 100, status: 'SETTLED', version: 1 }]);
  expect(await errorCodes(id)).toEqual(['2 ALREADY_SETTLED', '3 STALE_ROW']);
});

test('invalid rows are reported without failing the batch', async () => {
  const t = await createTenant(pool);
  const id = await uploadRows(
    t,
    row('ok1'),
    'junk',
    row('ghost', 100, T1, randomUUID()),
    row('escrow', 100, T1, ESCROW_ID),
    row('self', 100, T1, t.walletId),
    '=cmd()\u0000,x,1,2',
    row('ok2'),
  );
  expect(await ingest(id)).toMatchObject({ rows_processed: 7, rows_accepted: 2, rows_invalid: 5 });
  const report = await app.inject(`/payout-batches/${id}/errors.csv`);
  expect(report.headers['content-disposition']).toContain('attachment');
  const lines = report.body.trim().split('\n');
  expect(lines[0]).toBe('row_number,code,message,raw_line');
  expect(lines.slice(1).map((l) => l.split(',').slice(0, 2).join(' '))).toEqual([
    '3 COLUMN_COUNT',
    '4 RECIPIENT_UNKNOWN',
    '5 RECIPIENT_NOT_ALLOWED',
    '6 RECIPIENT_NOT_ALLOWED',
    '7 EXTERNAL_REF',
  ]);
  expect(lines[5]).toContain(`"'=cmd()`); // a spreadsheet must not run it as a formula
});

test.each([1, 2, 100])('duplicates resolve to the newest with the same counts (chunk of %i)', async (chunkRows) => {
  const t = await createTenant(pool);
  const id = await uploadRows(t, row('a', 1, T1), row('a', 3, T3), row('a', 2, T2), row('b', 5, T1));
  expect(await ingest(id, chunkRows)).toMatchObject({ rows_accepted: 3, rows_stale: 1, rows_invalid: 0 });
  expect(await payouts(t)).toMatchObject([{ ref: 'a', amount: 3 }, { ref: 'b', amount: 5 }]);
  expect(await eventTypes(t)).toEqual(['payout.created', 'payout.created']);
});

test('re-uploading the same file under a new key creates nothing', async () => {
  const t = await createTenant(pool);
  await ingest(await uploadRows(t, row('a'), row('b')));
  expect(await ingest(await uploadRows(t, row('a'), row('b')))).toMatchObject({ rows_accepted: 0, rows_stale: 2 });
  expect(await payouts(t)).toHaveLength(2);
});

test('an upload retry returns the same batch and a changed file returns 409', async () => {
  const t = await createTenant(pool);
  const key = randomUUID();
  const csv = `${CSV_HEADER}\n${row('a')}`;
  const [first, retry] = await Promise.all([upload(t, csv, key), upload(t, csv, key)]);
  expect(first.json().id).toBe(retry.json().id);
  expect((await upload(t, `${csv}\n${row('b')}`, key)).statusCode).toBe(409);
  const { rows } = await pool.query('SELECT file_path FROM payout_batches WHERE tenant_id = $1', [t.id]);
  expect(rows).toHaveLength(1);
  await ingest(first.json().id);
});

test('a spreadsheet export with BOM, CRLF and quotes ingests', async () => {
  const t = await createTenant(pool);
  const csv = `\uFEFF"external_ref","recipient_account_id","amount_cents","updated_at"\r\n"a","${R}","100","${T1}"\r\n${row('b')}`;
  const res = await upload(t, csv);
  expect(await ingest(res.json().id)).toMatchObject({ total_rows: 2, rows_accepted: 2 });
});

test('bad uploads are refused and leave no file behind', async () => {
  const t = await createTenant(pool);
  const before = await readdir(uploadDir);
  expect((await upload(t, `wrong,header\n${row('a')}`)).json().error.code).toBe('INVALID_HEADER');
  expect((await upload(t, '')).json().error.code).toBe('INVALID_HEADER');
  expect((await upload(t, `${CSV_HEADER}\n`)).json().error.code).toBe('EMPTY_FILE');
  expect((await upload(t, `${CSV_HEADER}\n${'x\n'.repeat(500_001)}`)).statusCode).toBe(413);
  expect((await upload({ ...t, id: randomUUID() }, `${CSV_HEADER}\n${row('a')}`)).statusCode).toBe(404);
  expect(await readdir(uploadDir)).toEqual(before);
});

test('a connection lost just after commit keeps the file of the accepted batch', async () => {
  const t = await createTenant(pool);
  const flaky = {
    query: pool.query.bind(pool),
    connect: async () => {
      const client = await pool.connect();
      return new Proxy(client, {
        get(target, name) {
          if (name !== 'query') return typeof target[name as keyof PoolClient] === 'function' ? (target[name as keyof PoolClient] as Function).bind(target) : target[name as keyof PoolClient];
          return async (...args: Parameters<PoolClient['query']>) => {
            const result = await (target.query as Function)(...args);
            if (String(args[0]) === 'COMMIT') throw new Error('connection lost');
            return result;
          };
        },
      });
    },
  } as unknown as Pool;
  const unlucky = await buildApp({ pool: flaky, redis, uploadDir });
  const { payload, headers } = uploadPayload(`${CSV_HEADER}\n${row('a')}`);
  const res = await unlucky.inject({ method: 'POST', url: `/tenants/${t.id}/payout-batches`, headers: { ...headers, 'idempotency-key': 'k' }, payload });
  expect(res.statusCode).toBe(500);
  const { rows } = await pool.query('SELECT id FROM payout_batches WHERE tenant_id = $1', [t.id]);
  expect(await ingest(rows[0].id)).toMatchObject({ rows_accepted: 1 });
  await unlucky.close();
});

test('a client that disconnects mid-upload leaves no batch and no file', async () => {
  const t = await createTenant(pool);
  const before = await readdir(uploadDir);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const socket = connect((app.server.address() as AddressInfo).port, '127.0.0.1');
  const { payload } = uploadPayload(`${CSV_HEADER}\n${`${row('a')}\n`.repeat(5_000)}`);
  socket.write(
    `POST /tenants/${t.id}/payout-batches HTTP/1.1\r\nHost: x\r\nIdempotency-Key: k\r\n` +
      `Content-Type: multipart/form-data; boundary=test-boundary\r\nContent-Length: ${payload.length}\r\n\r\n`,
  );
  socket.write(payload.subarray(0, payload.length / 2));
  await expect.poll(async () => (await readdir(uploadDir)).length).toBe(before.length + 1);
  socket.destroy();
  await expect.poll(async () => (await readdir(uploadDir)).length).toBe(before.length);
  expect((await pool.query('SELECT 1 FROM payout_batches WHERE tenant_id = $1', [t.id])).rowCount).toBe(0);
});

test('a chunk that dies before commit is redone with the same result as a clean run', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => (i === 4 ? 'junk' : row(`r${i}`)));
  const clean = await createTenant(pool);
  const crashed = await createTenant(pool);
  const cleanResult = await ingest(await uploadRows(clean, ...rows), 3);

  const id = await uploadRows(crashed, ...rows);
  await withTx(pool, async (c) => ingestChunk(c, (await claimBatch(c))!, 3));
  await expect(
    withTx(pool, async (c) => {
      await ingestChunk(c, (await claimBatch(c))!, 3);
      throw new Error('killed');
    }),
  ).rejects.toThrow('killed');
  const crashedResult = await ingest(id, 3);

  const counts = ({ rows_processed, rows_accepted, rows_invalid, rows_stale }: Record<string, unknown>) => ({
    rows_processed, rows_accepted, rows_invalid, rows_stale,
  });
  expect(counts(crashedResult)).toEqual(counts(cleanResult));
  expect(await payouts(crashed)).toEqual(await payouts(clean));
  expect(await eventTypes(crashed)).toEqual(await eventTypes(clean));
});

test('two workers never hold the same tenant, but do run different tenants together', async () => {
  const [a, b] = [await createTenant(pool), await createTenant(pool)];
  const a1 = await uploadRows(a, row('a1'));
  const a2 = await uploadRows(a, row('a2'));
  const b1 = await uploadRows(b, row('b1'));
  await withTx(pool, async (c1) => {
    expect((await claimBatch(c1))?.id).toBe(a1);
    await withTx(pool, async (c2) => {
      expect((await claimBatch(c2))?.id).toBe(b1);
      await withTx(pool, async (c3) => expect(await claimBatch(c3)).toBeNull());
    });
  });
  for (const id of [a1, a2, b1]) await ingest(id);
});
