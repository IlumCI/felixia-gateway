import { BackendRegistry } from '../backends/registry.js';
import { Catalog } from '../catalog/catalog.js';
import { ConfigSchema, type BackendConfig, type BackendType } from '../config.js';
import { Poller } from '../poller.js';

export interface DetectedBackend {
  name: string;
  type: BackendType;
  url: string;
  models: number;
}

const COMMON_PORTS: Array<{ port: number; type: BackendType }> = [
  { port: 11434, type: 'ollama' },
  { port: 8080, type: 'llama.cpp' },
  { port: 8000, type: 'openai' },
  { port: 1234, type: 'openai' },
];

async function probePort(port: number, preferred: BackendType, timeoutMs: number): Promise<DetectedBackend | undefined> {
  const url = `http://127.0.0.1:${port}`;
  try {
    const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      const body = (await res.json()) as { models?: unknown[] };
      return { name: `ollama-${port}`, type: 'ollama', url, models: body.models?.length ?? 0 };
    }
  } catch {
    // not ollama
  }
  try {
    const res = await fetch(`${url}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) {
      const body = (await res.json()) as { data?: unknown[] };
      return { name: `local-${port}`, type: preferred, url, models: body.data?.length ?? 0 };
    }
  } catch {
    // nothing listening
  }
  return undefined;
}

export async function scanLocalhost(timeoutMs = 800): Promise<DetectedBackend[]> {
  const results = await Promise.all(
    COMMON_PORTS.map(({ port, type }) => probePort(port, type, timeoutMs)),
  );
  return results.filter((result): result is DetectedBackend => result !== undefined);
}

export async function fetchModelIds(baseUrl: string, apiKey?: string): Promise<string[] | undefined> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).flatMap((model) => (typeof model.id === 'string' ? [model.id] : []));
  } catch {
    return undefined;
  }
}

/**
 * Probe every backend once with the real adapter/catalog engine and return
 * the merged model ids. Used by setup to populate client integrations.
 */
export async function discoverModels(
  backends: BackendConfig[],
  proxy: { url?: string; noProxy?: string[] } = {},
): Promise<string[]> {
  const config = ConfigSchema.parse({ proxy, backends: [] });
  const registry = new BackendRegistry({
    connectTimeoutMs: config.routing.connectTimeoutMs,
    breakerFailures: config.routing.breakerFailures,
    breakerCooldownMs: config.routing.breakerCooldownMs,
    proxyUrl: config.proxy.url,
    noProxy: config.proxy.noProxy,
  });
  const catalog = new Catalog();
  const poller = new Poller({
    registry,
    catalog,
    config,
    log: { warn: () => {} },
    onCatalogChange: () => {},
  });
  try {
    for (const backend of backends) registry.add(backend);
    for (const backend of registry.list()) await poller.probeNow(backend.name);
    return catalog.list().map((entry) => entry.id);
  } finally {
    await registry.closeAll();
  }
}
