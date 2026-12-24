import type { Pool } from 'pg';
import { config } from '../config';
import { withTx } from './pool';

export const ACME = {
  id: '11111111-1111-4111-8111-111111111111',
  walletId: 'aaaaaaaa-0000-4000-8000-000000000001',
  name: 'Acme',
};
export const GLOBEX = {
  id: '22222222-2222-4222-8222-222222222222',
  walletId: 'aaaaaaaa-0000-4000-8000-000000000002',
  name: 'Globex',
};
export const ESCROW_ID = 'eeeeeeee-0000-4000-8000-000000000000';
export const RECIPIENT_COUNT = 1_000;
export const recipientId = (index: number): string => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
/** The last recipient is frozen so that payouts to it fail. */
export const FROZEN_RECIPIENT_ID = recipientId(RECIPIENT_COUNT);

const OPENING_BALANCE_CENTS = '10000000000';

/** Demo data. Safe to run on every start: opening balances are only minted for accounts it creates. */
export async function seed(pool: Pool): Promise<void> {
  await withTx(pool, async (c) => {
    await c.query(
      `INSERT INTO accounts (id, name, kind) VALUES ($1, 'platform_fee_escrow', 'ESCROW') ON CONFLICT DO NOTHING`,
      [ESCROW_ID],
    );
    await c.query(
      `INSERT INTO accounts (id, name, kind, status)
       SELECT ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid, 'Recipient ' || i, 'RECIPIENT',
              CASE WHEN i = $1 THEN 'FROZEN' ELSE 'ACTIVE' END
       FROM generate_series(1, $1::int) AS i
       ON CONFLICT DO NOTHING`,
      [RECIPIENT_COUNT],
    );
    for (const tenant of [ACME, GLOBEX]) {
      await c.query(
        `WITH wallet AS (
           INSERT INTO accounts (id, name, kind, balance_cents) VALUES ($1, $2, 'MERCHANT', $3)
           ON CONFLICT DO NOTHING RETURNING id, balance_cents
         )
         INSERT INTO ledger_entries (kind, credit_account_id, amount_cents)
         SELECT 'OPENING', id, balance_cents FROM wallet`,
        [tenant.walletId, `${tenant.name} wallet`, OPENING_BALANCE_CENTS],
      );
      await c.query(
        `INSERT INTO tenants (id, name, wallet_account_id, webhook_url, webhook_secret)
         VALUES ($1, $2, $3, $4, 'whsec_' || encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
         ON CONFLICT DO NOTHING`,
        [tenant.id, tenant.name, tenant.walletId, `${config.mockWebhookBaseUrl}/mock-webhook/${tenant.id}`],
      );
    }
  });
}
