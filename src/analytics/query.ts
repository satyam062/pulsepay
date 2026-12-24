import type { Pool } from 'pg';
import { Counter } from 'prom-client';
import { DomainError } from '../http/errors';
import { registry } from '../metrics';

export interface Analytics {
  total_volume_cents: string;
  settled_count: number;
  failed_count: number;
  failure_rate: number;
  top_recipients: { recipient_account_id: string; name: string; volume_cents: string; payouts: number }[];
  generated_at: string;
}

export const analyticsQueries = new Counter({
  name: 'analytics_queries_total',
  help: 'Analytics queries that reached Postgres',
  registers: [registry],
});

/** Aggregates once per recipient, then derives the totals from that, so payouts are scanned a single time. */
export async function queryAnalytics(pool: Pool, tenantId: string): Promise<Analytics> {
  analyticsQueries.inc();
  const { rows } = await pool.query(
    `WITH per_recipient AS MATERIALIZED (
       SELECT recipient_account_id,
              coalesce(sum(amount_cents) FILTER (WHERE status = 'SETTLED'), 0) AS volume,
              count(*) FILTER (WHERE status = 'SETTLED') AS settled,
              count(*) FILTER (WHERE status = 'FAILED') AS failed
       FROM payouts WHERE tenant_id = $1 AND finalized_at >= now() - interval '24 hours'
       GROUP BY recipient_account_id
     )
     SELECT EXISTS (SELECT 1 FROM tenants WHERE id = $1) AS known, coalesce(sum(volume), 0)::text AS volume, coalesce(sum(settled), 0)::int AS settled, coalesce(sum(failed), 0)::int AS failed,
       (SELECT coalesce(json_agg(top), '[]') FROM (
          SELECT p.recipient_account_id, a.name, p.volume::text AS volume_cents, p.settled AS payouts
          FROM (SELECT * FROM per_recipient WHERE settled > 0 ORDER BY volume DESC, recipient_account_id LIMIT 10) p
          JOIN accounts a ON a.id = p.recipient_account_id ORDER BY p.volume DESC, p.recipient_account_id) top) AS top
     FROM per_recipient`,
    [tenantId],
  );
  // Checked here rather than up front, so that a cached answer needs no database connection at all.
  if (!rows[0].known) throw new DomainError(404, 'TENANT_NOT_FOUND', 'No such tenant');
  const { volume, settled, failed, top } = rows[0];
  return {
    total_volume_cents: volume,
    settled_count: settled,
    failed_count: failed,
    failure_rate: settled + failed === 0 ? 0 : failed / (settled + failed),
    top_recipients: top,
    generated_at: new Date().toISOString(),
  };
}
