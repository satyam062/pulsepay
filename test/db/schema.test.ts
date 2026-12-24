import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { createTestDb } from '../helpers';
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
