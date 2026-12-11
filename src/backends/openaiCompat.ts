import { fetch as undiciFetch, getGlobalDispatcher, type Dispatcher } from 'undici';
import type { BackendConfig } from '../config.js';
import {
  baseUrl,
  errorMessage,
  type BackendAdapter,
  type DiscoveredModel,
  type ProbeResult,
} from './adapter.js';

interface ModelsResponse {
  data?: Array<{ id?: unknown }>;
}

/**
 * Adapter for any server that speaks the OpenAI HTTP API.
 * llama.cpp and Ollama both expose `/v1/models`, so this is the common base.
 */
export class OpenAICompatAdapter implements BackendAdapter {
  constructor(
    public readonly config: BackendConfig,
    protected readonly dispatcher: Dispatcher = getGlobalDispatcher(),
  ) {}

  protected headers(): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json', ...this.config.headers };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  protected async listModels(signal: AbortSignal): Promise<DiscoveredModel[]> {
    const res = await undiciFetch(`${baseUrl(this.config.url)}/v1/models`, {
      headers: this.headers(),
      signal,
      dispatcher: this.dispatcher,
    });
    if (!res.ok) throw new Error(`GET /v1/models returned HTTP ${res.status}`);
    const body = (await res.json()) as ModelsResponse;
    return (body.data ?? [])
      .filter((model): model is { id: string } => typeof model.id === 'string' && model.id.length > 0)
      .map((model) => ({ modelId: model.id, capabilities: ['chat'] }));
  }

  async probe(signal: AbortSignal): Promise<ProbeResult> {
    const started = Date.now();
    try {
      const models = await this.listModels(signal);
      return { healthy: true, models, latencyMs: Date.now() - started };
    } catch (err) {
      return {
        healthy: false,
        models: [],
        latencyMs: Date.now() - started,
        error: errorMessage(err),
      };
    }
  }
}
