import { setMaxListeners } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type Redis from 'ioredis';
import type { Pool } from 'pg';
import { DomainError } from '../http/errors';
import { uuidSchema } from '../http/params';
import { log } from '../log';
import { verify } from './sign';

export const MOCK_MODES = ['200', '500', 'delay'] as const;
export type MockMode = (typeof MOCK_MODES)[number];
const DELAY_MS = 10_000;
const STATE_TTL_SECONDS = 120;

const modeKey = (tenantId: string) => `mock:mode:${tenantId}`;
const stateKey = (tenantId: string, payoutId: string) => `mock:payout:${tenantId}:${payoutId}`;

/** Modes live in Redis so that every replica and both roles serving the receiver agree. */
export const setMockMode = (redis: Redis, tenantId: string, mode: MockMode) => redis.set(modeKey(tenantId), mode);
export async function getMockMode(redis: Redis, tenantId: string): Promise<MockMode> {
  const mode = await redis.get(modeKey(tenantId)).catch(() => null);
  return MOCK_MODES.find((m) => m === mode) ?? '200';
}

/** Stores a payout state only if its version is higher than the stored one. */
const KEEP_NEWEST = `
  local current = redis.call('HGET', KEYS[1], 'version')
  if current and tonumber(current) >= tonumber(ARGV[1]) then return 0 end
  redis.call('HSET', KEYS[1], 'version', ARGV[1], 'status', ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  return 1`;

interface WebhookBody {
  payout?: { id: string; version: number; status: string };
}

/** A stand-in for a merchant's endpoint. It shows what a correct receiver does with late and repeated events. */
export async function mockReceiverRoutes(app: FastifyInstance, { pool, redis }: { pool: Pool; redis: Redis }): Promise<void> {
  const secrets = new Map<string, string>();
  const secretFor = async (tenantId: string): Promise<string> => {
    let secret = secrets.get(tenantId);
    if (!secret) {
      const { rows } = await pool.query<{ webhook_secret: string }>('SELECT webhook_secret FROM tenants WHERE id = $1', [tenantId]);
      if (!rows[0]) throw new DomainError(404, 'TENANT_NOT_FOUND', 'No such tenant');
      secret = rows[0].webhook_secret;
      secrets.set(tenantId, secret);
    }
    return secret;
  };

  // Simulated delays end early on shutdown, or closing the server would wait for them.
  const closing = new AbortController();
  setMaxListeners(0, closing.signal); // one listener per delayed request is expected
  app.addHook('preClose', async () => closing.abort());

  // The signature covers the exact bytes sent, so the body must stay text until it is checked.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.post<{ Params: { tenantId: string }; Body: string }>(
    '/mock-webhook/:tenantId',
    { schema: { params: { type: 'object', properties: { tenantId: uuidSchema } } } },
    async (req, reply) => {
      const { tenantId } = req.params;
      const headers = {
        signature: String(req.headers['x-pulsepay-signature'] ?? ''),
        timestamp: String(req.headers['x-pulsepay-timestamp'] ?? ''),
      };
      if (!verify(await secretFor(tenantId), headers, req.body, Math.floor(Date.now() / 1000))) {
        throw new DomainError(401, 'BAD_SIGNATURE', 'The signature does not match');
      }
      const mode = await getMockMode(redis, tenantId);
      if (mode === '500') return reply.code(500).send({ error: { code: 'MOCK', message: 'Simulated failure' } });
      const { payout } = JSON.parse(req.body) as WebhookBody;
      if (payout) {
        await redis
          .eval(KEEP_NEWEST, 1, stateKey(tenantId, payout.id), payout.version, payout.status, STATE_TTL_SECONDS)
          .catch((err: Error) => log.warn({ err: err.message }, 'mock receiver could not store state'));
      }
      if (mode === 'delay') await sleep(DELAY_MS, undefined, { signal: closing.signal }).catch(() => undefined);
      return { received: true };
    },
  );

  app.get<{ Params: { tenantId: string; payoutId: string } }>('/mock-webhook/:tenantId/payouts/:payoutId', async (req) => {
    const state = await redis.hgetall(stateKey(req.params.tenantId, req.params.payoutId));
    if (!state.version) throw new DomainError(404, 'NOT_SEEN', 'The receiver has no recent state for this payout');
    return { version: Number(state.version), status: state.status };
  });
}
