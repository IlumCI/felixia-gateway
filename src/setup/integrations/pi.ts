import { homedir } from 'node:os';
import { join } from 'node:path';
import { setPath, updateJsonFile } from './files.js';
import type { Integration, IntegrationContext } from './types.js';

export function buildPiProvider(context: {
  baseUrl: string;
  apiKey?: string;
  models: string[];
}): Record<string, unknown> {
  return {
    baseUrl: `${context.baseUrl}/v1`,
    api: 'openai-completions',
    apiKey: context.apiKey ?? 'felixia',
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    models: context.models.map((id) => ({ id })),
  };
}

export const piIntegration: Integration = {
  id: 'pi',
  label: 'Pi',
  hint: 'adds a "felixia" provider to ~/.pi/agent/models.json',
  async configure(context: IntegrationContext) {
    const file = join(homedir(), '.pi', 'agent', 'models.json');
    await updateJsonFile(file, (text) =>
      setPath(text, ['providers', 'felixia'], buildPiProvider(context)),
    );
    return `Pi provider "felixia" written to ${file}`;
  },
};
