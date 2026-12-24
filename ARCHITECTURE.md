# PulsePay architecture

**Shape.** One image runs four roles: `api`, `payout-worker`, `webhook-worker` and `mock-receiver`. Postgres holds all money, job and webhook state. Redis holds only caches and mock settings, so losing it costs speed, not correctness.

## Key decisions

- **Money.** Integer cents. Accounts are locked in id order and escrow last, so opposing transfers cannot deadlock. `CHECK (balance_cents >= 0)` backs up the code. Each ledger row holds one debit and one credit, so entries always balance.
- **Idempotency.** The key is inserted in the same transaction as the work. A concurrent duplicate waits on the primary key, then replays the stored response.
- **Ingestion.** The upload streams to disk. Each 2,000-row chunk commits its rows, errors, events and the new byte offset together. Writes are set-based.
- **Settlement.** 1,000 payouts per transaction, so the merchant wallet and escrow are locked once per chunk instead of once per payout.
- **Webhooks.** Events are written in the transaction that changes the state (an outbox). Each tenant has its own concurrency limit and circuit breaker. Delivery is at least once, with a stable event id and a payout version so receivers can drop duplicates and late retries. Delivery never writes payout state.
- **Reads.** Pages continue from the last id. Only one chunk per tenant runs at a time, so ids commit in order and no row can appear behind a cursor. Analytics is cached for 5 seconds and one caller refreshes it.
- **Not used: Temporal, NATS.** Postgres already gives durable progress and an atomic outbox at this size. Either would add services competing for the same small limits.

## If a worker is force-killed

- **Payout worker:** its lease is a row lock, so Postgres rolls the open chunk back and frees the batch at once. The next worker repeats that chunk from the saved offset. A unique `(payout_id, kind)` ledger index blocks a second payment even if the code were wrong.
- **Webhook worker:** claimed events return to the queue after 30 seconds and may be delivered twice.

`npm run verify` performs these kills and checks every count and balance.

## What breaks first at 100×

1. **Webhook delivery.** One worker sends roughly 800 events/s, and a 500k batch creates about a million. Add workers, then split tenants between them.
2. **`webhook_events` and `payouts` size.** Partition by time and archive delivered events.
3. **The escrow row.** Every tenant's settlement waits on it. Split it into sub-accounts and sum them.
4. **The shared upload volume.** Move uploads to object storage before running on several hosts.

## Trade-offs

- No authentication: the tenant comes from the URL. Production needs API keys, and URL checks before tenants can register their own webhook endpoints.
- A tenant's batches run one after another. This keeps paging correct but limits a single tenant's speed.
- Settled payouts are immutable. A newer CSV row for one is reported as an error, since a correction should be a new payout.
- Idempotency keys and old events are never deleted yet.
