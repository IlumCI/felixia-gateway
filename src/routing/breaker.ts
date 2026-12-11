export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * Per-backend circuit breaker. Opens after `threshold` consecutive failures,
 * waits `cooldownMs`, then allows a single half-open probe.
 */
export class CircuitBreaker {
  private failures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;

  constructor(
    private readonly threshold: number = 3,
    private readonly cooldownMs: number = 30_000,
  ) {}

  state(now: number = Date.now()): BreakerState {
    if (this.openedAt === null) return 'closed';
    return now - this.openedAt >= this.cooldownMs ? 'half-open' : 'open';
  }

  canAttempt(now: number = Date.now()): boolean {
    const state = this.state(now);
    if (state === 'closed') return true;
    if (state === 'open') return false;
    return !this.probeInFlight;
  }

  /** Reserve an attempt. Returns false when the breaker refuses traffic. */
  acquire(now: number = Date.now()): boolean {
    if (!this.canAttempt(now)) return false;
    if (this.state(now) === 'half-open') this.probeInFlight = true;
    return true;
  }

  success(): void {
    this.failures = 0;
    this.openedAt = null;
    this.probeInFlight = false;
  }

  failure(now: number = Date.now()): void {
    this.failures += 1;
    this.probeInFlight = false;
    if (this.state(now) !== 'closed' || this.failures >= this.threshold) {
      this.openedAt = now;
    }
  }

  get consecutiveFailures(): number {
    return this.failures;
  }
}
