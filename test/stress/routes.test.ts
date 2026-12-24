import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createTestDb, ledgerMismatches, TEST_REDIS_URL } from '../helpers';
import { ACME, GLOBEX } from '../../src/db/seed';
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
  await redis.del(`mock:mode:${ACME.id}`, `mock:mode:${GLOBEX.id}`);
  redis.disconnect();
  await drop();
});

test('50 opposing transfers succeed and leave the total unchanged', async () => {
  const body = (await app.inject({ method: 'POST', url: '/stress/transfers' })).json();
  expect(body).toMatchObject({ requests: 50, by_status: { 201: 50 }, balance_unchanged: true });
  expect(body.p95_ms).toBeGreaterThanOrEqual(body.p50_ms);
  expect(await ledgerMismatches(pool)).toEqual([]);
});

test('100 dashboard refreshes reach the database at most once', async () => {
  const body = (await app.inject({ method: 'POST', url: '/stress/analytics', payload: { tenant_id: ACME.id } })).json();
  expect(body).toMatchObject({ requests: 100, by_status: { 200: 100 } });
  expect(body.database_queries).toBeLessThanOrEqual(1);
});

test('a webhook burst queues events for one slow and one healthy tenant and reports progress', async () => {
  const body = (await app.inject({ method: 'POST', url: '/stress/webhooks' })).json();
  expect(body).toMatchObject({ slow_tenant: 'Acme', healthy_tenant: 'Globex', events_per_tenant: 100 });
  const url = `/stress/webhooks/${body.first_event_id}/${body.last_event_id}`;
  await pool.query(
    `UPDATE webhook_events SET status = 'DELIVERED', delivered_at = created_at + interval '2 seconds' WHERE tenant_id = $1`,
    [GLOBEX.id],
  );
  expect((await app.inject(url)).json().data).toEqual([
    { tenant: 'Acme', mode: 'delay', total: 100, delivered: 0, dead: 0, finished_after_ms: null },
    { tenant: 'Globex', mode: '200', total: 100, delivered: 100, dead: 0, finished_after_ms: 2000 },
  ]);
});

test('lists tenants without their webhook secret', async () => {
  const { data } = (await app.inject('/tenants')).json();
  expect(data.map((t: { name: string }) => t.name)).toEqual(['Acme', 'Globex']);
  expect(JSON.stringify(data)).not.toContain('whsec_');
});
