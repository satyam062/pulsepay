import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from 'pg';
import { createTenant, createTestDb, CSV_HEADER, fundedAccount, ledgerMismatches, type TestTenant } from '../helpers';
import { withTx } from '../../src/db/pool';
import { ESCROW_ID, FROZEN_RECIPIENT_ID, recipientId } from '../../src/db/seed';
import { claimBatch } from '../../src/payouts/batches';
import { ingestChunk } from '../../src/payouts/ingestChunk';
import { settleChunk } from '../../src/payouts/settleChunk';
import { runPayoutWorker } from '../../src/payouts/worker';
import { transfer } from '../../src/wallets/transfer';

let pool: Pool;
let drop: () => Promise<void>;
let dir: string;
beforeAll(async () => {
  ({ pool, drop } = await createTestDb(12));
  dir = await mkdtemp(join(tmpdir(), 'pp-settle-'));
});
afterAll(async () => {
  await drop();
  await rm(dir, { recursive: true });
});

type Row = [to: string, amount: number];
async function queue(t: TestTenant, rows: Row[], totalRows = rows.length): Promise<string> {
  const id = randomUUID();
  const path = join(dir, `${id}.csv`);
  await writeFile(path, `${CSV_HEADER}\n${rows.map(([to, amount], i) => `${id}-${i},${to},${amount},2026-01-01T00:00:00Z\n`).join('')}`);
  await pool.query(
    'INSERT INTO payout_batches (id, tenant_id, file_path, file_size, total_rows, byte_offset) VALUES ($1, $2, $3, 1, $4, $5)',
    [id, t.id, path, totalRows, CSV_HEADER.length + 1],
  );
  return id;
}
const ingestNext = () => withTx(pool, async (c) => ingestChunk(c, (await claimBatch(c))!, 2_000));
const settleNext = (rows = 1_000) => withTx(pool, async (c) => settleChunk(c, (await claimBatch(c))!, rows));
const balance = async (id: string) =>
  Number((await pool.query('SELECT balance_cents FROM accounts WHERE id = $1', [id])).rows[0].balance_cents);
const batch = async (id: string) => (await pool.query('SELECT * FROM payout_batches WHERE id = $1', [id])).rows[0];
const outcomes = async (id: string) =>
  (await pool.query('SELECT status, failure_reason FROM payouts WHERE batch_id = $1 ORDER BY id', [id])).rows.map((r) =>
    [r.status, r.failure_reason].filter(Boolean).join(' '),
  );
const expectSound = async () => {
  expect(await ledgerMismatches(pool)).toEqual([]);
  const { rows } = await pool.query(`SELECT
    (SELECT sum(balance_cents) FROM accounts) = (SELECT sum(amount_cents) FROM ledger_entries WHERE kind = 'OPENING') AS conserved`);
  expect(rows[0].conserved).toBe(true);
};
/** Runs real workers until every listed batch is finished. */
async function runWorkers(count: number, batchIds: string[], options = {}): Promise<void> {
  const stop = new AbortController();
  const workers = Array.from({ length: count }, () =>
    runPayoutWorker({ pool }, stop.signal, { ingestRows: 50, settleRows: 20, idleMs: 10, ...options }),
  );
  await expect
    .poll(async () => (await Promise.all(batchIds.map(batch))).every((b) => ['COMPLETED', 'FAILED'].includes(b.status)), { timeout: 20_000 })
    .toBe(true);
  stop.abort();
  await Promise.all(workers);
}

test('a settled payout pays the recipient 99% and escrow 1%', async () => {
  const t = await createTenant(pool, 10_000);
  const to = await fundedAccount(pool, 0);
  const escrowBefore = await balance(ESCROW_ID);
  const id = await queue(t, [[to, 10_000]]);
  await ingestNext();
  await settleNext();
  expect([await balance(t.walletId), await balance(to), (await balance(ESCROW_ID)) - escrowBefore]).toEqual([0, 9_900, 100]);
  expect(await batch(id)).toMatchObject({ status: 'COMPLETED', settled_count: 1, failed_count: 0 });
  await expectSound();
});

test('payouts that do not fit the balance fail and smaller later ones still settle', async () => {
  const t = await createTenant(pool, 250);
  const id = await queue(t, [[recipientId(1), 100], [recipientId(2), 200], [recipientId(3), 100]]);
  await ingestNext();
  await settleNext();
  expect(await outcomes(id)).toEqual(['SETTLED', 'FAILED INSUFFICIENT_FUNDS', 'SETTLED']);
  expect(await balance(t.walletId)).toBe(50);
  await expectSound();
});

test('a payout to a frozen recipient fails without moving money', async () => {
  const t = await createTenant(pool, 1_000);
  const id = await queue(t, [[FROZEN_RECIPIENT_ID, 100]]);
  await ingestNext();
  await settleNext();
  expect(await outcomes(id)).toEqual(['FAILED RECIPIENT_FROZEN']);
  expect(await balance(t.walletId)).toBe(1_000);
});

