# PulsePay

A multi-tenant bulk payout and webhook platform. See [ARCHITECTURE.md](ARCHITECTURE.md) for the design.

## Run it

```bash
docker compose up --build
```

Open http://localhost:3000. Migrations and demo data (tenants Acme and Globex, 1,000 recipients) load automatically. Set `API_PORT` to use another port. `docker compose down -v` removes everything.

## Try it

You need Node 20 or newer for the scripts: `npm install`.

```bash
npm run generate-csv -- --rows 500000 --out payouts.csv
```

Upload `payouts.csv` in the dashboard. The generator prints the counts you should see. The same `--seed` produces the same payouts, so uploading the file twice shows every row as stale or already settled. Use another seed for new payouts.

## Test it

```bash
npm run test:up
```

```bash
npm test
```

The tests use real Postgres and Redis containers. To verify the running stack, including `SIGKILL` of both workers mid-batch:

```bash
npm run verify
```

Add `-- --rows 500000` for the full size.

## API

| Method and path | Purpose |
|---|---|
| `POST /transfers` | Move money. Needs `Idempotency-Key` |
| `GET /tenants`, `GET /accounts`, `GET /system/balance` | Balances |
| `POST /tenants/:id/payout-batches` | Upload a CSV as multipart `file`. Needs `Idempotency-Key` |
| `GET /tenants/:id/payout-batches`, `GET /payout-batches/:id` | Progress |
| `GET /payout-batches/:id/errors.csv` | Error report |
| `GET /tenants/:id/payouts?limit&cursor&status` | Payout explorer |
| `GET /tenants/:id/analytics` | Last 24 hours |
| `GET /tenants/:id/webhooks/stats`, `GET /tenants/:id/webhooks/failed` | Delivery health |
| `POST /webhooks/:id/replay` | Replay a failed event |
| `POST /mock-webhook/:tenantId`, `PUT /mock-webhook/:tenantId/mode` | Mock receiver, `{"mode": "200" \| "500" \| "delay"}` |
| `POST /stress/transfers`, `/stress/analytics`, `/stress/webhooks` | Demo load |
| `GET /healthz`, `GET /metrics` | Health and Prometheus metrics. Workers serve `/metrics` inside the network |

Money in responses is a string of whole cents.

## Rules worth knowing

- The 1% fee comes out of the payout, rounded to the nearest cent: a payout of 10,000 debits the merchant 10,000, pays the recipient 9,900 and escrow 100.
- A newer `updated_at` changes a payout that has not settled, or retries a failed one. Same or older rows are reported as `STALE_ROW`.
- Payouts that do not fit the wallet balance fail with `INSUFFICIENT_FUNDS`. Smaller ones after them can still settle.
- Webhook deliveries time out after 5 seconds, so the 10s delay mode counts as a failure.

Receivers verify `X-PulsePay-Signature`, the hex HMAC-SHA256 of `<X-PulsePay-Timestamp>.<body>`.

## Measured

On an Apple silicon laptop with the container limits in `docker-compose.yml`:

| What | Result |
|---|---|
| Ingesting 500,000 rows, nothing else running | 34 s, about 14,900 rows/s |
| Settling the resulting 480,057 payouts | about 53 s, 9,000 payouts/s |
| The same, with a worker kill in each phase and constant transfers (`verify`) | 38 s and 50 s |
| Webhook delivery | 800 to 1,000 events/s, so a 500k batch takes about 16 to 20 minutes to notify |
| Analytics query over 480,000 payouts, uncached | 93 ms |
| Peak Postgres connections during `verify` | 12 of 25 |
| Peak memory | API 39 MB, workers 38 MB, Postgres 460 MB, Redis 16 MB |
