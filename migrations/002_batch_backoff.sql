-- A failing batch waits on its own clock instead of pausing the worker for everyone.
ALTER TABLE payout_batches
  ADD COLUMN consecutive_failures int NOT NULL DEFAULT 0,
  ADD COLUMN retry_at timestamptz;
