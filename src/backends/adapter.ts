import { fetch as undiciFetch, getGlobalDispatcher, type Dispatcher } from 'undici';
import type { BackendConfig } from '../config.js';

export interface DiscoveredModel {
  /** Model id exactly as the backend reports it. */
  modelId: string;
  capabilities: string[];
  contextLength?: number;
}

export interface BackendLoad {
  /** Number of busy generation slots, when the backend reports it. */
  busy?: number;
  /** Model ids currently loaded in memory (warm). */
  loadedModels?: string[];
}

export interface ProbeResult {
  healthy: boolean;
  models: DiscoveredModel[];
  latencyMs: number;
  error?: string;
  load?: BackendLoad;
}

export interface BackendAdapter {
  readonly config: BackendConfig;
  probe(signal: AbortSignal): Promise<ProbeResult>;
  /** Optional deep check that actually runs a tiny generation. */
  functionalProbe?(signal: AbortSignal, options: FunctionalProbeOptions): Promise<FunctionalCheckResult[]>;
}

export interface FunctionalProbeOptions {
  prompt: string;
  numPredict: number;
  cloud: boolean;
  /** Per-check timeout; each generation gets its own budget. */
  timeoutMs: number;
  keepAlive?: string;
}

export interface FunctionalCheckResult {
  kind: 'local' | 'cloud';
  modelId: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface FunctionalState {
  lastRunAt?: number;
  running?: boolean;
  results: FunctionalCheckResult[];
}

export function pickRandom<T>(items: readonly T[]): T | undefined {
  if (items.length === 0) return undefined;
  return items[Math.floor(Math.random() * items.length)];
}

export function baseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return 'probe timed out';
    }
    return err.message;
  }
  return String(err);
}

export async function fetchJson<T>(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  dispatcher: Dispatcher = getGlobalDispatcher(),
): Promise<T> {
  const res = await undiciFetch(url, { headers, signal, dispatcher });
  if (!res.ok) {
    throw new Error(`GET ${new URL(url).pathname} returned HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}
