import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createTenant, createTestDb, TEST_REDIS_URL, type TestTenant } from '../helpers';
import { recipientId } from '../../src/db/seed';
import { buildApp } from '../../src/http/app';
import { createRedis } from '../../src/redis';

let pool: Pool;
let drop: () => Promise<void>;
let redis: Redis;
let app: FastifyInstance;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
  redis = createRedis(TEST_REDIS_URL);
  app = await buildApp({ pool, redis, uploadDir: '/nonexistent' });
});
afterAll(async () => {
  await app.close();
  redis.disconnect();
  await drop();
});

async function addPayouts(t: TestTenant, n: number, status = 'SETTLED'): Promise<void> {
  const batchId = randomUUID();
  await pool.query(`INSERT INTO payout_batches (id, tenant_id, file_path, file_size, total_rows, status) VALUES ($1, $2, '', 0, 1, 'COMPLETED')`, [batchId, t.id]);
  await pool.query(
    `INSERT INTO payouts (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, status, finalized_at, source_updated_at)
     SELECT $1, $2, gen_random_uuid()::text, $3, 100, 1, $5, CASE WHEN $5 <> 'CREATED' THEN now() END, now() FROM generate_series(1, $4::int)`,
    [t.id, batchId, recipientId(1), n, status],
  );
}
const page = async (t: TestTenant, query: string) => app.inject(`/tenants/${t.id}/payouts?${query}`);

test('paging during ingestion returns every existing payout exactly once', async () => {
  const t = await createTenant(pool);
  await addPayouts(t, 5_000);
  const { rows } = await pool.query('SELECT id FROM payouts WHERE tenant_id = $1 ORDER BY id DESC', [t.id]);
  const existing = rows.map((r) => r.id);

  let ingesting = true;
  const ingestion = (async () => {
    while (ingesting) await addPayouts(t, 100);
  })();
  const seen: string[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const body: { data: { id: string }[]; next_cursor: string | null } = (await page(t, `limit=200${cursor && `&cursor=${cursor}`}`)).json();
    seen.push(...body.data.map((p) => p.id));
    cursor = body.next_cursor;
  }
  ingesting = false;
  await ingestion;

  expect(new Set(seen).size).toBe(seen.length);
  expect(seen.slice(-5_000)).toEqual(existing);
});

test('filters by status and never shows another tenant', async () => {
  const [a, b] = [await createTenant(pool), await createTenant(pool)];
  await addPayouts(a, 3, 'FAILED');
  await addPayouts(a, 2, 'SETTLED');
  await addPayouts(b, 4, 'FAILED');
  const body = (await page(a, 'status=FAILED')).json();
  expect(body.data).toHaveLength(3);
  expect(body.next_cursor).toBeNull();
  expect(body.data[0]).toMatchObject({ status: 'FAILED', amount_cents: '100', recipient_account_id: recipientId(1) });
});

test.each(['cursor=!!!', 'cursor=bm90LWEtbnVtYmVy', 'limit=0', 'limit=201', 'limit=x', 'status=NOPE'])('rejects ?%s with 400', async (query) => {
  const t = await createTenant(pool);
  expect((await page(t, query)).statusCode).toBe(400);
});

const URN = 'urn:uuid:11111111-1111-4111-8111-111111111111';
test.each([`/tenants/${URN}/payouts`, `/tenants/${URN}/analytics`, `/payout-batches/${URN}`, '/tenants/nope/payouts', '/tenants/nope/analytics', '/payout-batches/nope', '/tenants/nope/webhooks/stats'])(
  'rejects a malformed id in %s with 400',
  async (url) => expect((await app.inject(url)).statusCode).toBe(400),
);

test('an unknown tenant is 404', async () => {
  for (const what of ['payouts', 'analytics', 'webhooks/stats', 'webhooks/failed', 'payout-batches']) {
    expect((await app.inject(`/tenants/${randomUUID()}/${what}`)).statusCode).toBe(404);
  }
});
