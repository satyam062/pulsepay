import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { createTestDb } from '../helpers';
import { withTx } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { seed, ACME } from '../../src/db/seed';

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await createTestDb()));
afterAll(() => drop());

test('the database rejects a negative balance', async () => {
  await expect(
    pool.query('UPDATE accounts SET balance_cents = -1 WHERE id = $1', [ACME.walletId]),
  ).rejects.toMatchObject({ code: '23514' });
});

test('only one escrow account can exist', async () => {
  await expect(
    pool.query("INSERT INTO accounts (id, name, kind) VALUES (gen_random_uuid(), 'second', 'ESCROW')"),
  ).rejects.toMatchObject({ code: '23505' });
});

test('migrating and seeding twice does not mint money', async () => {
  await migrate(pool);
  await seed(pool);
  const { rows } = await pool.query(`SELECT
    (SELECT sum(balance_cents) FROM accounts) AS balances,
    (SELECT sum(amount_cents) FROM ledger_entries WHERE kind = 'OPENING') AS opening`);
  expect(rows[0]).toEqual({ balances: '20000000000', opening: '20000000000' });
});

test('losing the connection inside a transaction is an ordinary error and the pool recovers', async () => {
  const lost = withTx(pool, async (c) => {
    const { rows } = await c.query('SELECT pg_backend_pid() AS pid');
    await pool.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
    await new Promise((r) => setTimeout(r, 50)); // the socket closes while no query is running
    await c.query('SELECT 1');
  });
  await expect(lost).rejects.toThrow();
  expect((await withTx(pool, (c) => c.query('SELECT 1 AS ok'))).rows).toEqual([{ ok: 1 }]);
});
