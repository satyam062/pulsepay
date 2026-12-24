import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createTenant, createTestDb, TEST_REDIS_URL, type TestTenant } from '../helpers';
import { recipientId } from '../../src/db/seed';
import { buildApp, createServer } from '../../src/http/app';
import { createRedis } from '../../src/redis';
import { CLAIM_SQL, runDispatcher } from '../../src/webhooks/dispatcher';
import { mockReceiverRoutes } from '../../src/webhooks/mockReceiver';

let pool: Pool;
let drop: () => Promise<void>;
let redis: Redis;
let app: FastifyInstance;
let receiver: FastifyInstance;
let base: string;
let stop: (() => Promise<void>) | undefined;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb());
  redis = createRedis(TEST_REDIS_URL);
  app = await buildApp({ pool, redis, uploadDir: '/nonexistent' });
  receiver = createServer();
  await receiver.register(mockReceiverRoutes, { pool, redis });
  await receiver.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(receiver.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await stop?.();
  stop = undefined;
  await pool.query('DELETE FROM webhook_events'); // leftovers would keep the next test's dispatcher busy
});
afterAll(async () => {
  await app.close();
  await receiver.close();
  redis.disconnect();
  await drop();
});

function dispatch(options = {}): void {
  const controller = new AbortController();
  const running = runDispatcher({ pool }, controller.signal, options);
  stop = async () => {
    controller.abort();
    await running;
  };
}
async function newTenant(mode: string): Promise<TestTenant> {
  const t = await createTenant(pool);
  await pool.query('UPDATE tenants SET webhook_url = $2 WHERE id = $1', [t.id, `${base}/mock-webhook/${t.id}`]);
  await setMode(t, mode);
  return t;
}
const setMode = async (t: TestTenant, mode: string) => {
  const res = await app.inject({ method: 'PUT', url: `/mock-webhook/${t.id}/mode`, payload: { mode } });
  expect(res.statusCode).toBe(200);
};
async function addPings(t: TestTenant, n: number): Promise<void> {
  await pool.query(
    `INSERT INTO webhook_events (event_id, tenant_id, type, payload)
     SELECT gen_random_uuid(), $1, 'test.ping', '{"type":"test.ping"}' FROM generate_series(1, $2::int)`,
    [t.id, n],
  );
}
async function addPayoutEvent(t: TestTenant, payoutId: string, status: string, version: number, delayMs = 0): Promise<void> {
  const payload = { event_id: randomUUID(), type: `payout.${status.toLowerCase()}`, payout: { id: payoutId, status, version } };
  await pool.query(
    `INSERT INTO webhook_events (event_id, tenant_id, type, payload, payout_version, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 ms')`,
    [payload.event_id, t.id, payload.type, payload, version, delayMs],
  );
}
const count = async (t: TestTenant, status: string) =>
  Number((await pool.query('SELECT count(*) FROM webhook_events WHERE tenant_id = $1 AND status = $2', [t.id, status])).rows[0].count);

test('a failing endpoint is retried 5 times, then stored, and a replay delivers it', async () => {
  const t = await newTenant('500');
  await addPings(t, 1);
  dispatch({ backoffBaseMs: 5, circuitOpenMs: 50 });
  await expect.poll(() => count(t, 'DEAD'), { timeout: 10_000 }).toBe(1);

  const [event] = (await app.inject(`/tenants/${t.id}/webhooks/failed`)).json().data;
  expect(event).toMatchObject({ type: 'test.ping', attempts: 5, last_status_code: 500 });
  await setMode(t, '200');
  expect((await app.inject({ method: 'POST', url: `/webhooks/${event.id}/replay` })).statusCode).toBe(202);
  await expect.poll(() => count(t, 'DELIVERED')).toBe(1);
  expect((await app.inject({ method: 'POST', url: `/webhooks/${event.id}/replay` })).statusCode).toBe(409);
  expect((await app.inject({ method: 'POST', url: `/webhooks/999999999/replay` })).statusCode).toBe(404);
});

