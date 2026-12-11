import type { Dispatcher } from 'undici';
import type { BackendConfig } from '../config.js';
import type { BackendAdapter } from './adapter.js';
import { LlamaCppAdapter } from './llamaCpp.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAICompatAdapter } from './openaiCompat.js';

export function createAdapter(config: BackendConfig, dispatcher?: Dispatcher): BackendAdapter {
  switch (config.type) {
    case 'llama.cpp':
      return new LlamaCppAdapter(config, dispatcher);
    case 'ollama':
      return new OllamaAdapter(config, dispatcher);
    default:
      return new OpenAICompatAdapter(config, dispatcher);
  }
}
