import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { afterEach, describe, expect, it } from 'vitest';
import { addBackend, type BackendDraft } from '../src/setup/backends.js';
import { setPath, updateJsonFile } from '../src/setup/integrations/files.js';
import { buildClaudeEnv } from '../src/setup/integrations/claudeCode.js';
import { buildOpenCodeProvider } from '../src/setup/integrations/opencode.js';
import { buildPiProvider } from '../src/setup/integrations/pi.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-setup-'));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('setup integration builders', () => {
  it('builds an OpenCode V2 provider', () => {
    expect(
      buildOpenCodeProvider({ baseUrl: 'http://127.0.0.1:7070', apiKey: 'k', models: ['m1'] }),
    ).toEqual({
      name: 'Felixia',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:7070/v1', apiKey: 'k' },
      models: { m1: { name: 'm1' } },
    });
  });

  it('builds a Pi provider', () => {
    expect(
      buildPiProvider({ baseUrl: 'http://127.0.0.1:7070', apiKey: 'k', models: ['m1', 'm2'] }),
    ).toEqual({
      baseUrl: 'http://127.0.0.1:7070/v1',
      api: 'openai-completions',
      apiKey: 'k',
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
      models: [{ id: 'm1' }, { id: 'm2' }],
    });
  });

  it('builds Claude Code env', () => {
    expect(
      buildClaudeEnv({ baseUrl: 'http://127.0.0.1:7070', apiKey: 'k', model: 'm1' }),
    ).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:7070',
      ANTHROPIC_AUTH_TOKEN: 'k',
      ANTHROPIC_MODEL: 'm1',
      ANTHROPIC_SMALL_FAST_MODEL: 'm1',
    });
  });
});

describe('setup backend drafts', () => {
  it('normalizes URLs, derives names and skips duplicates', () => {
    const backends: BackendDraft[] = [];
    addBackend(backends, 'http://1.2.3.4:11434/', 'ollama');
    addBackend(backends, 'http://1.2.3.4:11434', 'ollama');
    addBackend(backends, 'http://1.2.3.4:11434', 'llama.cpp');
    addBackend(backends, 'http://5.6.7.8:8080', 'llama.cpp');
    expect(backends).toEqual([
      { name: 'ollama-1.2.3.4-11434', type: 'ollama', url: 'http://1.2.3.4:11434', apiKey: undefined },
      { name: 'llamacpp-5.6.7.8-8080', type: 'llama.cpp', url: 'http://5.6.7.8:8080', apiKey: undefined },
    ]);
  });

  it('uniquifies names', () => {
    const backends: BackendDraft[] = [];
    addBackend(backends, 'http://example.com:80', 'openai');
    addBackend(backends, 'http://example.com', 'openai');
    expect(backends.map((backend) => backend.name)).toEqual(['openai-example.com-80', 'openai-example.com-80-2']);
  });
});

describe('JSONC merging', () => {
  it('adds a provider without dropping comments or existing settings', async () => {
    const file = join(await tempDir(), 'opencode.jsonc');
    await writeFile(
      file,
      `{
  // keep me
  "$schema": "https://opencode.ai/config.json",
  "theme": "dark"
}
`,
    );
    await updateJsonFile(file, (text) =>
      setPath(text, ['providers', 'felixia'], { name: 'Felixia' }),
    );
    const text = await readFile(file, 'utf8');
    expect(text).toContain('// keep me');
    const parsed = parseJsonc(text) as Record<string, unknown>;
    expect(parsed.theme).toBe('dark');
    expect(parsed.providers).toEqual({ felixia: { name: 'Felixia' } });
  });

  it('refuses to overwrite invalid files', async () => {
    const file = join(await tempDir(), 'broken.json');
    await writeFile(file, 'not json at all');
    await expect(updateJsonFile(file, (text) => text)).rejects.toThrow(/refusing/);
  });
});
