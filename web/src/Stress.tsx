import { useState } from 'react';
import { money, num, send, usePolling } from './api';

interface Load { requests: number; by_status: Record<string, number>; p50_ms: number; p95_ms: number }
interface TransferResult extends Load { balance_before_cents: string; balance_after_cents: string; balance_unchanged: boolean }
interface AnalyticsResult extends Load { database_queries: number }
interface Burst { slow_tenant: string; healthy_tenant: string; events_per_tenant: number; first_event_id: string; last_event_id: string }
interface BurstProgress { tenant: string; mode: string; total: number; delivered: number; dead: number; finished_after_ms: number | null }

const statuses = (r: Load) => Object.entries(r.by_status).map(([code, n]) => `${n} × ${code}`).join(', ');

export function Stress({ tenantId, onDone }: { tenantId: string; onDone: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [transfers, setTransfers] = useState<TransferResult | null>(null);
  const [analytics, setAnalytics] = useState<AnalyticsResult | null>(null);
  const [burst, setBurst] = useState<Burst | null>(null);

  const run = <T,>(name: string, url: string, show: (result: T) => void, body?: unknown) => async () => {
    setBusy(name);
    setError(null);
    try {
      show(await send<T>('POST', url, body));
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section>
      <h2>Stress controls</h2>
      <div className="row">
        <button disabled={busy !== null} onClick={run('transfers', '/stress/transfers', setTransfers)}>50 opposing transfers</button>
        <button disabled={busy !== null} onClick={run('analytics', '/stress/analytics', setAnalytics, { tenant_id: tenantId })}>100 analytics refreshes</button>
        <button disabled={busy !== null} onClick={run('webhooks', '/stress/webhooks', setBurst)}>Webhook burst: slow and healthy tenant</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {transfers && (
        <p><b>Transfers:</b> {statuses(transfers)}. p50 {transfers.p50_ms} ms, p95 {transfers.p95_ms} ms. Total{' '}
          {transfers.balance_unchanged
            ? `unchanged at ${money(transfers.balance_after_cents)}.`
            : `changed from ${money(transfers.balance_before_cents)} to ${money(transfers.balance_after_cents)}.`}</p>
      )}
      {analytics && (
        <p><b>Analytics:</b> {statuses(analytics)}. p50 {analytics.p50_ms} ms, p95 {analytics.p95_ms} ms. Database queries: {analytics.database_queries}.</p>
      )}
      {burst && <BurstResult key={burst.first_event_id} burst={burst} />}
    </section>
  );
}

function BurstResult({ burst }: { burst: Burst }) {
  const [done, setDone] = useState(false);
  const { data, error } = usePolling<{ data: BurstProgress[] }>(
    `/stress/webhooks/${burst.first_event_id}/${burst.last_event_id}`,
    done ? null : 1_000,
  );
  if (data && !done && data.data.every((t) => t.delivered + t.dead === t.total)) setDone(true);
  if (error) return <p className="error" role="alert">{error}</p>;
  return (
    <>
      <p><b>Webhook burst:</b> {burst.slow_tenant} was switched to a 10s delay and {burst.healthy_tenant} to 200 OK.</p>
      <ul>
        {data?.data.map((t) => (
          <li key={t.tenant}>
            {t.tenant}: {num(t.delivered)} of {num(t.total)} delivered{t.dead > 0 && `, ${num(t.dead)} failed`}
            {t.finished_after_ms !== null && ` in ${num(t.finished_after_ms)} ms`}
          </li>
        ))}
      </ul>
    </>
  );
}