test('a settlement that dies before commit debits the wallet once when redone', async () => {
  const t = await createTenant(pool, 1_000);
  const id = await queue(t, [[recipientId(1), 100], [recipientId(2), 100], [recipientId(1), 100]]);
  await ingestNext();
  await settleNext(2);
  await expect(
    withTx(pool, async (c) => {
      await settleChunk(c, (await claimBatch(c))!, 2);
      throw new Error('killed');
    }),
  ).rejects.toThrow('killed');
  expect(await balance(t.walletId)).toBe(800);
  await settleNext(2);
  expect(await balance(t.walletId)).toBe(700);
  expect(await batch(id)).toMatchObject({ status: 'COMPLETED', settled_count: 3 });
  const { rows } = await pool.query(
    `SELECT type, count(*)::int AS n FROM webhook_events WHERE tenant_id = $1 GROUP BY type ORDER BY type`,
    [t.id],
  );
  expect(rows).toEqual([{ type: 'payout.created', n: 3 }, { type: 'payout.settled', n: 3 }]);
  await expectSound();
});

test('tenants paying each other settle alongside heavy transfers without deadlock', async () => {
  const [a, b] = [await createTenant(pool), await createTenant(pool)];
  const people = [a.walletId, b.walletId, recipientId(1), recipientId(2), recipientId(3)];
  const rows = (other: string): Row[] => Array.from({ length: 200 }, (_, i) => [i % 2 ? other : recipientId(1 + (i % 7)), 100]);
  const batches = [await queue(a, rows(b.walletId)), await queue(b, rows(a.walletId))];
  const transfers = Promise.all(
    Array.from({ length: 200 }, (_, i) => {
      const fromAccountId = i % 2 ? a.walletId : b.walletId;
      const toAccountId = people.filter((p) => p !== fromAccountId)[i % 4]!;
      return withTx(pool, (c) => transfer(c, { fromAccountId, toAccountId, amountCents: 10n }));
    }),
  );
  await runWorkers(3, batches);
  await transfers; // a deadlock would reject with 40P01
  const { rows: finals } = await pool.query(
    `SELECT count(*)::int AS events, count(DISTINCT payout_id)::int AS payouts FROM webhook_events
     WHERE tenant_id = ANY($1::uuid[]) AND type <> 'payout.created'`,
    [[a.id, b.id]],
  );
  expect(finals[0]).toEqual({ events: 400, payouts: 400 });
  for (const id of batches) expect(await batch(id)).toMatchObject({ settled_count: 200, failed_count: 0, last_error: null });
  await expectSound();
});

test('a finished batch removes its upload, and a missing upload fails only its own batch', async () => {
  const [good, bad] = [await createTenant(pool), await createTenant(pool)];
  const lost = await queue(bad, [[recipientId(1), 100]]);
  await rm(join(dir, `${lost}.csv`));
  const fine = await queue(good, [[recipientId(1), 100]]);
  await runWorkers(1, [lost, fine]);
  expect(await batch(fine)).toMatchObject({ status: 'COMPLETED' });
  expect(await batch(lost)).toMatchObject({ status: 'FAILED', last_error: expect.stringContaining('missing') });
  expect(await readdir(dir)).not.toContain(`${fine}.csv`);
});

test('a batch that keeps failing does not block other tenants', async () => {
  const [good, bad] = [await createTenant(pool), await createTenant(pool)];
  const poisoned = await queue(bad, [[recipientId(1), 100]]);
  await pool.query(`CREATE FUNCTION explode() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
  await pool.query(`CREATE TRIGGER explode BEFORE INSERT ON payouts FOR EACH ROW WHEN (NEW.tenant_id = '${bad.id}') EXECUTE FUNCTION explode()`);
  const fine = await queue(good, [[recipientId(1), 100]]);
  await runWorkers(1, [fine]);
  expect(await batch(poisoned)).toMatchObject({ status: 'QUEUED', last_error: 'boom' });
  await pool.query('DROP TRIGGER explode ON payouts');
  await runWorkers(1, [poisoned]);
  expect(await batch(poisoned)).toMatchObject({ status: 'COMPLETED', last_error: null });
});

test('a failing batch does not pause the worker, and ends after repeated failures so the tenant can go on', async () => {
  const [good, bad] = [await createTenant(pool), await createTenant(pool)];
  const poisoned = await queue(bad, [[recipientId(1), 666]]);
  const next = await queue(bad, [[recipientId(1), 100]]);
  await pool.query(`CREATE TRIGGER explode BEFORE INSERT ON payouts FOR EACH ROW WHEN (NEW.amount_cents = 666) EXECUTE FUNCTION explode()`);
  const large = await queue(good, Array.from({ length: 1_000 }, (): Row => [recipientId(1), 1]));
  const started = Date.now();
  await runWorkers(1, [large, poisoned, next], { idleMs: 2_000, retryBaseMs: 1, maxIngestFailures: 5 });
  expect(Date.now() - started).toBeLessThan(6_000); // five failures that each slept idleMs would take 10s
  await pool.query('DROP TRIGGER explode ON payouts');
  expect(await batch(poisoned)).toMatchObject({ status: 'FAILED', last_error: 'boom' });
  expect(await batch(next)).toMatchObject({ status: 'COMPLETED', settled_count: 1 });
});