test('a slow tenant does not slow a healthy one', async () => {
  const [slow, healthy] = [await newTenant('delay'), await newTenant('200')];
  await addPings(slow, 200);
  await addPings(healthy, 200);
  dispatch({ timeoutMs: 2_000 });
  await expect.poll(() => count(healthy, 'DELIVERED'), { timeout: 5_000 }).toBe(200);
  expect(await count(slow, 'DELIVERED')).toBe(0);
  const stats = (await app.inject(`/tenants/${healthy.id}/webhooks/stats`)).json();
  expect(stats).toMatchObject({ pending: 0, delivered: 200, dead: 0 });
  expect(stats.p95_ms).toBeLessThan(1_000);
});

test('a late CREATED retry does not overwrite SETTLED at the receiver', async () => {
  const t = await newTenant('200');
  const payoutId = randomUUID();
  await addPayoutEvent(t, payoutId, 'CREATED', 1, 500); // as if its first attempt had failed
  await addPayoutEvent(t, payoutId, 'SETTLED', 2);
  dispatch();
  await expect.poll(() => count(t, 'DELIVERED')).toBe(2);
  expect((await receiver.inject(`/mock-webhook/${t.id}/payouts/${payoutId}`)).json()).toEqual({ version: 2, status: 'SETTLED' });
});

test('an event claimed by a killed dispatcher is delivered once its claim expires', async () => {
  const t = await newTenant('200');
  await addPings(t, 1);
  await pool.query(
    `UPDATE webhook_events SET status = 'IN_FLIGHT', attempts = 1, locked_until = now() + interval '1 second' WHERE tenant_id = $1`,
    [t.id],
  );
  dispatch({ reclaimEveryMs: 100 });
  await expect.poll(() => count(t, 'DELIVERED'), { timeout: 5_000 }).toBe(1);
});

test('a result that arrives after its claim was taken over is ignored', async () => {
  const t = await newTenant('200');
  await addPings(t, 1);
  // The endpoint call finishes, but meanwhile another dispatcher has claimed attempt 2.
  receiver.server.once('request', () => {
    void pool.query('UPDATE webhook_events SET attempts = 2 WHERE tenant_id = $1', [t.id]);
  });
  await setMode(t, 'delay');
  dispatch({ timeoutMs: 300 });
  await new Promise((r) => setTimeout(r, 800));
  const { rows } = await pool.query('SELECT status, attempts, last_error FROM webhook_events WHERE tenant_id = $1', [t.id]);
  expect(rows[0]).toEqual({ status: 'IN_FLIGHT', attempts: 2, last_error: null });
});

test('delivery never changes the payout itself', async () => {
  const t = await newTenant('200');
  const batchId = randomUUID();
  await pool.query(`INSERT INTO payout_batches (id, tenant_id, file_path, file_size, total_rows, status) VALUES ($1, $2, '', 0, 1, 'COMPLETED')`, [batchId, t.id]);
  const { rows } = await pool.query(
    `INSERT INTO payouts (tenant_id, batch_id, external_ref, recipient_account_id, amount_cents, fee_cents, source_updated_at)
     VALUES ($1, $2, 'x', $3, 100, 1, now()) RETURNING *`,
    [t.id, batchId, recipientId(1)],
  );
  await addPayoutEvent(t, rows[0].id, 'SETTLED', 9);
  dispatch();
  await expect.poll(() => count(t, 'DELIVERED')).toBe(1);
  expect((await pool.query('SELECT * FROM payouts WHERE id = $1', [rows[0].id])).rows[0]).toEqual(rows[0]);
});

test('the mock receiver refuses a bad signature and an unknown mode', async () => {
  const t = await newTenant('200');
  const res = await receiver.inject({ method: 'POST', url: `/mock-webhook/${t.id}`, payload: { type: 'test.ping' } });
  expect(res.statusCode).toBe(401);
  expect((await app.inject({ method: 'PUT', url: `/mock-webhook/${t.id}/mode`, payload: { mode: 'x' } })).statusCode).toBe(400);
});

test('claiming reads only the due index, however long the backlog is', async () => {
  const t = await newTenant('200');
  await addPings(t, 50_000);
  await pool.query('ANALYZE webhook_events');
  const { rows } = await pool.query(`EXPLAIN ${CLAIM_SQL}`, [[t.id], [20], 30]);
  const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
  expect(plan).toContain('webhook_events_due');
  expect(plan).not.toContain('Seq Scan on webhook_events');
});
