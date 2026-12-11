import { fetch as undiciFetch } from 'undici';
import { baseUrl, errorMessage, fetchJson, type BackendLoad, type ProbeResult } from './adapter.js';
import { OpenAICompatAdapter } from './openaiCompat.js';

interface LlamaProps {
  default_generation_settings?: { n_ctx?: number };
  n_ctx?: number;
  model_path?: string;
}

interface LlamaSlot {
  is_processing?: boolean;
}

/**
 * llama.cpp server exposes OpenAI endpoints plus a few native ones:
 * `/health` (503 while the model is loading), `/props` (context size) and
 * `/slots` (per-slot busy state, i.e. queue depth).
 */
export class LlamaCppAdapter extends OpenAICompatAdapter {
  override async probe(signal: AbortSignal): Promise<ProbeResult> {
    const started = Date.now();
    const base = baseUrl(this.config.url);
    try {
      const health = await undiciFetch(`${base}/health`, {
        headers: this.headers(),
        signal,
        dispatcher: this.dispatcher,
      });
      if (!health.ok) {
        return {
          healthy: false,
          models: [],
          latencyMs: Date.now() - started,
          error: health.status === 503 ? 'model is loading' : `health check returned HTTP ${health.status}`,
        };
      }
      const [models, props, slots] = await Promise.all([
        this.listModels(signal),
        fetchJson<LlamaProps>(`${base}/props`, this.headers(), signal, this.dispatcher).catch(() => undefined),
        fetchJson<LlamaSlot[]>(`${base}/slots`, this.headers(), signal, this.dispatcher).catch(() => undefined),
      ]);
      const contextLength = props?.default_generation_settings?.n_ctx ?? props?.n_ctx;
      const discovered = models.map((model) =>
        contextLength ? { ...model, contextLength } : model,
      );
      // llama-server serves exactly the model it was started with, so a healthy
      // server means that model is loaded (warm).
      const load: BackendLoad = {
        loadedModels: discovered.map((model) => model.modelId),
        busy: Array.isArray(slots) ? slots.filter((slot) => slot?.is_processing).length : undefined,
      };
      return { healthy: true, models: discovered, latencyMs: Date.now() - started, load };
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
