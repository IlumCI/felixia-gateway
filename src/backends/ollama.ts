import { fetch as undiciFetch } from 'undici';
import {
  baseUrl,
  errorMessage,
  fetchJson,
  pickRandom,
  type BackendLoad,
  type FunctionalCheckResult,
  type FunctionalProbeOptions,
  type ProbeResult,
} from './adapter.js';
import { OpenAICompatAdapter } from './openaiCompat.js';

interface OllamaModelEntry {
  name?: string;
  model?: string;
}

interface OllamaTags {
  models?: OllamaModelEntry[];
}

interface OllamaPs {
  models?: OllamaModelEntry[];
}

/** Ollama cloud models are advertised with a `:cloud` suffix. */
export function isCloudModel(name: string): boolean {
  return name.endsWith(':cloud');
}

/**
 * Ollama keeps every pulled model on disk but only loads a few into memory,
 * so discovery uses `/api/tags` (available) and `/api/ps` (loaded / warm).
 * The functional probe runs a 1-token generation against a random local model
 * and, optionally, a random cloud model.
 */
export class OllamaAdapter extends OpenAICompatAdapter {
  override async probe(signal: AbortSignal): Promise<ProbeResult> {
    const started = Date.now();
    const base = baseUrl(this.config.url);
    try {
      const [tags, ps] = await Promise.all([
        fetchJson<OllamaTags>(`${base}/api/tags`, this.headers(), signal, this.dispatcher),
        fetchJson<OllamaPs>(`${base}/api/ps`, this.headers(), signal, this.dispatcher).catch(() => undefined),
      ]);
      const models = (tags.models ?? []).flatMap((entry) => {
        const id = entry.name ?? entry.model;
        return id ? [{ modelId: id, capabilities: ['chat'] }] : [];
      });
      const loadedModels = (ps?.models ?? []).flatMap((entry) => {
        const id = entry.name ?? entry.model;
        return id ? [id] : [];
      });
      const load: BackendLoad = { loadedModels };
      return { healthy: true, models, latencyMs: Date.now() - started, load };
    } catch (err) {
      return {
        healthy: false,
        models: [],
        latencyMs: Date.now() - started,
        error: errorMessage(err),
      };
    }
  }

  async functionalProbe(
    signal: AbortSignal,
    options: FunctionalProbeOptions,
  ): Promise<FunctionalCheckResult[]> {
    const base = baseUrl(this.config.url);
    const tags = await fetchJson<OllamaTags>(
      `${base}/api/tags`,
      this.headers(),
      signal,
      this.dispatcher,
    );
    const names = (tags.models ?? []).flatMap((entry) => entry.name ?? entry.model ?? []);
    const cloudModels = names.filter(isCloudModel);
    const localModels = names.filter((name) => !isCloudModel(name));
    const results: FunctionalCheckResult[] = [];

    const localModel = pickRandom(localModels);
    results.push(
      localModel
        ? await this.generate(base, localModel, 'local', options, signal)
        : {
            kind: 'local',
            modelId: '',
            ok: false,
            latencyMs: 0,
            error: 'no local models advertised',
          },
    );

    if (options.cloud) {
      const cloudModel = pickRandom(cloudModels);
      results.push(
        cloudModel
          ? await this.generate(base, cloudModel, 'cloud', options, signal)
          : {
              kind: 'cloud',
              modelId: '',
              ok: false,
              latencyMs: 0,
              error: 'no cloud models advertised',
            },
      );
    }

    return results;
  }

  private async generate(
    base: string,
    model: string,
    kind: 'local' | 'cloud',
    options: FunctionalProbeOptions,
    signal: AbortSignal,
  ): Promise<FunctionalCheckResult> {
    const started = Date.now();
    try {
      // Every check gets a fresh timeout budget while still honouring the
      // caller's cancellation signal.
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
      const res = await undiciFetch(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.headers() },
        body: JSON.stringify({
          model,
          prompt: options.prompt,
          stream: false,
          options: { num_predict: options.numPredict },
          ...(options.keepAlive ? { keep_alive: options.keepAlive } : {}),
        }),
        signal: callSignal,
        dispatcher: this.dispatcher,
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          kind,
          modelId: model,
          ok: false,
          latencyMs,
          error: `HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
        };
      }
      await res.json().catch(() => undefined);
      return { kind, modelId: model, ok: true, latencyMs };
    } catch (err) {
      return { kind, modelId: model, ok: false, latencyMs: Date.now() - started, error: errorMessage(err) };
    }
  }
}
