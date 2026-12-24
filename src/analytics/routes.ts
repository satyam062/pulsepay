import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../http/app';
import { idParams, requireTenant } from '../http/params';
import { AnalyticsCache } from './cached';

export function analyticsRoutes(app: FastifyInstance, { pool, redis }: AppDeps): void {
  const cache = new AnalyticsCache(pool, redis);
  app.get<{ Params: { id: string } }>('/tenants/:id/analytics', { schema: idParams }, async (req) => {
    const tenantId = req.params.id.toLowerCase();
    await requireTenant(pool, tenantId);
    return cache.get(tenantId);
  });
}
