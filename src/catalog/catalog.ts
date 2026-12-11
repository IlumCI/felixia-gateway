import type { DiscoveredModel } from '../backends/adapter.js';

export interface Replica {
  backend: string;
  /** Native model id on that backend. */
  modelId: string;
  capabilities: Set<string>;
  contextLength?: number;
  lastSeen: number;
}

export interface CatalogEntry {
  /** Canonical model id exposed to clients. */
  id: string;
  replicas: Map<string, Replica>;
}

/**
 * Normalizes backend-native model ids into a canonical name:
 * strips directory components (llama.cpp sometimes reports a file path),
 * a `.gguf` extension and the Ollama `:latest` tag.
 */
export function canonicalizeModelId(id: string): string {
  let out = id.trim();
  const slash = Math.max(out.lastIndexOf('/'), out.lastIndexOf('\\'));
  if (slash >= 0) out = out.slice(slash + 1);
  if (out.toLowerCase().endsWith('.gguf')) out = out.slice(0, -'.gguf'.length);
  if (out.endsWith(':latest')) out = out.slice(0, -':latest'.length);
  return out;
}

export class Catalog {
  private readonly models = new Map<string, CatalogEntry>();
  private readonly aliases = new Map<string, string>();

  /**
   * Replace everything this backend contributed with its latest probe result.
   * Models that disappeared from a healthy backend are removed; other
   * backends' replicas of the same canonical model are untouched.
   */
  reconcile(backend: string, models: DiscoveredModel[], now: number = Date.now()): void {
    const seen = new Set<string>();
    for (const discovered of models) {
      const canonical = canonicalizeModelId(discovered.modelId);
      if (!canonical) continue;
      let entry = this.models.get(canonical);
      if (!entry) {
        entry = { id: canonical, replicas: new Map() };
        this.models.set(canonical, entry);
      }
      entry.replicas.set(backend, {
        backend,
        modelId: discovered.modelId,
        capabilities: new Set(discovered.capabilities),
        contextLength: discovered.contextLength,
        lastSeen: now,
      });
      seen.add(canonical);
      if (discovered.modelId !== canonical && !this.aliases.has(discovered.modelId)) {
        this.aliases.set(discovered.modelId, canonical);
      }
    }
    for (const [id, entry] of this.models) {
      const replica = entry.replicas.get(backend);
      if (replica && !seen.has(id)) {
        entry.replicas.delete(backend);
        if (entry.replicas.size === 0) this.models.delete(id);
      }
    }
  }

  /** Restore a snapshot without touching backend health. */
  hydrate(models: Array<Omit<Replica, 'capabilities'> & { capabilities: string[] }>): void {
    for (const persisted of models) {
      const canonical = canonicalizeModelId(persisted.modelId);
      if (!canonical) continue;
      let entry = this.models.get(canonical);
      if (!entry) {
        entry = { id: canonical, replicas: new Map() };
        this.models.set(canonical, entry);
      }
      entry.replicas.set(persisted.backend, {
        backend: persisted.backend,
        modelId: persisted.modelId,
        capabilities: new Set(persisted.capabilities),
        contextLength: persisted.contextLength,
        lastSeen: persisted.lastSeen,
      });
      if (persisted.modelId !== canonical && !this.aliases.has(persisted.modelId)) {
        this.aliases.set(persisted.modelId, canonical);
      }
    }
  }

  removeBackend(backend: string): void {
    for (const [id, entry] of this.models) {
      entry.replicas.delete(backend);
      if (entry.replicas.size === 0) this.models.delete(id);
    }
  }

  setAlias(alias: string, target: string): void {
    this.aliases.set(alias, target);
  }

  deleteAlias(alias: string): boolean {
    return this.aliases.delete(alias);
  }

  resolve(name: string): CatalogEntry | undefined {
    const direct = this.models.get(name);
    if (direct) return direct;
    const canonical = this.aliases.get(name);
    return canonical ? this.models.get(canonical) : undefined;
  }

  list(): CatalogEntry[] {
    return [...this.models.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  aliasEntries(): Record<string, string> {
    return Object.fromEntries([...this.aliases.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  snapshot(): Array<{
    backend: string;
    modelId: string;
    canonical: string;
    capabilities: string[];
    contextLength?: number;
    lastSeen: number;
  }> {
    const out: Array<{
      backend: string;
      modelId: string;
      canonical: string;
      capabilities: string[];
      contextLength?: number;
      lastSeen: number;
    }> = [];
    for (const entry of this.models.values()) {
      for (const replica of entry.replicas.values()) {
        out.push({
          backend: replica.backend,
          modelId: replica.modelId,
          canonical: entry.id,
          capabilities: [...replica.capabilities],
          contextLength: replica.contextLength,
          lastSeen: replica.lastSeen,
        });
      }
    }
    return out;
  }
}
