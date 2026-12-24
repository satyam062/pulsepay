import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { money, usePolling, type Balance, type Tenant } from './api';
import { Batches } from './Batches';
import { AnalyticsPanel, Payouts } from './Payouts';
import { Stress } from './Stress';
import './style.css';
import { Webhooks } from './Webhooks';

function App() {
  const tenants = usePolling<{ data: Tenant[] }>('/tenants', 2_000);
  const balance = usePolling<Balance>('/system/balance', 2_000);
  const [selected, setSelected] = useState<string | null>(null);
  const list = tenants.data?.data;
  if (!list) return <main>{tenants.error ? <p className="error" role="alert">{tenants.error}</p> : <p>Loading…</p>}</main>;
  const tenant = list.find((t) => t.id === selected) ?? list[0]!;
  return (
    <main>
      <header>
        <h1>PulsePay operations</h1>
        <label>
          Tenant{' '}
          <select value={tenant.id} onChange={(e) => setSelected(e.target.value)}>
            {list.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </label>
      </header>
      {(balance.error ?? tenants.error) && <p className="error" role="alert">Live data is not updating: {balance.error ?? tenants.error}</p>}
      <dl>
        <div>
          <dt>Total System Balance</dt>
          <dd>{balance.data ? money(balance.data.total_cents) : '…'}</dd>
          {balance.data && (balance.data.consistent
            ? <small className="good">Matches the ledger</small>
            : <small className="error">Expected {money(balance.data.expected_cents)}</small>)}
        </div>
        <div><dt>{tenant.name} wallet</dt><dd>{money(tenant.balance_cents)}</dd></div>
        <div><dt>Fee escrow</dt><dd>{balance.data ? money(balance.data.escrow_cents) : '…'}</dd></div>
      </dl>
      <Batches key={`b${tenant.id}`} tenantId={tenant.id} />
      <Payouts key={`p${tenant.id}`} tenantId={tenant.id} />
      <AnalyticsPanel tenantId={tenant.id} />
      <Webhooks tenants={list} tenantId={tenant.id} />
      <Stress tenantId={tenant.id} onDone={() => void balance.refresh()} />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
