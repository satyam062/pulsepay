import { useRef, useState } from 'react';
import { api, num, usePolling, type Batch } from './api';

const active = (b: Batch) => !['COMPLETED', 'FAILED'].includes(b.status);

export function Batches({ tenantId }: { tenantId: string }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [polling, setPolling] = useState(true);
  const { data, error, refresh } = usePolling<{ data: Batch[] }>(`/tenants/${tenantId}/payout-batches`, polling ? 1_000 : 5_000);
  const batches = data?.data ?? [];
  if (data && polling !== batches.some(active)) setPolling(batches.some(active));
  // The key belongs to the chosen file, so pressing Upload again after a network error is a safe retry.
  const pending = useRef<{ file: File; key: string } | null>(null);

  async function upload(form: HTMLFormElement) {
    const file = new FormData(form).get('file') as File;
    if (!file.size) return setMessage('Choose a CSV file first.');
    if (pending.current?.file.name !== file.name || pending.current.file.lastModified !== file.lastModified) {
      pending.current = { file, key: crypto.randomUUID() };
    }
    setBusy(true);
    setMessage(null);
    try {
      const body = new FormData();
      body.append('file', file);
      await api(`/tenants/${tenantId}/payout-batches`, { method: 'POST', headers: { 'idempotency-key': pending.current.key }, body });
      pending.current = null;
      form.reset();
      await refresh();
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>Batch upload</h2>
      <form onSubmit={(e) => { e.preventDefault(); void upload(e.currentTarget); }}>
        <input type="file" name="file" accept=".csv,text/csv" aria-label="Payout CSV" />
        <button disabled={busy}>{busy ? 'Uploading…' : 'Upload'}</button>
      </form>
      {(message ?? error) && <p className="error" role="alert">{message ?? error}</p>}
      {data && batches.length === 0 && <p className="muted">No batches yet.</p>}
      {batches.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr><th>Uploaded</th><th>Status</th><th>Rows processed</th><th>Rows/s</th><th>Accepted</th><th>Invalid</th><th>Stale</th><th>Settled</th><th>Failed</th><th>Errors</th></tr>
            </thead>
            <tbody>
              {batches.slice(0, 5).map((b) => (
                <tr key={b.id}>
                  <td>{new Date(b.created_at).toLocaleTimeString()}</td>
                  <td><Status value={b.status} />{b.last_error && <div className="error">{b.last_error}</div>}</td>
                  <td>
                    <progress max={b.total_rows} value={b.rows_processed} aria-label="Rows processed" />{' '}
                    {num(b.rows_processed)} / {num(b.total_rows)}
                  </td>
                  <td>{num(b.rows_per_second)}</td><td>{num(b.rows_accepted)}</td><td>{num(b.rows_invalid)}</td><td>{num(b.rows_stale)}</td>
                  <td>{num(b.settled_count)}</td><td>{num(b.failed_count)}</td>
                  <td>{b.rows_invalid + b.rows_stale > 0 ? <a href={`/payout-batches/${b.id}/errors.csv`}>Download CSV</a> : 'None'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export const Status = ({ value }: { value: string }) => <span className={`status ${value.toLowerCase()}`}>{value}</span>;
