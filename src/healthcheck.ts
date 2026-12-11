import type { BackendRegistry } from './backends/registry.js';
import type { FelixiaConfig } from './config.js';
import { errorMessage } from './backends/adapter.js';
import type { Metrics } from './metrics.js';
import { Semaphore } from './semaphore.js';
import type { LogLike } from './store/snapshotter.js';

/**
 * Slower, heavier sibling of the discovery poller: runs a real tiny
 * generation against a random local model (and optionally a cloud model) on
 * backends that support it, on its own jittered interval.
 *
 * Results are informational: they are stored on the backend runtime and
 * exported as metrics, but a single broken model does not flip the backend's
 * routing health.
 */
export class FunctionalChecker {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly semaphore: Semaphore;
  private stopped = true;

  constructor(
    private readonly deps: {
      registry: BackendRegistry;
      config: FelixiaConfig;
      log: LogLike;
      metrics: Metrics;
    },
  ) {
    this.semaphore = new Semaphore(deps.config.polling.concurrency);
  }

  private get options() {
    return this.deps.config.health.functional;
  }

  start(): void {
    this.stopped = false;
    if (!this.options.enabled) return;
    for (const backend of this.deps.registry.list()) {
      if (backend.config.enabled) this.schedule(backend.name, this.nextDelay(true));
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  schedule(name: string, delay: number): void {
    if (this.stopped || !this.options.enabled) return;
    const existing = this.timers.get(name);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(name);
      void this.runNow(name).finally(() => {
        if (this.deps.registry.get(name)) this.schedule(name, this.nextDelay());
      });
    }, delay);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  private nextDelay(initial = false): number {
    const { intervalMs } = this.options;
    const { jitter } = this.deps.config.polling;
    const factor = 1 + (Math.random() * 2 - 1) * jitter;
    const spread = initial ? Math.random() : 1;
    return Math.max(1_000, Math.round(intervalMs * factor * spread));
  }

  /** Run the deep check right now (used by the admin API too). */
  async runNow(name: string): Promise<void> {
    const backend = this.deps.registry.get(name);
    if (!backend || !backend.config.enabled) return;
    if (!backend.health.healthy) return;
    if (!backend.adapter.functionalProbe) return;
    if (backend.functional?.running) return;

    backend.functional = { ...backend.functional, running: true, results: backend.functional?.results ?? [] };
    await this.semaphore.acquire();
    try {
      const controller = new AbortController();
      const results = await backend.adapter.functionalProbe(controller.signal, {
        prompt: this.options.prompt,
        numPredict: this.options.numPredict,
        cloud: this.options.cloud,
        timeoutMs: this.options.timeoutMs,
        keepAlive: this.options.keepAlive,
      });
      const current = this.deps.registry.get(name);
      if (!current) return;
      current.functional = { lastRunAt: Date.now(), running: false, results };
      for (const result of results) {
        if (!result.ok && result.kind === 'local') {
          this.deps.log.warn(
            { backend: name, model: result.modelId, error: result.error },
            'functional health check failed to generate',
          );
        }
      }
    } catch (err) {
      const current = this.deps.registry.get(name);
      if (current) {
        current.functional = {
          lastRunAt: Date.now(),
          running: false,
          results: [
            { kind: 'local', modelId: '', ok: false, latencyMs: 0, error: errorMessage(err) },
          ],
        };
      }
    } finally {
      this.semaphore.release();
    }
  }
}
