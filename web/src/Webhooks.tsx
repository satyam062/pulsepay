import { useState } from 'react';
import { num, send, usePolling, type FailedEvent, type Mode, type Tenant, type WebhookStats } from './api';

const MODES: { mode: Mode; label: string }[] = [
  { mode: '200', label: '200 OK' },
  { mode: '500', label: '500 Error' },
  { mode: 'delay', label: '10s Delay' },
];

export function Webhooks({ tenants, tenantId }: { tenants: Tenant[]; tenantId: string }) {
  return (
    <section>
      <h2>Webhooks</h2>
      <div className="scroll">
        <table>
          <thead><tr><th>Tenant</th><th>Mock endpoint</th><th>Pending</th><th>Delivered</th><th>Failed</th><th>Latency p50</th><th>Latency p95</th></tr></thead>
          <tbody>{tenants.map((t) => <TenantRow key={t.id} tenant={t} />)}</tbody>
        </table>
      </div>
      <p className="muted">Deliveries time out after 5 seconds, so the 10s delay counts as a failure and is retried. Latency covers the last 200 deliveries.</p>
      <FailedEvents tenantId={tenantId} name={tenants.find((t) => t.id === tenantId)!.name} />
    </section>
  );
}

function TenantRow({ tenant }: { tenant: Tenant }) {
  const { data, error, refresh } = usePolling<WebhookStats>(`/tenants/${tenant.id}/webhooks/stats`, 2_000);
  const [failure, setFailure] = useState<string | null>(null);
  const setMode = async (mode: Mode) => {
    setFailure(null);
    await send('PUT', `/mock-webhook/${tenant.id}/mode`, { mode }).catch((err: Error) => setFailure(err.message));
    await refresh();
  };
  const count = (n: number) => (data && n >= data.count_cap ? `${num(n)}+` : num(n));
  const ms = (n: number | null) => (n === null ? 'n/a' : `${num(n)} ms`);
  return (
    <tr>
      <td>{tenant.name}</td>
      <td>
        <div className="segmented" role="group" aria-label={`${tenant.name} mock endpoint`}>
          {MODES.map(({ mode, label }) => (
            <button key={mode} aria-pressed={data?.mode === mode} onClick={() => void setMode(mode)}>{label}</button>
          ))}
        </div>
        {(failure ?? error) && <div className="error" role="alert">{failure ?? error}</div>}
      </td>
      {data ? (
        <><td>{count(data.pending)}</td><td>{count(data.delivered)}</td><td>{count(data.dead)}</td><td>{ms(data.p50_ms)}</td><td>{ms(data.p95_ms)}</td></>
      ) : <td colSpan={5} />}
    </tr>
  );
}

function FailedEvents({ tenantId, name }: { tenantId: string; name: string }) {
  const { data, error, refresh } = usePolling<{ data: FailedEvent[] }>(`/tenants/${tenantId}/webhooks/failed`, 3_000);
  const [failure, setFailure] = useState<string | null>(null);
  const replay = async (id: string) => {
    setFailure(null);
    await send('POST', `/webhooks/${id}/replay`).catch((err: Error) => setFailure(err.message));
    await refresh();
  };
  return (
    <>
      <h3>Failed events for {name}</h3>
      {(failure ?? error) && <p className="error" role="alert">{failure ?? error}</p>}
      {data?.data.length === 0 && <p className="muted">No failed events.</p>}
      {data && data.data.length > 0 && (
        <div className="scroll short">
          <table>
            <thead><tr><th>Event</th><th>Type</th><th>Attempts</th><th>Last error</th><th>Latency</th><th /></tr></thead>
            <tbody>
              {data.data.map((e) => (
                <tr key={e.id}>
                  <td>{e.id}</td><td>{e.type}</td><td>{e.attempts}</td><td>{e.last_error}</td><td>{num(e.last_latency_ms)} ms</td>
                  <td><button onClick={() => void replay(e.id)}>Replay</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
