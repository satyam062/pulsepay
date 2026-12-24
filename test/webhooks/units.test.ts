import { expect, test } from 'vitest';
import { Circuit } from '../../src/webhooks/circuit';
import { sign, verify } from '../../src/webhooks/sign';

test('a signature covers the body and the timestamp', () => {
  const now = 1_800_000_000;
  const signature = sign('secret', now, '{"a":1}');
  expect(verify('secret', { signature, timestamp: String(now) }, '{"a":1}', now)).toBe(true);
  expect(verify('secret', { signature, timestamp: String(now) }, '{"a":2}', now)).toBe(false);
  expect(verify('other', { signature, timestamp: String(now) }, '{"a":1}', now)).toBe(false);
  expect(verify('secret', { signature, timestamp: String(now + 1) }, '{"a":1}', now)).toBe(false);
  expect(verify('secret', { signature, timestamp: String(now) }, '{"a":1}', now + 301)).toBe(false); // replayed capture
  expect(verify('secret', { signature: 'zz', timestamp: 'x' }, '{"a":1}', now)).toBe(false);
});

test('the circuit opens after 5 failures in a row, probes, then closes on success', () => {
  const circuit = new Circuit();
  for (let i = 0; i < 4; i++) circuit.record(false, 0);
  circuit.record(true, 0);
  for (let i = 0; i < 4; i++) circuit.record(false, 0);
  expect(circuit.allowance(0)).toBe(20);
  circuit.record(false, 0);
  expect(circuit.allowance(4_999)).toBe(0);
  expect(circuit.allowance(5_000)).toBe(5);
  circuit.record(false, 5_000);
  expect(circuit.allowance(9_999)).toBe(0);
  expect(circuit.allowance(10_000)).toBe(5);
  circuit.record(true, 10_000);
  expect(circuit.allowance(10_000)).toBe(20);
});
