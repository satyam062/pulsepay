import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../http/app';
import { DomainError } from '../http/errors';
import { idParams, requireTenant } from '../http/params';
import { getMockMode, MOCK_MODES, setMockMode, type MockMode } from './mockReceiver';

/** Counting a million rows on every poll would be slow, so counts stop here and the UI shows "10000+". */
const COUNT_CAP = 10_000;

const modeSchema = {
  params: { type: 'object', properties: { tenantId: { type: 'string', format: 'uuid' } } },
  body: { type: 'object', required: ['mode'], properties: { mode: { enum: MOCK_MODES } } },
};
const eventParams = { params: { type: 'object', properties: { id: { type: 'string', pattern: '^[0-9]{1,18}$' } } } };

export function webhookRoutes(app: FastifyInstance, { pool, redis }: AppDeps): void {
  app.put<{ Params: { tenantId: string }; Body: { mode: MockMode } }>(
    '/mock-webhook/:tenantId/mode',
    { schema: modeSchema },
    async (req) => {
      await requireTenant(pool, req.params.tenantId);
      await setMockMode(redis, req.params.tenantId, req.body.mode);
      return { mode: req.body.mode };
    },
  );

  app.get<{ Params: { id: string } }>('/tenants/:id/webhooks/stats', { schema: idParams }, async (req) => {
    await requireTenant(pool, req.params.id);
    const { rows } = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM (SELECT 1 FROM webhook_events WHERE tenant_id = $1 AND status = 'PENDING' LIMIT $2) x) AS pending,
         (SELECT count(*)::int FROM (SELECT 1 FROM webhook_events WHERE tenant_id = $1 AND status = 'DELIVERED' LIMIT $2) x) AS delivered,
         (SELECT count(*)::int FROM (SELECT 1 FROM webhook_events WHERE tenant_id = $1 AND status = 'DEAD' LIMIT $2) x) AS dead,
         recent.*
       FROM (
         SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY last_latency_ms) AS p50_ms,
                percentile_disc(0.95) WITHIN GROUP (ORDER BY last_latency_ms) AS p95_ms
         FROM (SELECT last_latency_ms FROM webhook_events WHERE tenant_id = $1 AND status = 'DELIVERED'
               ORDER BY delivered_at DESC LIMIT 200) l
       ) recent`,
      [req.params.id, COUNT_CAP],
    );
    return { ...rows[0], count_cap: COUNT_CAP, mode: await getMockMode(redis, req.params.id) };
  });

  app.get<{ Params: { id: string } }>('/tenants/:id/webhooks/failed', { schema: idParams }, async (req) => {
    await requireTenant(pool, req.params.id);
    const { rows } = await pool.query(
      `SELECT id, event_id, payout_id, type, payload, attempts, last_status_code, last_error, last_latency_ms, created_at
       FROM webhook_events WHERE tenant_id = $1 AND status = 'DEAD' ORDER BY id DESC LIMIT 50`,
      [req.params.id],
    );
    return { data: rows };
  });

  // Safe to retry: only the first call finds the event DEAD. The event id stays the same, so a
  // receiver that did process it earlier can recognise it.
  app.post<{ Params: { id: string } }>('/webhooks/:id/replay', { schema: eventParams }, async (req, reply) => {
    const replayed = await pool.query(
      `UPDATE webhook_events SET status = 'PENDING', attempts = 0, next_attempt_at = now() WHERE id = $1 AND status = 'DEAD'`,
      [req.params.id],
    );
    if (replayed.rowCount === 1) return reply.code(202).send({ id: req.params.id, status: 'PENDING' });
    const { rowCount } = await pool.query('SELECT 1 FROM webhook_events WHERE id = $1', [req.params.id]);
    if (rowCount === 0) throw new DomainError(404, 'EVENT_NOT_FOUND', 'No such event');
    throw new DomainError(409, 'NOT_FAILED', 'Only permanently failed events can be replayed');
  });
}
