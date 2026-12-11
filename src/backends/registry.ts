import type { Dispatcher } from 'undici';
import type { BackendConfig } from '../config.js';
import type { BackendAdapter, BackendLoad, FunctionalState } from '../backends/adapter.js';
import { createAdapter } from '../backends/factory.js';
import { DispatcherPool } from '../dispatchers.js';
import { CircuitBreaker } from '../routing/breaker.js';

export interface BackendHealth {
  healthy: boolean;
  lastProbeAt?: number;
  latencyMs?: number;
  error?: string;
  load?: BackendLoad;
}

export interface BackendRuntime {
  readonly name: string;
  config: BackendConfig;
  adapter: BackendAdapter;
  breaker: CircuitBreaker;
  health: BackendHealth;
  /** In-flight requests assigned to this backend. */
  pending: number;
  /** Shared egress dispatcher (direct, or via the configured proxy). */
  dispatcher: Dispatcher;
  /** Latest deep functional check (real generation), when enabled. */
  functional?: FunctionalState;
}

export interface RegistryOptions {
  connectTimeoutMs: number;
  breakerFailures: number;
  breakerCooldownMs: number;
  proxyUrl?: string;
  noProxy?: readonly string[];
}

export class BackendRegistry {
  private readonly backends = new Map<string, BackendRuntime>();
  private readonly dispatchers: DispatcherPool;

  constructor(private readonly options: RegistryOptions) {
    this.dispatchers = new DispatcherPool({
      connectTimeoutMs: options.connectTimeoutMs,
      proxyUrl: options.proxyUrl,
      noProxy: options.noProxy,
    });
  }

  add(config: BackendConfig): BackendRuntime {
    if (this.backends.has(config.name)) {
      throw new Error(`backend already exists: ${config.name}`);
    }
    const hostname = new URL(config.url).hostname;
    const dispatcher = this.dispatchers.get(hostname, config.proxy);
    const runtime: BackendRuntime = {
      name: config.name,
      config,
      adapter: createAdapter(config, dispatcher),
      breaker: new CircuitBreaker(this.options.breakerFailures, this.options.breakerCooldownMs),
      health: { healthy: false },
      pending: 0,
      dispatcher,
    };
    this.backends.set(config.name, runtime);
    return runtime;
  }

  update(name: string, patch: Partial<Omit<BackendConfig, 'name'>>): BackendRuntime {
    const existing = this.backends.get(name);
    if (!existing) throw new Error(`unknown backend: ${name}`);
    const next: BackendConfig = { ...existing.config, ...patch, name };
    this.remove(name);
    return this.add(next);
  }

  remove(name: string): boolean {
    return this.backends.delete(name);
  }

  get(name: string): BackendRuntime | undefined {
    return this.backends.get(name);
  }

  list(): BackendRuntime[] {
    return [...this.backends.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  setHealth(name: string, health: BackendHealth): void {
    const runtime = this.backends.get(name);
    if (runtime) runtime.health = health;
  }

  async closeAll(): Promise<void> {
    await this.dispatchers.closeAll();
    this.backends.clear();
  }
}
