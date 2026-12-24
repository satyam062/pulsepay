/**
 * Verifies the running compose stack under load, force-killing workers on the way.
 *
 *   docker compose up --build -d
 *   npm run verify                      # 100,000 rows
 *   npm run verify -- --rows 500000     # the full size
 *
 * Exits with 1 if any check fails. Uses the demo tenants and leaves their data in place.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs, promisify } from 'node:util';
import { ACME, GLOBEX } from '../src/db/seed';

const { values } = parseArgs({
  options: { rows: { type: 'string', default: '100000' }, url: { type: 'string', default: 'http://localhost:3000' } },
});
const exec = promisify(execFile);
const root = join(__dirname, '..');
const compose = async (...args: string[]) => (await exec('docker', ['compose', ...args], { cwd: root })).stdout.trim();
const sql = (query: string) => compose('exec', '-T', 'postgres', 'psql', '-U', 'pulsepay', '-AtF', ' ', '-c', query);

async function http(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(values.url + path, {
    method,
    ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`${method} ${path} returned ${res.status}: ${await res.text()}`);
  return res.json();
}

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === '' ? '' : `  (${typeof detail === 'string' ? detail : JSON.stringify(detail)})`}`);
}
async function until<T>(what: string, probe: () => Promise<T | false>, timeoutMs = 300_000, everyMs = 250): Promise<T> {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(everyMs)) {
    const value = await probe();
    if (value !== false) return value;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** SIGKILL gives the process no chance to clean up. */
async function killAndRestart(service: string): Promise<void> {
  await compose('kill', '-s', 'SIGKILL', service);
  await compose('start', service);
}

const batchState = (id: string) => http('GET', `/payout-batches/${id}`);

