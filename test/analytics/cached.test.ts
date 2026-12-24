import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createTenant, createTestDb, TEST_REDIS_URL, type TestTenant } from '../helpers';
import { withTx } from '../../src/db/pool';
import { ACME, GLOBEX, recipientId } from '../../src/db/seed';
import { buildApp } from '../../src/http/app';
import { createRedis } from '../../src/redis';
import { analyticsQueries } from '../../src/analytics/query';

let pool: Pool;
let drop: () => Promise<void>;
let connections: Redis[];
let replicas: FastifyInstance[];
let withoutRedis: FastifyInstance;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
  connections = [createRedis(TEST_REDIS_URL), createRedis(TEST_REDIS_URL), createRedis('redis://127.0.0.1:1')];
  const build = (redis: Redis) => buildApp({ pool, redis, uploadDir: '/nonexistent' });
  replicas = [await build(connections[0]!), await build(connections[1]!)];
  withoutRedis = await build(connections[2]!);
  await Promise.all(connections.slice(0, 2).map((r) => r.status === 'ready' || new Promise((ok) => r.once('ready', ok))));
});
afterAll(async () => {
  for (const app of [...replicas, withoutRedis]) await app.close();
  for (const redis of connections) redis.disconnect();
  await drop();
});

type P = { status: string; amount: number; to: number; hoursAgo?: number };
async function addPayouts(t: TestTenant, payouts: P[]): Promise<void> {
  const batchId = randomUUID();
  await pool.query(`INSERT INTO payout_batches (id, tenant_id, file_path, file_size, total_rows, status) VALUES ($1, $2, '', 0, 1, 'COMPLETED')`, [batchId, t.id]);
  for (const p of payouts) {
    await pool.query(
      `INSERT INTO payouts (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, status, finalized_at, source_updated_at)
       VALUES ($1, $2, gen_random_uuid()::text, $3, $4, 0, $5, CASE WHEN $5 <> 'CREATED' THEN now() - $6 * interval '1 hour' END, now())`,
      [t.id, batchId, recipientId(p.to), p.amount, p.status, p.hoursAgo ?? 0],
    );
  }
}
const queriesRun = async () => (await analyticsQueries.get()).values[0]?.value ?? 0;

test('reports settled volume, failure rate and the top 10 recipients of the last 24 hours', async () => {
  const t = await createTenant(pool);
  await addPayouts(t, [
    ...Array.from({ length: 12 }, (_, i) => ({ status: 'SETTLED', amount: 100 * (i + 1), to: i + 1 })),
    ...Array.from({ length: 4 }, () => ({ status: 'FAILED', amount: 9_999, to: 1 })),
    { status: 'CREATED', amount: 5_000, to: 1 },
    { status: 'SETTLED', amount: 7_000, to: 1, hoursAgo: 25 },
  ]);
  const body = (await replicas[0]!.inject(`/tenants/${t.id}/analytics`)).json();
  expect(body).toMatchObject({ total_volume_cents: '7800', settled_count: 12, failed_count: 4, failure_rate: 0.25 });
  expect(body.top_recipients).toHaveLength(10);
  expect(body.top_recipients[0]).toEqual({ recipient_account_id: recipientId(12), name: 'Recipient 12', volume_cents: '1200', payouts: 1 });
});

test('a tenant without payouts has a zero failure rate', async () => {
  const t = await createTenant(pool);
  const body = (await replicas[0]!.inject(`/tenants/${t.id}/analytics`)).json();
  expect(body).toMatchObject({ total_volume_cents: '0', failure_rate: 0, top_recipients: [] });
});

test('100 cold requests across two replicas run one database query', async () => {
  const t = await createTenant(pool);
  const before = await queriesRun();
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) => replicas[i % 2]!.inject(`/tenants/${t.id}/analytics`)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([200]));
  expect(new Set(results.map((r) => r.body)).size).toBe(1);
  expect((await queriesRun()) - before).toBe(1);
});

test('stale data is served at once while one refresh runs', async () => {
  const t = await createTenant(pool);
  const url = `/tenants/${t.id}/analytics`;
  await replicas[0]!.inject(url);
  await addPayouts(t, [{ status: 'SETTLED', amount: 500, to: 1 }]);
  const key = `analytics:${t.id}`;
  const cached = JSON.parse((await connections[0]!.get(key))!);
  await connections[0]!.set(key, JSON.stringify({ ...cached, at: Date.now() - 6_000 }), 'EX', 60);
  const before = await queriesRun();
  // The lock holds the refresh open, so every caller must be answered without waiting for it.
  await withTx(pool, async (c) => {
    await c.query('LOCK TABLE payouts IN ACCESS EXCLUSIVE MODE');
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => replicas[i % 2]!.inject(url)));
    expect(new Set(results.map((r) => r.json().total_volume_cents))).toEqual(new Set(['0']));
  });
  await expect.poll(async () => (await replicas[0]!.inject(url)).json().total_volume_cents).toBe('500');
  expect((await queriesRun()) - before).toBe(1);
});

test('without Redis, analytics and transfers still work and concurrent refreshes share a query', async () => {
  const t = await createTenant(pool);
  const before = await queriesRun();
  const results = await Promise.all(Array.from({ length: 100 }, () => withoutRedis.inject(`/tenants/${t.id}/analytics`)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([200]));
  expect((await queriesRun()) - before).toBeLessThanOrEqual(2);
  const transfer = await withoutRedis.inject({
    method: 'POST',
    url: '/transfers',
    headers: { 'idempotency-key': randomUUID() },
    payload: { from_account_id: ACME.walletId, to_account_id: GLOBEX.walletId, amount_cents: 1 },
  });
  expect(transfer.statusCode).toBe(201);
});

test('refreshes reach Postgres once when cold and never when cached, counting every query', async () => {
  const t = await createTenant(pool);
  let queries = 0;
  const counting = new Proxy(pool, {
    get(target, name) {
      if (name === 'query') queries++;
      const value = Reflect.get(target, name);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const app = await buildApp({ pool: counting, redis: connections[0]!, uploadDir: '/nonexistent' });
  const refresh = () => Promise.all(Array.from({ length: 100 }, () => app.inject(`/tenants/${t.id}/analytics`)));
  expect(new Set((await refresh()).map((r) => r.statusCode))).toEqual(new Set([200]));
  expect(queries).toBe(1);
  await refresh();
  expect(queries).toBe(1);
  expect((await app.inject(`/tenants/${randomUUID()}/analytics`)).statusCode).toBe(404);
  await app.close();
});
