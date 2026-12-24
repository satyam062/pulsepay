import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { analyticsQueries } from '../analytics/query';
import { ACME, GLOBEX } from '../db/seed';
import type { AppDeps } from '../http/app';
import { uuidSchema } from '../http/params';
import { getMockMode, setMockMode } from '../webhooks/mockReceiver';

const EVENTS_PER_TENANT = 100;

/**
 * Demo load for the dashboard. It runs on the server because a browser opens only a few
 * connections per host, which would turn "50 concurrent" into 6 at a time. Requests go through the
 * full HTTP pipeline (validation, idempotency, pool) without a socket.
 */
export function stressRoutes(app: FastifyInstance, { pool, redis }: AppDeps): void {
  const systemTotal = async (): Promise<string> => (await app.inject('/system/balance')).json().total_cents;

  app.post('/stress/transfers', async () => {
    const before = await systemTotal();
    const result = await runConcurrently(50, (i) => {
      const [from, to] = i % 2 ? [ACME, GLOBEX] : [GLOBEX, ACME];
      return app.inject({
        method: 'POST',
        url: '/transfers',
        headers: { 'idempotency-key': randomUUID() },
        payload: { from_account_id: from.walletId, to_account_id: to.walletId, amount_cents: 100 },
      });
    });
    const after = await systemTotal();
    return { ...result, balance_before_cents: before, balance_after_cents: after, balance_unchanged: before === after };
  });

  app.post<{ Body: { tenant_id: string } }>(
    '/stress/analytics',
    { schema: { body: { type: 'object', required: ['tenant_id'], properties: { tenant_id: uuidSchema } } } },
    async (req) => {
      const count = async () => (await analyticsQueries.get()).values[0]?.value ?? 0;
      const before = await count();
      const result = await runConcurrently(100, () => app.inject(`/tenants/${req.body.tenant_id}/analytics`));
      return { ...result, database_queries: (await count()) - before };
    },
  );

  app.post('/stress/webhooks', async () => {
    await setMockMode(redis, ACME.id, 'delay');
    await setMockMode(redis, GLOBEX.id, '200');
    const { rows } = await pool.query<{ first: string; last: string }>(
      `WITH added AS (
         INSERT INTO webhook_events (event_id, tenant_id, type, payload)
         SELECT event_id, tenant_id, 'test.ping', jsonb_build_object('event_id', event_id, 'type', 'test.ping')
         FROM (SELECT gen_random_uuid() AS event_id, t AS tenant_id FROM generate_series(1, $2::int), unnest($1::uuid[]) AS t) x
         RETURNING id)
       SELECT min(id)::text AS first, max(id)::text AS last FROM added`,
      [[ACME.id, GLOBEX.id], EVENTS_PER_TENANT],
    );
    return {
      slow_tenant: ACME.name,
      healthy_tenant: GLOBEX.name,
      events_per_tenant: EVENTS_PER_TENANT,
      first_event_id: rows[0]!.first,
      last_event_id: rows[0]!.last,
    };
  });

  const id = { type: 'string', pattern: '^[0-9]{1,18}$' };
  app.get<{ Params: { first: string; last: string } }>(
    '/stress/webhooks/:first/:last',
    { schema: { params: { type: 'object', properties: { first: id, last: id } } } },
    async (req) => {
      const { rows } = await pool.query(
        `SELECT t.id AS tenant_id, t.name AS tenant, count(*)::int AS total,
                count(*) FILTER (WHERE e.status = 'DELIVERED')::int AS delivered,
                count(*) FILTER (WHERE e.status = 'DEAD')::int AS dead,
                CASE WHEN bool_and(e.status = 'DELIVERED')
                     THEN round(extract(epoch FROM max(e.delivered_at) - min(e.created_at)) * 1000)::int END AS finished_after_ms
         FROM webhook_events e JOIN tenants t ON t.id = e.tenant_id
         WHERE e.id BETWEEN $1 AND $2 AND e.type = 'test.ping' GROUP BY t.id ORDER BY t.name`,
        [req.params.first, req.params.last],
      );
      const data = await Promise.all(
        rows.map(async ({ tenant_id, tenant, ...counts }) => ({ tenant, mode: await getMockMode(redis, tenant_id), ...counts })),
      );
      return { data };
    },
  );
}

async function runConcurrently(n: number, send: (i: number) => Promise<LightMyRequestResponse>) {
  const latencies: number[] = [];
  const byStatus: Record<string, number> = {};
  await Promise.all(
    Array.from({ length: n }, async (_, i) => {
      const started = performance.now();
      const { statusCode } = await send(i);
      latencies.push(Math.round(performance.now() - started));
      byStatus[statusCode] = (byStatus[statusCode] ?? 0) + 1;
    }),
  );
  latencies.sort((a, b) => a - b);
  const percentile = (p: number) => latencies[Math.ceil(p * n) - 1]!;
  return { requests: n, by_status: byStatus, p50_ms: percentile(0.5), p95_ms: percentile(0.95) };
}
