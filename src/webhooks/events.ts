import type { PoolClient } from 'pg';

/**
 * Records one webhook event per payout for its current state. Call it in the transaction that
 * changed the state, so an event exists if and only if the change committed.
 */
export async function insertPayoutEvents(c: PoolClient, payoutIds: string[]): Promise<void> {
  if (payoutIds.length === 0) return;
  await c.query(
    `WITH changed AS MATERIALIZED (
       SELECT gen_random_uuid() AS event_id, 'payout.' || lower(status) AS type, p.*
       FROM payouts p WHERE p.id = ANY($1::bigint[])
     )
     INSERT INTO webhook_events (event_id, tenant_id, payout_id, payout_version, type, payload)
     SELECT event_id, tenant_id, id, version, type, jsonb_build_object(
       'event_id', event_id,
       'type', type,
       'payout', jsonb_build_object(
         'id', id::text, 'external_ref', external_ref, 'recipient_account_id', recipient_account_id,
         'amount_cents', amount_cents::text, 'fee_cents', fee_cents::text, 'status', status,
         'failure_reason', failure_reason, 'version', version))
     FROM changed ORDER BY id`,
    [payoutIds],
  );
}
