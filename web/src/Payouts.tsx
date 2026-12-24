import { useState } from 'react';
import { money, num, usePolling, type Analytics, type Payout } from './api';
import { Status } from './Batches';

export function Payouts({ tenantId }: { tenantId: string }) {
  const [status, setStatus] = useState('');
  const [cursors, setCursors] = useState<string[]>([]); // one per page already left behind
  const cursor = cursors[cursors.length - 1];
  const query = new URLSearchParams({ limit: '20', ...(cursor && { cursor }), ...(status && { status }) });
  // Only the first page refreshes itself; deeper pages stay put while you read them.
  const { data, error } = usePolling<{ data: Payout[]; next_cursor: string | null }>(
    `/tenants/${tenantId}/payouts?${query}`,
    cursor ? null : 3_000,
  );
  return (
    <section>
      <h2>Payouts</h2>
      <div className="row">
        <label>
          Status{' '}
          <select value={status} onChange={(e) => { setStatus(e.target.value); setCursors([]); }}>
            <option value="">All</option><option>CREATED</option><option>SETTLED</option><option>FAILED</option>
          </select>
        </label>
        <button disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>Newer</button>
        <button disabled={!data?.next_cursor} onClick={() => setCursors([...cursors, data!.next_cursor!])}>Older</button>
        <span className="muted">Page {num(cursors.length + 1)}</span>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {data?.data.length === 0 && <p className="muted">No payouts match.</p>}
      {data && data.data.length > 0 && (
        <div className="scroll">
          <table>
            <thead><tr><th>ID</th><th>Reference</th><th>Recipient</th><th>Amount</th><th>Fee</th><th>Status</th><th>Reason</th></tr></thead>
            <tbody>
              {data.data.map((p) => (
                <tr key={p.id}>
                  <td>{p.id}</td><td>{p.external_ref}</td><td title={p.recipient_account_id}>…{p.recipient_account_id.slice(-6)}</td>
                  <td>{money(p.amount_cents)}</td><td>{money(p.fee_cents)}</td><td><Status value={p.status} /></td><td>{p.failure_reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AnalyticsPanel({ tenantId }: { tenantId: string }) {
  const { data, error } = usePolling<Analytics>(`/tenants/${tenantId}/analytics`, 5_000);
  return (
    <section>
      <h2>Last 24 hours</h2>
      {error && <p className="error" role="alert">{error}</p>}
      {data && (
        <>
          <dl>
            <div><dt>Settled volume</dt><dd>{money(data.total_volume_cents)}</dd></div>
            <div><dt>Settled</dt><dd>{num(data.settled_count)}</dd></div>
            <div><dt>Failure rate</dt><dd>{(data.failure_rate * 100).toFixed(2)}%</dd></div>
          </dl>
          {data.top_recipients.length > 0 && (
            <table>
              <thead><tr><th>Top recipients</th><th>Volume</th><th>Payouts</th></tr></thead>
              <tbody>
                {data.top_recipients.map((r) => (
                  <tr key={r.recipient_account_id}><td>{r.name}</td><td>{money(r.volume_cents)}</td><td>{num(r.payouts)}</td></tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="muted">As of {new Date(data.generated_at).toLocaleTimeString()}</p>
        </>
      )}
    </section>
  );
}
