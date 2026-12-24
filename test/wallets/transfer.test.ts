import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { createTestDb, fundedAccount, ledgerMismatches, TEST_REDIS_URL } from '../helpers';
import { ACME, ESCROW_ID, FROZEN_RECIPIENT_ID, GLOBEX } from '../../src/db/seed';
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

const send = (from: string, to: string, amount: unknown, key: string | null = randomUUID()) =>
  app.inject({
    method: 'POST',
    url: '/transfers',
    headers: key === null ? {} : { 'idempotency-key': key },
    payload: { from_account_id: from, to_account_id: to, amount_cents: amount },
  });
const balance = async (id: string) =>
  Number((await pool.query('SELECT balance_cents FROM accounts WHERE id = $1', [id])).rows[0].balance_cents);
const systemBalance = async () => (await app.inject('/system/balance')).json();

test('200 concurrent opposing transfers all succeed and keep the total', async () => {
  const before = await systemBalance();
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      i % 2 ? send(ACME.walletId, GLOBEX.walletId, 100 + i) : send(GLOBEX.walletId, ACME.walletId, 100 + i),
    ),
  );
  expect(results.map((r) => r.statusCode)).toEqual(Array(200).fill(201));
  expect(await systemBalance()).toEqual(before);
  expect(before).toMatchObject({ consistent: true, total_cents: before.expected_cents });
  expect(await ledgerMismatches(pool)).toEqual([]);
});

test('concurrent transfers cannot overdraw a wallet', async () => {
  const poor = await fundedAccount(pool, 1_000);
  const results = await Promise.all(Array.from({ length: 50 }, () => send(poor, ACME.walletId, 100)));
  expect(results.filter((r) => r.statusCode === 201)).toHaveLength(10);
  const rejected = results.filter((r) => r.statusCode !== 201);
  expect(new Set(rejected.map((r) => `${r.statusCode} ${r.json().error.code}`))).toEqual(new Set(['422 INSUFFICIENT_FUNDS']));
  expect(await balance(poor)).toBe(0);
});

test('a retry with the same key and payload returns the original response', async () => {
  const from = await fundedAccount(pool, 500);
  const key = randomUUID();
  const first = await send(from, ACME.walletId, 200, key);
  const retry = await send(from, ACME.walletId, '200', key);
  expect([first.statusCode, retry.statusCode]).toEqual([201, 201]);
  expect(retry.body).toBe(first.body);
  expect(retry.headers['idempotency-replayed']).toBe('true');
  expect(await balance(from)).toBe(300);
});

test('a rejected transfer is replayed as rejected even after funds arrive', async () => {
  const from = await fundedAccount(pool, 0);
  const key = randomUUID();
  const first = await send(from, ACME.walletId, 50, key);
  await send(ACME.walletId, from, 100);
  const retry = await send(from, ACME.walletId, 50, key);
  expect([first.statusCode, retry.statusCode]).toEqual([422, 422]);
  expect(retry.body).toBe(first.body);
  expect(await balance(from)).toBe(100);
});

test('the same key with a different payload returns 409', async () => {
  const key = randomUUID();
  await send(ACME.walletId, GLOBEX.walletId, 1, key);
  const conflict = await send(ACME.walletId, GLOBEX.walletId, 2, key);
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
});

test('20 simultaneous requests with one new key move money once', async () => {
  const from = await fundedAccount(pool, 1_000);
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 20 }, () => send(from, ACME.walletId, 100, key)));
  expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([201]));
  expect(new Set(results.map((r) => r.body)).size).toBe(1);
  expect(await balance(from)).toBe(900);
});

test.each([
  ['no idempotency key', () => send(ACME.walletId, GLOBEX.walletId, 1, null), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
  ['same account', () => send(ACME.walletId, ACME.walletId, 1), 422, 'SAME_ACCOUNT'],
  ['escrow', () => send(ACME.walletId, ESCROW_ID, 1), 422, 'ACCOUNT_NOT_ALLOWED'],
  ['frozen account', () => send(ACME.walletId, FROZEN_RECIPIENT_ID, 1), 422, 'ACCOUNT_FROZEN'],
  ['unknown account', () => send(ACME.walletId, randomUUID(), 1), 422, 'ACCOUNT_NOT_FOUND'],
  ['zero amount', () => send(ACME.walletId, GLOBEX.walletId, 0), 400, 'INVALID_AMOUNT'],
  ['fractional amount', () => send(ACME.walletId, GLOBEX.walletId, 1.5), 400, 'INVALID_AMOUNT'],
  ['a urn-prefixed account id', () => send(`urn:uuid:${ACME.walletId}`, GLOBEX.walletId, 1), 400, 'FST_ERR_VALIDATION'],
  ['malformed account id', () => send('nope', GLOBEX.walletId, 1), 400, 'FST_ERR_VALIDATION'],
])('rejects %s', async (_name, act, status, code) => {
  const res = await act();
  expect([res.statusCode, res.json().error.code]).toEqual([status, code]);
});
