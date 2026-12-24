/**
 * Writes a payout CSV with duplicates, stale timestamps and malformed rows, plus a
 * `<out>.expected.json` file with the counts PulsePay must report after ingesting it.
 *
 *   npm run generate-csv -- --rows 500000 --out payouts.csv --seed 1
 *
 * The same seed gives the same external_refs. Use a new seed for a batch of new payouts.
 */
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { FROZEN_RECIPIENT_ID, RECIPIENT_COUNT, recipientId } from '../src/db/seed';

const { values } = parseArgs({
  options: {
    rows: { type: 'string', default: '500000' },
    out: { type: 'string', default: 'payouts.csv' },
    seed: { type: 'string', default: '1' },
  },
});

function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function main(): Promise<void> {
  const rows = Number(values.rows);
  const random = randomFrom(Number(values.seed));
  const pick = (n: number) => Math.floor(random() * n);
  const base = Date.UTC(2026, 0, 1);
  const malformed: ((ref: string) => string)[] = [
    (ref) => `${ref},not-a-uuid,100,2026-01-01T00:00:00Z`,
    (ref) => `${ref},${recipientId(1)},-100,2026-01-01T00:00:00Z`,
    (ref) => `${ref},${recipientId(1)},12.50,2026-01-01T00:00:00Z`,
    (ref) => `${ref},${recipientId(1)},100,not-a-date`,
    (ref) => `${ref},${recipientId(1)}`,
    () => `,${recipientId(1)},100,2026-01-01T00:00:00Z`,
    (ref) => `${ref},99999999-0000-4000-8000-000000000000,100,2026-01-01T00:00:00Z`,
  ];

  const latest: { at: number; frozen: boolean; amount: number }[] = [];
  const expected = { total_rows: rows, rows_accepted: 0, rows_invalid: 0, rows_stale: 0 };
  const out = createWriteStream(values.out);
  out.write('external_ref,recipient_account_id,amount_cents,updated_at\n');

  const ref = (i: number) => `PO-${values.seed}-${String(i).padStart(7, '0')}`;
  for (let i = 0; i < rows; i++) {
    const kind = random();
    let line: string;
    if (kind < 0.01) {
      line = malformed[pick(malformed.length)]!(`BAD-${i}`);
      expected.rows_invalid++;
    } else if (kind < 0.04 && latest.length > 0) {
      const target = pick(latest.length);
      const stale = kind >= 0.03;
      const at = latest[target]!.at + (stale ? -1_000 * pick(3) : 60_000);
      line = payoutLine(target, at, !stale);
      expected[stale ? 'rows_stale' : 'rows_accepted']++;
    } else {
      line = payoutLine(latest.length, base + pick(86_400) * 1_000, true);
      expected.rows_accepted++;
    }
    if (!out.write(`${line}\n`)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');

  function payoutLine(index: number, at: number, accepted: boolean): string {
    const recipient = random() < 0.002 ? FROZEN_RECIPIENT_ID : recipientId(1 + pick(RECIPIENT_COUNT - 1));
    const amount = 100 + pick(4_900);
    if (accepted) latest[index] = { at, amount, frozen: recipient === FROZEN_RECIPIENT_ID };
    return `${ref(index)},${recipient},${amount},${new Date(at).toISOString()}`;
  }

  const settled = latest.filter((p) => !p.frozen);
  const summary = {
    ...expected,
    payouts: latest.length,
    settled_count: settled.length,
    failed_count: latest.length - settled.length,
    settled_cents: settled.reduce((sum, p) => sum + p.amount, 0),
    fee_cents: settled.reduce((sum, p) => sum + Math.floor((p.amount + 50) / 100), 0),
  };
  await writeFile(`${values.out}.expected.json`, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(`Wrote ${values.out}. Expected result on a tenant with enough funds:`, summary);
}

void main();
