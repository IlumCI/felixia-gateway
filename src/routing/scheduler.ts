import type { BackendRuntime } from '../backends/registry.js';
import type { CatalogEntry, Replica } from '../catalog/catalog.js';

export interface RoutableReplica {
  replica: Replica;
  backend: BackendRuntime;
}

export function isWarm(candidate: RoutableReplica): boolean {
  const loaded = candidate.backend.health.load?.loadedModels;
  return loaded?.includes(candidate.replica.modelId) ?? false;
}

/**
 * Picks a replica for one request: warm backends first, then least in-flight
 * requests, rotating round-robin inside the winning tie group.
 */
export class Scheduler {
  private readonly counters = new Map<string, number>();

  pick(entry: CatalogEntry, candidates: RoutableReplica[]): RoutableReplica | undefined {
    const available = candidates.filter(
      (candidate) =>
        candidate.backend.config.enabled &&
        candidate.backend.health.healthy &&
        candidate.backend.breaker.canAttempt(),
    );
    if (available.length === 0) return undefined;

    const score = (candidate: RoutableReplica): { warm: number; pending: number } => ({
      warm: isWarm(candidate) ? 1 : 0,
      pending: candidate.backend.pending,
    });

    available.sort((a, b) => {
      const sa = score(a);
      const sb = score(b);
      if (sa.warm !== sb.warm) return sb.warm - sa.warm;
      if (sa.pending !== sb.pending) return sa.pending - sb.pending;
      return a.backend.name.localeCompare(b.backend.name);
    });

    const best = score(available[0]!);
    const group = available.filter((candidate) => {
      const s = score(candidate);
      return s.warm === best.warm && s.pending === best.pending;
    });

    const counter = this.counters.get(entry.id) ?? 0;
    this.counters.set(entry.id, counter + 1);
    return group[counter % group.length]!;
  }
}
