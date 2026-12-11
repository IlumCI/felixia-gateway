import { homedir } from 'node:os';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { parse as parseJsonc } from 'jsonc-parser';
import { setPath, updateJsonFile } from './files.js';
import { ensure } from '../prompts.js';
import type { Integration, IntegrationContext } from './types.js';

export interface ProviderLikeContext {
  baseUrl: string;
  apiKey?: string;
  models: string[];
}

/** OpenCode V2 custom provider using the OpenAI-compatible runtime. */
export function buildOpenCodeProvider(context: ProviderLikeContext): Record<string, unknown> {
  return {
    name: 'Felixia',
    package: '@opencode/ai/providers/openai-compatible',
    settings: {
      baseURL: `${context.baseUrl}/v1`,
      ...(context.apiKey ? { apiKey: context.apiKey } : {}),
    },
    models: Object.fromEntries(context.models.map((id) => [id, { name: id }])),
  };
}

export const openCodeIntegration: Integration = {
  id: 'opencode',
  label: 'OpenCode',
  hint: 'adds a "felixia" provider to opencode.json',
  async configure(context: IntegrationContext) {
    const scope = ensure(
      await p.select({
        message: 'OpenCode config scope',
        options: [
          { value: 'global', label: 'Global', hint: '~/.config/opencode/opencode.json' },
          { value: 'project', label: 'Project', hint: './opencode.json' },
        ],
      }),
    );
    const file =
      scope === 'global'
        ? join(homedir(), '.config', 'opencode', 'opencode.json')
        : join(context.projectDir, 'opencode.json');

    await updateJsonFile(file, (text) => {
      let next = text;
      if (!parseJsonc(next)?.$schema) {
        next = setPath(next, ['$schema'], 'https://opencode.ai/config.json');
      }
      return setPath(next, ['providers', 'felixia'], buildOpenCodeProvider(context));
    });
    return `OpenCode provider "felixia" written to ${file}`;
  },
};
