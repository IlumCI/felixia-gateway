import type { BackendRegistry } from './backends/registry.js';
import type { ProbeResult } from './backends/adapter.js';
import type { Catalog } from './catalog/catalog.js';
import type { FelixiaConfig } from './config.js';
import { errorMessage } from './backends/adapter.js';
import { Semaphore } from './semaphore.js';
import type { LogLike } from './store/snapshotter.js';

export interface PollerDeps {
  registry: BackendRegistry;
  catalog: Catalog;
  config: FelixiaConfig;
  log: LogLike;
  onCatalogChange: () => void;
}

/**
 * Probes backends on jittered intervals, with bounded concurrency so hundreds
 * of backends never stampede. Healthy probes reconcile the catalog; unhealthy
 * ones feed the circuit breaker and keep the last known catalog state.
 */
export class Poller {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly semaphore: Semaphore;
  private stopped = true;

  constructor(private readonly deps: PollerDeps) {
    this.semaphore = new Semaphore(deps.config.polling.concurrency);
  }

  start(): void {
    this.stopped = false;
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
    if (this.stopped) return;
    const existing = this.timers.get(name);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(name);
      void this.runProbe(name).finally(() => {
        // Do not resurrect the probe loop for a backend removed at runtime.
        if (this.deps.registry.get(name)) this.schedule(name, this.nextDelay());
      });
    }, delay);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  /** Probe right now, without disturbing the regular schedule. */
  probeNow(name: string): Promise<ProbeResult | undefined> {
    return this.runProbe(name);
  }

  private nextDelay(initial = false): number {
    const { intervalMs, jitter } = this.deps.config.polling;
    const factor = 1 + (Math.random() * 2 - 1) * jitter;
    const spread = initial ? Math.random() : 1;
    return Math.max(250, Math.round(intervalMs * factor * spread));
  }

  private async runProbe(name: string): Promise<ProbeResult | undefined> {
    const backend = this.deps.registry.get(name);
    if (!backend || !backend.config.enabled) return undefined;
    await this.semaphore.acquire();
    try {
      const signal = AbortSignal.timeout(this.deps.config.polling.timeoutMs);
      const result = await backend.adapter.probe(signal);
      const current = this.deps.registry.get(name);
      if (!current) return result;
      if (result.healthy) {
        current.breaker.success();
        this.deps.catalog.reconcile(name, result.models, Date.now());
        this.deps.onCatalogChange();
      } else {
        current.breaker.failure();
      }
      current.health = {
        healthy: result.healthy,
        lastProbeAt: Date.now(),
        latencyMs: result.latencyMs,
        error: result.error,
        load: result.load,
      };
      return result;
    } catch (err) {
      const current = this.deps.registry.get(name);
      const message = errorMessage(err);
      if (current) {
        current.breaker.failure();
        current.health = { ...current.health, healthy: false, lastProbeAt: Date.now(), error: message };
      }
      this.deps.log.warn({ backend: name, err }, 'backend probe failed');
      return { healthy: false, models: [], latencyMs: 0, error: message };
    } finally {
      this.semaphore.release();
    }
  }
}
