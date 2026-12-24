import { config } from './config';
import { migrate } from './db/migrate';
import { createPool } from './db/pool';
import { seed } from './db/seed';
import { buildApp, createServer } from './http/app';
import { log } from './log';
import { serveMetrics } from './metrics';
import { runPayoutWorker } from './payouts/worker';
import { createRedis } from './redis';
import { runDispatcher } from './webhooks/dispatcher';
import { mockReceiverRoutes } from './webhooks/mockReceiver';

function shutdownSignal(): AbortSignal {
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => controller.abort());
  return controller.signal;
}

const roles: Record<string, (signal: AbortSignal) => Promise<void>> = {
  async migrate() {
    const pool = createPool(1);
    await migrate(pool);
    await seed(pool);
    await pool.end();
  },
  async api(signal) {
    const pool = createPool(config.pools.api);
    const redis = createRedis(config.redisUrl);
    const app = await buildApp({ pool, redis, uploadDir: config.uploadDir });
    await app.listen({ port: config.port, host: '0.0.0.0' });
    signal.addEventListener('abort', async () => {
      await app.close();
      await pool.end();
      redis.disconnect();
    });
  },
  async 'payout-worker'(signal) {
    const pool = createPool(config.pools.payoutWorker);
    const metrics = serveMetrics(config.port);
    await runPayoutWorker({ pool }, signal);
    metrics.close();
    await pool.end();
  },
  async 'webhook-worker'(signal) {
    const pool = createPool(config.pools.webhookWorker);
    const metrics = serveMetrics(config.port);
    await runDispatcher({ pool }, signal);
    metrics.close();
    await pool.end();
  },
  // The API serves the same route. This copy keeps bulk deliveries off the API's half CPU.
  async 'mock-receiver'(signal) {
    const pool = createPool(1);
    const redis = createRedis(config.redisUrl);
    const app = createServer();
    await app.register(mockReceiverRoutes, { pool, redis });
    await app.listen({ port: config.port, host: '0.0.0.0' });
    signal.addEventListener('abort', async () => {
      await app.close();
      await pool.end();
      redis.disconnect();
    });
  },
};

const role = process.argv[2] ?? '';
const run = roles[role];
if (!run) {
  log.fatal({ role, known: Object.keys(roles) }, 'unknown role');
  process.exit(1);
}
run(shutdownSignal())
  .then(() => log.info({ role }, 'role started or finished'))
  .catch((err) => {
    log.fatal({ err, role }, 'role crashed');
    process.exit(1);
  });
