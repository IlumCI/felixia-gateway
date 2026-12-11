import type { BackendRegistry } from './backends/registry.js';
import type { Catalog } from './catalog/catalog.js';

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labels(values: Record<string, string | number>): string {
  const entries = Object.entries(values);
  if (entries.length === 0) return '';
  return `{${entries.map(([key, value]) => `${key}="${escapeLabel(String(value))}"`).join(',')}}`;
}

/** Minimal Prometheus text exposition: counters plus gauges from live state. */
export class Metrics {
  private readonly counters = new Map<string, number>();

  increment(name: string, labelValues: Record<string, string | number> = {}, value = 1): void {
    const key = `${name}${labels(labelValues)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + value);
  }

  render(registry: BackendRegistry, catalog: Catalog): string {
    const lines: string[] = [];

    lines.push('# HELP felixia_backend_up 1 when the last probe of the backend succeeded');
    lines.push('# TYPE felixia_backend_up gauge');
    for (const backend of registry.list()) {
      lines.push(`felixia_backend_up${labels({ backend: backend.name })} ${backend.health.healthy ? 1 : 0}`);
    }

    lines.push('# HELP felixia_backend_pending In-flight requests assigned to the backend');
    lines.push('# TYPE felixia_backend_pending gauge');
    for (const backend of registry.list()) {
      lines.push(`felixia_backend_pending${labels({ backend: backend.name })} ${backend.pending}`);
    }

    lines.push('# HELP felixia_backend_breaker_open 1 when the circuit breaker is rejecting traffic');
    lines.push('# TYPE felixia_backend_breaker_open gauge');
    for (const backend of registry.list()) {
      const state = backend.breaker.state();
      lines.push(`felixia_backend_breaker_open${labels({ backend: backend.name })} ${state === 'open' ? 1 : 0}`);
    }

    lines.push('# HELP felixia_models Number of canonical models in the catalog');
    lines.push('# TYPE felixia_models gauge');
    lines.push(`felixia_models ${catalog.list().length}`);

    lines.push('# HELP felixia_model_replicas Backends serving a model');
    lines.push('# TYPE felixia_model_replicas gauge');
    for (const entry of catalog.list()) {
      lines.push(`felixia_model_replicas${labels({ model: entry.id })} ${entry.replicas.size}`);
    }

    lines.push('# HELP felixia_functional_check_ok 1 when the last deep generation check succeeded');
    lines.push('# TYPE felixia_functional_check_ok gauge');
    for (const backend of registry.list()) {
      for (const result of backend.functional?.results ?? []) {
        lines.push(
          `felixia_functional_check_ok${labels({ backend: backend.name, kind: result.kind })} ${result.ok ? 1 : 0}`,
        );
      }
    }

    lines.push('# HELP felixia_functional_check_latency_ms Latency of the last deep generation check');
    lines.push('# TYPE felixia_functional_check_latency_ms gauge');
    for (const backend of registry.list()) {
      for (const result of backend.functional?.results ?? []) {
        lines.push(
          `felixia_functional_check_latency_ms${labels({ backend: backend.name, kind: result.kind })} ${result.latencyMs}`,
        );
      }
    }

    lines.push('# HELP felixia_requests_total Routed requests by backend and outcome');
    lines.push('# TYPE felixia_requests_total counter');
    for (const [key, value] of [...this.counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${key} ${value}`);
    }

    return `${lines.join('\n')}\n`;
  }
}
