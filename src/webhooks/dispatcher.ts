import { setTimeout as sleep } from 'node:timers/promises';
import type { Pool } from 'pg';
import { Counter, Histogram } from 'prom-client';
import { log } from '../log';
import { registry } from '../metrics';
import { Circuit } from './circuit';
import { sign } from './sign';

const attemptDuration = new Histogram({
  name: 'webhook_attempt_duration_seconds',
  help: 'Duration of one delivery attempt',
  labelNames: ['outcome'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
});
const deadEvents = new Counter({ name: 'webhook_events_dead_total', help: 'Events that ran out of attempts', registers: [registry] });

const DEFAULTS = {
  timeoutMs: 5_000,
  maxAttempts: 5,
  backoffBaseMs: 1_000,
  backoffCapMs: 60_000,
  /** Must exceed timeoutMs, or a live delivery could be claimed twice. */
  claimSeconds: 30,
  circuitOpenMs: 5_000,
  reclaimEveryMs: 5_000,
  tenantRefreshMs: 2_000,
  idleMs: 200,
};
type Options = typeof DEFAULTS;

interface Lane {
  tenantId: string;
  url: string;
  secret: string;
  circuit: Circuit;
  inFlight: number;
}
interface ClaimedEvent {
  id: string;
  event_id: string;
  tenant_id: string;
  payload: unknown;
  attempts: number;
}
interface Result {
  id: string;
  attempts: number;
  status: 'DELIVERED' | 'PENDING' | 'DEAD';
  retryInMs: number;
  statusCode: number | null;
  error: string | null;
  latencyMs: number;
}

/**
 * Delivers webhook events at least once. Each tenant has its own lane with its own concurrency
 * limit and circuit breaker, so one tenant's slow endpoint only ever fills its own lane.
 */
export async function runDispatcher(deps: { pool: Pool }, signal: AbortSignal, options: Partial<Options> = {}): Promise<void> {
  const opts = { ...DEFAULTS, ...options };
  const lanes = new Map<string, Lane>();
  const running = new Set<Promise<void>>();
  let results: Result[] = [];
  let tenantsLoadedAt = -Infinity;
  let reclaimedAt = -Infinity;

  /** Writes finished attempts in one statement. Kept in memory until the write succeeds. */
  const flush = async (): Promise<number> => {
    if (results.length === 0) return 0;
    const batch = results;
    await saveResults(deps.pool, batch);
    results = results.slice(batch.length); // more may have finished during the write
    return batch.length;
  };

  while (!signal.aborted) {
    let worked = 0;
    try {
      const now = Date.now();
      if (now - tenantsLoadedAt >= opts.tenantRefreshMs) {
        await loadLanes(deps.pool, lanes, opts.circuitOpenMs);
        tenantsLoadedAt = now;
      }
      if (now - reclaimedAt >= opts.reclaimEveryMs) {
        await reclaimExpired(deps.pool);
        reclaimedAt = now;
      }
      worked += await flush();
      for (const event of await claimDue(deps.pool, [...lanes.values()], opts.claimSeconds)) {
        worked++;
        const lane = lanes.get(event.tenant_id)!;
        lane.inFlight++;
        const task = attempt(lane, event, opts).then((result) => {
          lane.inFlight--;
          results = [...results, result];
          running.delete(task);
        });
        running.add(task);
      }
    } catch (err) {
      log.error({ err }, 'dispatcher loop failed');
      await sleep(1_000, undefined, { signal }).catch(() => undefined);
    }
    // While deliveries are in flight, check often enough to refill the lanes they free up.
    await sleep(worked > 0 || running.size > 0 ? 10 : opts.idleMs, undefined, { signal }).catch(() => undefined);
  }

  await Promise.all(running); // each is bounded by timeoutMs
  await flush();
}

async function loadLanes(pool: Pool, lanes: Map<string, Lane>, circuitOpenMs: number): Promise<void> {
  const { rows } = await pool.query<{ id: string; webhook_url: string; webhook_secret: string }>(
    'SELECT id, webhook_url, webhook_secret FROM tenants',
  );
  for (const r of rows) {
    const lane = lanes.get(r.id);
    if (lane) Object.assign(lane, { url: r.webhook_url, secret: r.webhook_secret });
    else lanes.set(r.id, { tenantId: r.id, url: r.webhook_url, secret: r.webhook_secret, circuit: new Circuit(circuitOpenMs), inFlight: 0 });
  }
}

/** Frees events whose dispatcher died. The attempt still counts, so a crash loop cannot retry forever. */
async function reclaimExpired(pool: Pool): Promise<void> {
  const { rowCount } = await pool.query(
    `UPDATE webhook_events SET status = 'PENDING', locked_until = NULL WHERE status = 'IN_FLIGHT' AND locked_until < now()`,
  );
  if (rowCount) log.warn({ events: rowCount }, 'reclaimed events from a dead dispatcher');
}

/**
 * The ids are collected into an array first. Joining to them instead makes the planner guess that
 * LIMIT lane.slots returns 10% of the backlog, and it then scans the whole table on every claim.
 */
export const CLAIM_SQL = `
  UPDATE webhook_events w
  SET status = 'IN_FLIGHT', attempts = w.attempts + 1, locked_until = now() + $3 * interval '1 second'
  WHERE w.id = ANY (ARRAY(
    SELECT e.id FROM unnest($1::uuid[], $2::int[]) AS lane (tenant_id, slots)
    CROSS JOIN LATERAL (
      SELECT id FROM webhook_events
      WHERE tenant_id = lane.tenant_id AND status = 'PENDING' AND next_attempt_at <= now()
      ORDER BY next_attempt_at, id LIMIT lane.slots FOR UPDATE SKIP LOCKED
    ) e))
  RETURNING w.id, w.event_id, w.tenant_id, w.payload, w.attempts`;

async function claimDue(pool: Pool, lanes: Lane[], claimSeconds: number): Promise<ClaimedEvent[]> {
  const now = Date.now();
  const free = lanes
    .map((lane) => ({ tenantId: lane.tenantId, slots: lane.circuit.allowance(now) - lane.inFlight }))
    .filter((x) => x.slots > 0);
  if (free.length === 0) return [];
  const { rows } = await pool.query<ClaimedEvent>(
    CLAIM_SQL,
    [free.map((x) => x.tenantId), free.map((x) => x.slots), claimSeconds],
  );
  return rows;
}

async function attempt(lane: Lane, event: ClaimedEvent, opts: Options): Promise<Result> {
  const body = JSON.stringify(event.payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const started = performance.now();
  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetch(lane.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pulsepay-event-id': event.event_id,
        'x-pulsepay-timestamp': String(timestamp),
        'x-pulsepay-signature': sign(lane.secret, timestamp, body),
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    statusCode = res.status;
    await discardBody(res);
    if (!res.ok) error = `Endpoint returned ${res.status}`;
  } catch (err) {
    const cause = err as Error & { cause?: { code?: string } };
    error = cause.name === 'TimeoutError' ? `No response within ${opts.timeoutMs} ms` : (cause.cause?.code ?? cause.message).slice(0, 200);
  }
  const latencyMs = Math.round(performance.now() - started);
  const ok = error === null;
  lane.circuit.record(ok, Date.now());
  attemptDuration.observe({ outcome: ok ? 'delivered' : 'failed' }, latencyMs / 1000);

  const dead = !ok && event.attempts >= opts.maxAttempts;
  if (dead) {
    deadEvents.inc();
    log.warn({ eventId: event.event_id, tenantId: lane.tenantId, attempts: event.attempts, error }, 'webhook event is dead');
  }
  const backoff = Math.min(opts.backoffCapMs, opts.backoffBaseMs * 2 ** event.attempts);
  return {
    id: event.id,
    attempts: event.attempts,
    status: ok ? 'DELIVERED' : dead ? 'DEAD' : 'PENDING',
    retryInMs: Math.round(backoff * (0.5 + Math.random() / 2)),
    statusCode,
    error,
    latencyMs,
  };
}

/** Reads a small response so the connection can be reused, and drops the connection on a large one. */
async function discardBody(res: Response): Promise<void> {
  if (!res.body) return;
  let bytes = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) return; // leaving the loop cancels the stream
  }
}

/** Matching on attempts means a result is ignored if the event has since been claimed again. */
async function saveResults(pool: Pool, results: Result[]): Promise<void> {
  await pool.query(
    `UPDATE webhook_events w SET
       status = x.status, locked_until = NULL, last_status_code = x.code, last_error = x.error, last_latency_ms = x.latency,
       next_attempt_at = CASE WHEN x.status = 'PENDING' THEN now() + x.retry_ms * interval '1 ms' ELSE w.next_attempt_at END,
       delivered_at = CASE WHEN x.status = 'DELIVERED' THEN now() END
     FROM unnest($1::bigint[], $2::int[], $3::text[], $4::int[], $5::int[], $6::text[], $7::int[])
       AS x (id, attempts, status, retry_ms, code, error, latency)
     WHERE w.id = x.id AND w.status = 'IN_FLIGHT' AND w.attempts = x.attempts`,
    [
      results.map((r) => r.id),
      results.map((r) => r.attempts),
      results.map((r) => r.status),
      results.map((r) => r.retryInMs),
      results.map((r) => r.statusCode),
      results.map((r) => r.error),
      results.map((r) => r.latencyMs),
    ],
  );
}
