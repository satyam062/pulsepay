import { useCallback, useEffect, useRef, useState } from 'react';

export interface Tenant { id: string; name: string; balance_cents: string }
export interface Balance { total_cents: string; expected_cents: string; escrow_cents: string; consistent: boolean }
export interface Batch {
  id: string; status: string; total_rows: number; rows_processed: number; rows_accepted: number; rows_invalid: number;
  rows_stale: number; settled_count: number; failed_count: number; rows_per_second: number; last_error: string | null; created_at: string;
}
export interface Payout {
  id: string; external_ref: string; recipient_account_id: string; amount_cents: string; fee_cents: string;
  status: string; failure_reason: string | null; created_at: string;
}
export interface Analytics {
  total_volume_cents: string; settled_count: number; failed_count: number; failure_rate: number; generated_at: string;
  top_recipients: { recipient_account_id: string; name: string; volume_cents: string; payouts: number }[];
}
export type Mode = '200' | '500' | 'delay';
export interface WebhookStats { pending: number; delivered: number; dead: number; count_cap: number; p50_ms: number | null; p95_ms: number | null; mode: Mode }
export interface FailedEvent { id: string; type: string; attempts: number; last_status_code: number | null; last_error: string; last_latency_ms: number; created_at: string }

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error?.message ?? `Request failed with status ${res.status}`);
  return body as T;
}
export const send = <T>(method: 'POST' | 'PUT', url: string, body?: unknown): Promise<T> =>
  api<T>(url, body === undefined ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** Loads `url`, then again every `everyMs`. A new request starts only after the previous one ends. */
export function usePolling<T>(url: string, everyMs: number | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = useRef(url);
  current.current = url;
  const refresh = useCallback(async () => {
    try {
      const next = await api<T>(url);
      if (current.current !== url) return; // the tenant changed while this was loading
      setData(next);
      setError(null);
    } catch (err) {
      if (current.current === url) setError((err as Error).message);
    }
  }, [url]);
  useEffect(() => setData(null), [url]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = async () => {
      await refresh();
      if (!stopped && everyMs !== null) timer = setTimeout(tick, everyMs);
    };
    void tick();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh, everyMs]);
  return { data, error, refresh };
}

export const money = (cents: string): string => {
  const digits = cents.padStart(3, '0');
  return `$${BigInt(digits.slice(0, -2)).toLocaleString('en-US')}.${digits.slice(-2)}`;
};
export const num = (n: number): string => n.toLocaleString('en-US');
