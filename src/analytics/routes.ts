import type { FastifyInstance } from 'fastify';
import type { AppDeps } from '../http/app';
import { idParams } from '../http/params';
import { AnalyticsCache } from './cached';

export function analyticsRoutes(app: FastifyInstance, { pool, redis }: AppDeps): void {
  const cache = new AnalyticsCache(pool, redis);
  app.get<{ Params: { id: string } }>('/tenants/:id/analytics', { schema: idParams }, (req) => cache.get(req.params.id.toLowerCase()));
}
