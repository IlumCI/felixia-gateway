import { homedir } from 'node:os';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import { setPath, updateJsonFile } from './files.js';
import { ensure } from '../prompts.js';
import type { Integration, IntegrationContext } from './types.js';

export function buildClaudeEnv(context: {
  baseUrl: string;
  apiKey?: string;
  model?: string;
}): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: context.baseUrl,
    ...(context.apiKey ? { ANTHROPIC_AUTH_TOKEN: context.apiKey } : {}),
    ...(context.model
      ? { ANTHROPIC_MODEL: context.model, ANTHROPIC_SMALL_FAST_MODEL: context.model }
      : {}),
  };
}

export const claudeCodeIntegration: Integration = {
  id: 'claude-code',
  label: 'Claude Code',
  hint: 'env block in ~/.claude/settings.json (uses /v1/messages)',
  async configure(context: IntegrationContext) {
    const scope = ensure(
      await p.select({
        message: 'Claude Code settings scope',
        options: [
          { value: 'global', label: 'Global', hint: '~/.claude/settings.json (recommended)' },
          {
            value: 'project',
            label: 'Project',
            hint: '.claude/settings.json (no token: may be committed)',
          },
        ],
      }),
    );

    let model: string | undefined = context.models[0];
    if (context.models.length > 1) {
      model = ensure(
        await p.select({
          message: 'Default model for Claude Code',
          options: context.models.map((id) => ({ value: id, label: id })),
        }),
      ) as string;
    } else if (context.models.length === 0) {
      const manual = ensure(
        await p.text({ message: 'Default model id for Claude Code (optional)', defaultValue: '' }),
      ) as string;
      model = manual.trim() || undefined;
    }

    const file =
      scope === 'global'
        ? join(homedir(), '.claude', 'settings.json')
        : join(context.projectDir, '.claude', 'settings.json');
    const env = buildClaudeEnv({
      baseUrl: context.baseUrl,
      apiKey: scope === 'global' ? context.apiKey : undefined,
      model,
    });

    await updateJsonFile(
      file,
      (text) => {
        let next = text;
        for (const [key, value] of Object.entries(env)) {
          next = setPath(next, ['env', key], value);
        }
        return next;
      },
      scope === 'global' ? 0o600 : 0o644,
    );

    const note =
      scope === 'project' && context.apiKey
        ? ` (export ANTHROPIC_AUTH_TOKEN yourself: no token was written to a project file)`
        : '';
    return `Claude Code env written to ${file}${note}`;
  },
};
