import { existsSync } from 'node:fs';
import { join } from 'node:path';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyError, type FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { log } from '../log';
import { httpDuration, registry } from '../metrics';
import { analyticsRoutes } from '../analytics/routes';
import { explorerRoutes } from '../payouts/explorer';
import { payoutRoutes } from '../payouts/routes';
import { MAX_FILE_BYTES } from '../payouts/upload';
import { stressRoutes } from '../stress/routes';
import { walletRoutes } from '../wallets/routes';
import { mockReceiverRoutes } from '../webhooks/mockReceiver';
import { webhookRoutes } from '../webhooks/routes';
import { DomainError, errorBody } from './errors';

const WEB_DIR = join(__dirname, '../../web/dist');

export interface AppDeps {
  pool: Pool;
  redis: Redis;
  uploadDir: string;
}

/** A Fastify instance with the logging, metrics and error mapping every HTTP role shares. */
export function createServer(): FastifyInstance {
  const app = Fastify({ loggerInstance: log as FastifyBaseLogger, logController: new LogController({ disableRequestLogging: true }) });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    httpDuration.observe({ method: req.method, route, status: reply.statusCode }, reply.elapsedTime / 1000);
    if (reply.statusCode >= 500) {
      log.error({ reqId: req.id, method: req.method, route, status: reply.statusCode, ms: reply.elapsedTime }, 'request failed');
    }
  });
  app.setErrorHandler((err: FastifyError | DomainError, req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send(errorBody(err.code, err.message));
    if ('statusCode' in err && err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send(errorBody(err.code ?? 'BAD_REQUEST', err.message));
    }
    if (err.message.includes('timeout exceeded when trying to connect')) {
      return reply.code(503).header('retry-after', '1').send(errorBody('BUSY', 'The server is busy, retry shortly'));
    }
    if (req.raw.destroyed && 'code' in err && err.code === 'ECONNRESET') {
      log.info({ reqId: req.id }, 'client disconnected');
      return reply.code(499).send();
    }
    log.error({ err, reqId: req.id }, 'unhandled error');
    return reply.code(500).send(errorBody('INTERNAL', 'Something went wrong'));
  });
  app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));
  return app;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = createServer();
  await app.register(multipart, { limits: { files: 1, fields: 0, fileSize: MAX_FILE_BYTES } });
  app.get('/healthz', async () => {
    await deps.pool.query('SELECT 1');
    return { ok: true };
  });
  walletRoutes(app, deps);
  payoutRoutes(app, deps);
  explorerRoutes(app, deps);
  analyticsRoutes(app, deps);
  webhookRoutes(app, deps);
  stressRoutes(app, deps);
  if (existsSync(WEB_DIR)) await app.register(fastifyStatic, { root: WEB_DIR });
  await app.register(mockReceiverRoutes, deps);
  return app;
}
