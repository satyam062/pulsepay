const MAX_IN_FLIGHT = 20;
const FAILURES_TO_OPEN = 5;
const PROBES = 5;

/**
 * Limits how many deliveries one tenant may have in flight. While an endpoint is down, events wait
 * without using up their attempts, and only a few probes go out per cool-down.
 */
export class Circuit {
  private failuresInRow = 0;
  private openUntil: number | null = null;

  constructor(private readonly openMs = 5_000) {}

  allowance(now: number): number {
    if (this.openUntil === null) return MAX_IN_FLIGHT;
    return now < this.openUntil ? 0 : PROBES;
  }

  record(ok: boolean, now: number): void {
    if (ok) {
      this.failuresInRow = 0;
      this.openUntil = null;
      return;
    }
    this.failuresInRow++;
    const probing = this.openUntil !== null && now >= this.openUntil;
    if (probing || (this.openUntil === null && this.failuresInRow >= FAILURES_TO_OPEN)) this.openUntil = now + this.openMs;
  }
}