async function upload(csvPath: string, key: string): Promise<string> {
  const form = new FormData();
  form.append('file', await openAsBlob(csvPath), 'payouts.csv');
  const res = await fetch(`${values.url}/tenants/${ACME.id}/payout-batches`, { method: 'POST', headers: { 'idempotency-key': key }, body: form });
  if (res.status !== 202) throw new Error(`Upload returned ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

/** Walks pages while rows are being added, then compares them with what the table holds in that range. */
async function checkPagination(batchId: string): Promise<void> {
  await until('ingestion to start', async () => (await batchState(batchId)).rows_processed > 0);
  const ids: number[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 150; page++) {
    const body: any = await http('GET', `/tenants/${ACME.id}/payouts?limit=200${cursor ? `&cursor=${cursor}` : ''}`);
    ids.push(...body.data.map((p: { id: string }) => Number(p.id)));
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  const inTable = Number(
    await sql(`SELECT count(*) FROM payouts WHERE tenant_id = '${ACME.id}' AND id BETWEEN ${ids[ids.length - 1]} AND ${ids[0]}`),
  );
  const ordered = ids.every((id, i) => i === 0 || id < ids[i - 1]!);
  check('paging during ingestion neither skips nor repeats payouts', ordered && inTable === ids.length, `${ids.length} seen, ${inTable} in range`);
}

async function checkDeadLetters(): Promise<void> {
  await http('PUT', `/mock-webhook/${GLOBEX.id}/mode`, { mode: '500' });
  const id = await sql(
    `WITH e AS (INSERT INTO webhook_events (event_id, tenant_id, type, payload)
     VALUES (gen_random_uuid(), '${GLOBEX.id}', 'test.ping', '{"type":"test.ping"}') RETURNING id) SELECT id FROM e`,
  );
  const status = () => sql(`SELECT status FROM webhook_events WHERE id = ${id}`);
  await until('the event to run out of attempts', async () => (await status()) === 'DEAD', 120_000, 1_000);
  const { data } = await http('GET', `/tenants/${GLOBEX.id}/webhooks/failed`);
  const event = data.find((e: { id: string }) => e.id === id);
  await http('PUT', `/mock-webhook/${GLOBEX.id}/mode`, { mode: '200' });
  await http('POST', `/webhooks/${id}/replay`);
  await until('the replay to be delivered', async () => (await status()) === 'DELIVERED', 30_000);
  check('a failing event is stored after 5 attempts and a replay delivers it', event?.attempts === 5 && event.last_status_code === 500);
}

async function checkIsolation(): Promise<void> {
  const burst = await http('POST', '/stress/webhooks'); // Acme on a 10s delay, Globex on 200
  const progress = async () => (await http('GET', `/stress/webhooks/${burst.first_event_id}/${burst.last_event_id}`)).data;
  const [slow, healthy] = await until('the healthy tenant', async () => {
    const data = await progress();
    return data[1].delivered === data[1].total && data;
  }, 30_000, 100);
  check('a healthy tenant gets 100 events within 5s next to a slow one', healthy.finished_after_ms < 5_000 && slow.delivered === 0, `${healthy.finished_after_ms} ms`);

  // Acme's slow endpoint keeps deliveries open for seconds, so a kill can be timed to interrupt some.
  const inFlight = () => sql(`SELECT id, attempts FROM webhook_events WHERE status = 'IN_FLIGHT'`);
  await until('deliveries to be in flight', async () => (await inFlight()) !== '', 60_000, 100);
  await compose('kill', '-s', 'SIGKILL', 'webhook-worker');
  const interrupted = (await inFlight()).split('\n').filter(Boolean);
  await compose('start', 'webhook-worker');
  await until('interrupted deliveries to be taken over', async () => {
    const still = new Set((await inFlight()).split('\n'));
    return !interrupted.some((event) => still.has(event));
  }, 90_000, 1_000);
  check('deliveries interrupted by killing the webhook worker are taken over', interrupted.length > 0, `${interrupted.length} interrupted`);
}

async function main(): Promise<void> {
  const started = Date.now();
  await http('GET', '/healthz');
  const dir = await mkdtemp(join(tmpdir(), 'pulsepay-verify-'));
  const csv = join(dir, 'payouts.csv');
  const seed = String(Date.now() % 2 ** 31);
  await exec('npx', ['tsx', 'scripts/generate-csv.ts', '--rows', values.rows, '--out', csv, '--seed', seed], { cwd: root });
  const expected = JSON.parse(await readFile(`${csv}.expected.json`, 'utf8'));
  const tenantsBefore = (await http('GET', '/tenants')).data;
  const totalBefore = (await http('GET', '/system/balance')).total_cents;
  await http('PUT', `/mock-webhook/${ACME.id}/mode`, { mode: 'delay' });

  try {
    const key = randomUUID();
    const batchId = await upload(csv, key);
    check('retrying an upload with the same key returns the same batch', (await upload(csv, key)) === batchId);

    let peakConnections = 0;
    const phase = (name: string, reached: (b: any) => boolean) =>
      until(name, async () => {
        const batch = await batchState(batchId);
        return reached(batch) && batch;
      }, 300_000, 100);
    const crashes = (async () => {
      const ingesting = await phase('25% ingested', (b) => b.rows_processed >= b.total_rows * 0.25);
      await killAndRestart('payout-worker');
      console.log(`      killed payout-worker during ${ingesting.status} at row ${ingesting.rows_processed}`);
      const settling = await phase('25% settled', (b) => b.settled_count >= expected.settled_count * 0.25);
      await killAndRestart('payout-worker');
      console.log(`      killed payout-worker during ${settling.status} at payout ${settling.settled_count}`);
      check('both kills landed mid-batch', ingesting.status === 'INGESTING' && settling.status === 'SETTLING');
    })();
    let finished = false;
    const transfers = (async () => {
      const results = [];
      while (!finished) {
        results.push(await http('POST', '/stress/transfers'));
        peakConnections = Math.max(peakConnections, Number(await sql(`SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'`)));
        await sleep(500);
      }
      return results;
    })();
    const settled = phase('the batch to finish', (b) => ['COMPLETED', 'FAILED'].includes(b.status)).finally(() => (finished = true));
    const [batch, stress] = await Promise.all([settled, transfers, crashes, checkPagination(batchId), checkDeadLetters()]);

    const counts = Object.fromEntries(
      ['total_rows', 'rows_accepted', 'rows_invalid', 'rows_stale', 'settled_count', 'failed_count'].map((k) => [k, [batch[k], expected[k]]]),
    );
    check('row and payout counts match the generator after two kills', batch.status === 'COMPLETED' && Object.values(counts).every(([a, b]) => a === b), counts);
    const seconds = (from: string, to: string) => (Date.parse(batch[to]) - Date.parse(batch[from])) / 1000;
    console.log(`      ingested in ${seconds('started_at', 'ingested_at').toFixed(1)}s, settled in ${seconds('ingested_at', 'finished_at').toFixed(1)}s, including restarts and transfers`);

    const wallet = (tenants: any[]) => BigInt(tenants.find((t) => t.id === ACME.id).balance_cents);
    const debited = wallet(tenantsBefore) - wallet((await http('GET', '/tenants')).data);
    check('the merchant was debited exactly once per payout', debited === BigInt(expected.settled_cents), `${debited} cents`);
    check(`${stress.length * 50} opposing transfers all succeeded meanwhile`, stress.every((s) => s.by_status['201'] === 50 && s.requests === 50));

    const balance = await http('GET', '/system/balance');
    check('total system balance is unchanged and matches the ledger', balance.consistent && balance.total_cents === totalBefore, `${balance.total_cents} cents`);
    const mismatches = await sql(`SELECT count(*) FROM accounts a LEFT JOIN (
      SELECT account_id, sum(amount) AS net FROM (
        SELECT credit_account_id AS account_id, amount_cents AS amount FROM ledger_entries
        UNION ALL SELECT debit_account_id, -amount_cents FROM ledger_entries WHERE debit_account_id IS NOT NULL) x
      GROUP BY account_id) l ON l.account_id = a.id WHERE a.balance_cents <> coalesce(l.net, 0) OR a.balance_cents < 0`);
    check('every account balance equals its ledger entries', mismatches === '0', `${mismatches} mismatches`);
    const events = await sql(`SELECT count(*) FILTER (WHERE n <> 1) FROM (
      SELECT p.id, count(e.id) AS n FROM payouts p LEFT JOIN webhook_events e ON e.payout_id = p.id AND e.payout_version = p.version
      WHERE p.batch_id = '${batchId}' GROUP BY p.id) x`);
    check('every payout has exactly one event for its final state', events === '0', `${events} wrong`);

    await checkIsolation();
    const analytics = await http('POST', '/stress/analytics', { tenant_id: ACME.id });
    check('100 analytics refreshes run at most one query', analytics.by_status['200'] === 100 && analytics.database_queries <= 1, `${analytics.database_queries} queries, p95 ${analytics.p95_ms} ms`);
    check('connections stayed within max_connections=25', peakConnections > 0 && peakConnections < 25, `peak ${peakConnections}`);
    const containers = (await compose('ps', '-q')).split('\n');
    const { stdout } = await exec('docker', ['inspect', '-f', '{{.Name}} {{.State.OOMKilled}} {{.RestartCount}}', ...containers]);
    const unhealthy = stdout.trim().split('\n').filter((line) => !line.endsWith(' false 0'));
    check('no container ran out of memory or restarted by itself', unhealthy.length === 0, unhealthy.join(', '));
  } finally {
    for (const tenant of [ACME, GLOBEX]) await http('PUT', `/mock-webhook/${tenant.id}/mode`, { mode: '200' }).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
  console.log(`\n${failures === 0 ? 'All checks passed' : `${failures} check(s) failed`} in ${Math.round((Date.now() - started) / 1000)}s`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(`FAIL  ${err.message}`);
  process.exitCode = 1;
});
