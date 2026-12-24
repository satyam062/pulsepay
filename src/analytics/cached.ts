import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { log } from '../log';
import { queryAnalytics, type Analytics } from './query';

const FRESH_MS = 5_000;
const KEEP_SECONDS = 60;
const LOCK_MS = 10_000;
const WAIT_MS = 5_000;

interface Entry {
  at: number;
  data: Analytics;
}

/** Deletes the lock only if this process still holds it. */
const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/**
 * Keeps dashboard refreshes away from Postgres in two layers: callers in one process share a
 * promise, and processes share a Redis entry that only the lock holder may recompute. Redis is an
 * optimisation, so any Redis failure falls back to the query, still shared within the process.
 */
export class AnalyticsCache {
  private readonly inProgress = new Map<string, Promise<Analytics>>();

  constructor(
    private readonly pool: Pool,
    private readonly redis: Redis,
  ) {}

  get(tenantId: string): Promise<Analytics> {
    let promise = this.inProgress.get(tenantId);
    if (!promise) {
      promise = this.load(tenantId).finally(() => this.inProgress.delete(tenantId));
      this.inProgress.set(tenantId, promise);
    }
    return promise;
  }

  private async load(tenantId: string): Promise<Analytics> {
    let entry: Entry | null;
    let lock: string | null;
    try {
      entry = await this.read(tenantId);
      if (entry && Date.now() - entry.at < FRESH_MS) return entry.data;
      lock = await this.lock(tenantId);
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'analytics cache unavailable, querying directly');
      return queryAnalytics(this.pool, tenantId);
    }
    if (entry) {
      if (lock) void this.refresh(tenantId, lock).catch((err) => log.error({ err, tenantId }, 'analytics refresh failed'));
      return entry.data;
    }
    if (lock) return this.refresh(tenantId, lock);
    return (await this.waitForOther(tenantId)) ?? queryAnalytics(this.pool, tenantId);
  }

  private async refresh(tenantId: string, lock: string): Promise<Analytics> {
    try {
      const data = await queryAnalytics(this.pool, tenantId);
      const entry: Entry = { at: Date.now(), data };
      await this.redis.set(cacheKey(tenantId), JSON.stringify(entry), 'EX', KEEP_SECONDS).catch(() => undefined);
      return data;
    } finally {
      await this.redis.eval(UNLOCK, 1, lockKey(tenantId), lock).catch(() => undefined); // it also expires by itself
    }
  }

  private async read(tenantId: string): Promise<Entry | null> {
    const text = await this.redis.get(cacheKey(tenantId));
    return text === null ? null : (JSON.parse(text) as Entry);
  }

  private async lock(tenantId: string): Promise<string | null> {
    const token = randomUUID();
    return (await this.redis.set(lockKey(tenantId), token, 'PX', LOCK_MS, 'NX')) === 'OK' ? token : null;
  }

  /** Another process is computing the first value. Gives up as soon as it stops without storing one. */
  private async waitForOther(tenantId: string): Promise<Analytics | null> {
    for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; ) {
      await sleep(50);
      try {
        const working = await this.redis.exists(lockKey(tenantId)); // read before the entry, which is stored before unlocking
        const entry = await this.read(tenantId);
        if (entry) return entry.data;
        if (!working) return null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

const cacheKey = (tenantId: string) => `analytics:${tenantId}`;
const lockKey = (tenantId: string) => `analytics:lock:${tenantId}`;
