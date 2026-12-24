import Redis from 'ioredis';
import { log } from './log';

/** Redis only holds caches, so commands fail fast instead of queueing while it is down. */
export function createRedis(url: string): Redis {
  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 1_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
  redis.on('error', (err) => log.warn({ err: err.message }, 'redis unavailable'));
  return redis;
}
