const int = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return value;
};

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://pulsepay:pulsepay@127.0.0.1:5432/pulsepay',
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  uploadDir: process.env.UPLOAD_DIR ?? './uploads',
  mockWebhookBaseUrl: process.env.MOCK_WEBHOOK_BASE_URL ?? 'http://127.0.0.1:3001',
  port: int('PORT', 3000),
  /** The three pools must stay below Postgres max_connections=25. */
  pools: { api: int('API_POOL', 8), payoutWorker: int('PAYOUT_POOL', 3), webhookWorker: int('WEBHOOK_POOL', 5) },
};
