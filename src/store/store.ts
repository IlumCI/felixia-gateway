import type { BackendConfig } from '../config.js';

export const SCHEMA_VERSION = 1;

export interface PersistedModel {
  backend: string;
  modelId: string;
  canonical: string;
  capabilities: string[];
  contextLength?: number;
  lastSeen: number;
}

export interface PersistedState {
  schemaVersion: number;
  backends: BackendConfig[];
  models: PersistedModel[];
  aliases: Record<string, string>;
}

export interface Store {
  readonly kind: 'json' | 'sqlite';
  load(): Promise<PersistedState | null>;
  save(state: PersistedState): Promise<void>;
  close(): Promise<void>;
}

export function emptyState(): PersistedState {
  return { schemaVersion: SCHEMA_VERSION, backends: [], models: [], aliases: {} };
}

export function isPersistedState(value: unknown): value is PersistedState {
  if (!value || typeof value !== 'object') return false;
  const state = value as Partial<PersistedState>;
  return (
    state.schemaVersion === SCHEMA_VERSION &&
    Array.isArray(state.backends) &&
    Array.isArray(state.models) &&
    typeof state.aliases === 'object' &&
    state.aliases !== null
  );
}
