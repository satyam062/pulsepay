import { randomUUID } from 'node:crypto';
import { Client, type Pool } from 'pg';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { seed } from '../src/db/seed';

const ADMIN_URL = process.env.TEST_DATABASE_URL ?? 'postgres://pulsepay:pulsepay@127.0.0.1:55432/pulsepay';
export const TEST_REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379';

async function admin(sql: string): Promise<void> {
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

/** A freshly migrated and seeded database that belongs to one test file. */
export async function createTestDb(poolSize = 8): Promise<{ pool: Pool; url: string; drop: () => Promise<void> }> {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  await admin(`CREATE DATABASE ${name}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(poolSize, url.toString());
  await migrate(pool);
  await seed(pool);
  return {
    pool,
    url: url.toString(),
    drop: async () => {
      await pool.end();
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    },
  };
}

/** Accounts whose balance differs from what their ledger entries add up to. Must always be empty. */
export async function ledgerMismatches(pool: Pool): Promise<unknown[]> {
  const { rows } = await pool.query(`
    SELECT a.id, a.balance_cents, coalesce(m.net, 0) AS ledger
    FROM accounts a LEFT JOIN (
      SELECT account_id, sum(amount) AS net FROM (
        SELECT credit_account_id AS account_id, amount_cents AS amount FROM ledger_entries
        UNION ALL
        SELECT debit_account_id, -amount_cents FROM ledger_entries WHERE debit_account_id IS NOT NULL
      ) x GROUP BY account_id
    ) m ON m.account_id = a.id
    WHERE a.balance_cents <> coalesce(m.net, 0)`);
  return rows;
}

/** Creates a funded merchant account outside the seed data. */
export async function fundedAccount(pool: Pool, cents: number): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO accounts (id, name, kind, balance_cents) VALUES ($1, 'test', 'MERCHANT', $2)`, [id, cents]);
  if (cents > 0) {
    await pool.query(`INSERT INTO ledger_entries (kind, credit_account_id, amount_cents) VALUES ('OPENING', $1, $2)`, [id, cents]);
  }
  return id;
}

export interface TestTenant {
  id: string;
  walletId: string;
}

export async function createTenant(pool: Pool, cents = 1_000_000, webhookUrl = 'http://127.0.0.1:9/none'): Promise<TestTenant> {
  const walletId = await fundedAccount(pool, cents);
  const id = randomUUID();
  await pool.query(
    `INSERT INTO tenants (id, name, wallet_account_id, webhook_url, webhook_secret) VALUES ($1, 'test', $2, $3, 'secret')`,
    [id, walletId, webhookUrl],
  );
  return { id, walletId };
}

export const CSV_HEADER = 'external_ref,recipient_account_id,amount_cents,updated_at';

export function uploadPayload(csv: string | Buffer): { payload: Buffer; headers: Record<string, string> } {
  const boundary = 'test-boundary';
  return {
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.csv"\r\nContent-Type: text/csv\r\n\r\n`),
      Buffer.from(csv),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}
