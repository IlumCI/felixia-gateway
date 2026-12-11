import { describe, expect, it } from 'vitest';
import type { Dispatcher } from 'undici';
import type { BackendAdapter } from '../src/backends/adapter.js';
import type { BackendRuntime } from '../src/backends/registry.js';
import type { CatalogEntry, Replica } from '../src/catalog/catalog.js';
import { CircuitBreaker } from '../src/routing/breaker.js';
import { Scheduler } from '../src/routing/scheduler.js';

function fakeBackend(
  name: string,
  options: Partial<{
    healthy: boolean;
    enabled: boolean;
    pending: number;
    loaded: string[];
    breaker: CircuitBreaker;
  }> = {},
): BackendRuntime {
  return {
    name,
    config: { name, type: 'openai', url: 'http://example.invalid', enabled: options.enabled ?? true },
    adapter: {} as BackendAdapter,
    breaker: options.breaker ?? new CircuitBreaker(3, 30_000),
    health: { healthy: options.healthy ?? true, load: { loadedModels: options.loaded ?? [] } },
    pending: options.pending ?? 0,
    dispatcher: {} as Dispatcher,
  };
}

function entryFor(modelId: string, backends: BackendRuntime[]): CatalogEntry {
  const replicas = new Map<string, Replica>();
  for (const backend of backends) {
    replicas.set(backend.name, {
      backend: backend.name,
      modelId,
      capabilities: new Set(['chat']),
      lastSeen: Date.now(),
    });
  }
  return { id: modelId, replicas };
}

function candidates(entry: CatalogEntry, backends: BackendRuntime[]) {
  const byName = new Map(backends.map((backend) => [backend.name, backend]));
  return [...entry.replicas.values()].flatMap((replica) => {
    const backend = byName.get(replica.backend);
    return backend ? [{ replica, backend }] : [];
  });
}

describe('Scheduler', () => {
  it('prefers a warm backend over a cold one', () => {
    const scheduler = new Scheduler();
    const warm = fakeBackend('warm', { loaded: ['m'], pending: 5 });
    const cold = fakeBackend('cold', { pending: 0 });
    const entry = entryFor('m', [warm, cold]);
    expect(scheduler.pick(entry, candidates(entry, [warm, cold]))?.backend.name).toBe('warm');
  });

  it('prefers the backend with the fewest in-flight requests', () => {
    const scheduler = new Scheduler();
    const busy = fakeBackend('busy', { pending: 4 });
    const idle = fakeBackend('idle', { pending: 1 });
    const entry = entryFor('m', [busy, idle]);
    expect(scheduler.pick(entry, candidates(entry, [busy, idle]))?.backend.name).toBe('idle');
  });

  it('skips unhealthy, disabled and breaker-open backends', () => {
    const scheduler = new Scheduler();
    const openBreaker = new CircuitBreaker(1, 60_000);
    openBreaker.failure();
    const unhealthy = fakeBackend('unhealthy', { healthy: false });
    const disabled = fakeBackend('disabled', { enabled: false });
    const open = fakeBackend('open', { breaker: openBreaker });
    const good = fakeBackend('good');
    const all = [unhealthy, disabled, open, good];
    const entry = entryFor('m', all);
    expect(scheduler.pick(entry, candidates(entry, all))?.backend.name).toBe('good');
  });

  it('returns undefined when nothing is available', () => {
    const scheduler = new Scheduler();
    const unhealthy = fakeBackend('unhealthy', { healthy: false });
    const entry = entryFor('m', [unhealthy]);
    expect(scheduler.pick(entry, candidates(entry, [unhealthy]))).toBeUndefined();
  });

  it('round-robins inside a tie group', () => {
    const scheduler = new Scheduler();
    const a = fakeBackend('a');
    const b = fakeBackend('b');
    const entry = entryFor('m', [a, b]);
    const picks = [0, 1, 2, 3].map(
      () => scheduler.pick(entry, candidates(entry, [a, b]))?.backend.name,
    );
    expect(picks).toEqual(['a', 'b', 'a', 'b']);
  });
});
