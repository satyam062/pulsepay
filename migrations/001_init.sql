-- Money is integer cents everywhere. Balances are a cached sum of ledger_entries,
-- updated in the same transaction as the entries that explain them.

CREATE TABLE accounts (
  id            uuid PRIMARY KEY,
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('MERCHANT', 'RECIPIENT', 'ESCROW')),
  status        text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN')),
  balance_cents bigint NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
) WITH (fillfactor = 70); -- room for in-page updates of hot balances
CREATE UNIQUE INDEX accounts_single_escrow ON accounts (kind) WHERE kind = 'ESCROW';

CREATE TABLE tenants (
  id                uuid PRIMARY KEY,
  name              text NOT NULL,
  wallet_account_id uuid NOT NULL UNIQUE REFERENCES accounts (id),
  webhook_url       text NOT NULL,
  webhook_secret    text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE transfers (
  id              uuid PRIMARY KEY,
  from_account_id uuid NOT NULL REFERENCES accounts (id),
  to_account_id   uuid NOT NULL REFERENCES accounts (id),
  amount_cents    bigint NOT NULL CHECK (amount_cents > 0),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_account_id <> to_account_id)
);

CREATE TABLE idempotency_keys (
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  status_code  int,
  response     json, -- json, not jsonb: a replay must return the original bytes
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE payout_batches (
  id             uuid PRIMARY KEY,
  seq            bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id      uuid NOT NULL REFERENCES tenants (id),
  file_path      text NOT NULL,
  file_size      bigint NOT NULL,
  total_rows     int NOT NULL,
  status         text NOT NULL DEFAULT 'QUEUED'
                 CHECK (status IN ('QUEUED', 'INGESTING', 'SETTLING', 'COMPLETED', 'FAILED')),
  byte_offset    bigint NOT NULL DEFAULT 0,
  rows_processed int NOT NULL DEFAULT 0,
  rows_accepted  int NOT NULL DEFAULT 0,
  rows_invalid   int NOT NULL DEFAULT 0,
  rows_stale     int NOT NULL DEFAULT 0,
  settled_count  int NOT NULL DEFAULT 0,
  failed_count   int NOT NULL DEFAULT 0,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_chunk_at  timestamptz,
  started_at     timestamptz,
  ingested_at    timestamptz,
  finished_at    timestamptz
);
CREATE INDEX payout_batches_unfinished ON payout_batches (tenant_id, seq)
  WHERE status IN ('QUEUED', 'INGESTING', 'SETTLING');
CREATE INDEX payout_batches_by_tenant ON payout_batches (tenant_id, seq DESC);

CREATE TABLE batch_errors (
  batch_id   uuid NOT NULL REFERENCES payout_batches (id),
  row_number int NOT NULL,
  code       text NOT NULL,
  message    text NOT NULL,
  raw_line   text NOT NULL,
  PRIMARY KEY (batch_id, row_number)
);

CREATE TABLE payouts (
  id                   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            uuid NOT NULL REFERENCES tenants (id),
  batch_id             uuid NOT NULL REFERENCES payout_batches (id),
  external_ref         text NOT NULL,
  recipient_account_id uuid NOT NULL REFERENCES accounts (id),
  amount_cents         bigint NOT NULL CHECK (amount_cents > 0),
  fee_cents            bigint NOT NULL CHECK (fee_cents >= 0 AND fee_cents < amount_cents),
  status               text NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'SETTLED', 'FAILED')),
  failure_reason       text,
  version              int NOT NULL DEFAULT 1,
  source_updated_at    timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  finalized_at         timestamptz,
  UNIQUE (tenant_id, external_ref),
  CHECK ((status = 'CREATED') = (finalized_at IS NULL))
) WITH (autovacuum_vacuum_scale_factor = 0.05);
CREATE INDEX payouts_explorer ON payouts (tenant_id, id DESC);
-- Filtering the explorer by a rare status must not scan every settled payout.
CREATE INDEX payouts_explorer_open ON payouts (tenant_id, status, id DESC) WHERE status <> 'SETTLED';
CREATE INDEX payouts_unsettled ON payouts (batch_id, id) WHERE status = 'CREATED';
CREATE INDEX payouts_analytics ON payouts (tenant_id, finalized_at)
  INCLUDE (status, amount_cents, recipient_account_id) WHERE finalized_at IS NOT NULL;

-- One row is one movement: debit and credit cannot disagree. Only OPENING mints money.
CREATE TABLE ledger_entries (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind              text NOT NULL CHECK (kind IN ('OPENING', 'TRANSFER', 'PAYOUT', 'FEE')),
  debit_account_id  uuid REFERENCES accounts (id),
  credit_account_id uuid NOT NULL REFERENCES accounts (id),
  amount_cents      bigint NOT NULL CHECK (amount_cents > 0),
  transfer_id       uuid REFERENCES transfers (id),
  payout_id         bigint REFERENCES payouts (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'OPENING') = (debit_account_id IS NULL)),
  CHECK ((kind = 'TRANSFER') = (transfer_id IS NOT NULL)),
  CHECK ((kind IN ('PAYOUT', 'FEE')) = (payout_id IS NOT NULL))
);
-- The last line of defence against paying the same payout twice.
CREATE UNIQUE INDEX ledger_once_per_payout ON ledger_entries (payout_id, kind) WHERE payout_id IS NOT NULL;
CREATE INDEX ledger_opening ON ledger_entries (id) WHERE kind = 'OPENING';

CREATE TABLE webhook_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id         uuid NOT NULL UNIQUE,
  tenant_id        uuid NOT NULL REFERENCES tenants (id),
  payout_id        bigint REFERENCES payouts (id),
  payout_version   int,
  type             text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_FLIGHT', 'DELIVERED', 'DEAD')),
  attempts         int NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  locked_until     timestamptz,
  last_status_code int,
  last_error       text,
  last_latency_ms  int,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz
) WITH (autovacuum_vacuum_scale_factor = 0.02);
CREATE INDEX webhook_events_due ON webhook_events (tenant_id, next_attempt_at, id) WHERE status = 'PENDING';
CREATE INDEX webhook_events_in_flight ON webhook_events (locked_until) WHERE status = 'IN_FLIGHT';
CREATE INDEX webhook_events_dead ON webhook_events (tenant_id, id) WHERE status = 'DEAD';
CREATE INDEX webhook_events_delivered ON webhook_events (tenant_id, delivered_at DESC) WHERE status = 'DELIVERED';
