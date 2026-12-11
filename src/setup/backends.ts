import { readFile } from 'node:fs/promises';
import * as p from '@clack/prompts';
import type { BackendType } from '../config.js';
import { scanLocalhost } from './detect.js';
import { ensure } from './prompts.js';

export interface BackendDraft {
  name: string;
  type: BackendType;
  url: string;
  apiKey?: string;
}

const TYPE_OPTIONS = [
  { value: 'ollama', label: 'Ollama' },
  { value: 'llama.cpp', label: 'llama.cpp' },
  { value: 'openai', label: 'OpenAI-compatible (vLLM, LM Studio, ...)' },
];

function namePrefix(type: BackendType): string {
  if (type === 'ollama') return 'ollama';
  if (type === 'llama.cpp') return 'llamacpp';
  return 'openai';
}

export function addBackend(
  backends: BackendDraft[],
  url: string,
  type: BackendType,
  apiKey?: string,
): boolean {
  const normalized = url.replace(/\/+$/, '');
  if (backends.some((backend) => backend.url === normalized)) return false;
  const parsed = new URL(normalized);
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const base = `${namePrefix(type)}-${parsed.hostname}-${port}`.replace(/[^A-Za-z0-9._-]/g, '-');
  let name = base;
  let suffix = 2;
  while (backends.some((backend) => backend.name === name)) name = `${base}-${suffix++}`;
  backends.push({ name, type, url: normalized, apiKey });
  return true;
}

export async function collectBackends(existing: BackendDraft[]): Promise<BackendDraft[]> {
  const backends: BackendDraft[] = [...existing];
  if (existing.length > 0) {
    p.note(`${existing.length} backend(s) loaded from the existing config`, 'Backends');
  }

  for (;;) {
    const action = ensure(
      await p.select({
        message: 'Backends',
        options: [
          { value: 'scan', label: 'Scan localhost', hint: 'common inference ports' },
          { value: 'manual', label: 'Add a server' },
          { value: 'import', label: 'Import URLs from a file' },
          { value: 'list', label: 'Show configured', hint: String(backends.length) },
          { value: 'done', label: 'Done' },
        ],
      }),
    );

    if (action === 'done') break;

    if (action === 'list') {
      p.note(
        backends.map((backend) => `${backend.name}  ${backend.type}  ${backend.url}`).join('\n') ||
          'none',
        'Backends',
      );
      continue;
    }

    if (action === 'scan') {
      const spinner = p.spinner();
      spinner.start('Scanning localhost');
      const found = await scanLocalhost();
      spinner.stop(found.length > 0 ? `Found ${found.length} server(s)` : 'Nothing found on common ports');
      if (found.length === 0) continue;
      const selected = ensure(
        await p.multiselect({
          message: 'Add which servers?',
          options: found.map((server) => ({
            value: server.url,
            label: server.url,
            hint: `${server.type}, ${server.models} models`,
          })),
          required: true,
        }),
      ) as string[];
      for (const url of selected) {
        const server = found.find((entry) => entry.url === url);
        if (server) addBackend(backends, url, server.type);
      }
      continue;
    }

    if (action === 'manual') {
      const url = ensure(
        await p.text({
          message: 'Server URL',
          placeholder: 'http://192.168.1.10:8080',
          validate: (value) => {
            try {
              new URL(value ?? '');
              return undefined;
            } catch {
              return 'Enter a valid URL';
            }
          },
        }),
      ) as string;
      const type = ensure(await p.select({ message: 'Server type', options: TYPE_OPTIONS })) as BackendType;
      const apiKey = ensure(
        await p.text({ message: 'Backend API key (optional)', defaultValue: '' }),
      ) as string;
      addBackend(backends, url, type, apiKey.trim() || undefined);
      continue;
    }

    if (action === 'import') {
      const file = ensure(
        await p.text({ message: 'File with one URL per line', placeholder: 'servers.txt' }),
      ) as string;
      let text = '';
      try {
        text = await readFile(file, 'utf8');
      } catch {
        p.log.error(`Cannot read ${file}`);
        continue;
      }
      const urls = [
        ...new Set(
          text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => /^https?:\/\//.test(line)),
        ),
      ];
      if (urls.length === 0) {
        p.log.warn('No URLs found in that file');
        continue;
      }
      const type = ensure(
        await p.select({ message: `Type for ${urls.length} imported URL(s)`, options: TYPE_OPTIONS }),
      ) as BackendType;
      let added = 0;
      for (const url of urls) {
        if (addBackend(backends, url, type)) added += 1;
      }
      p.log.success(`Imported ${added} backend(s) (${urls.length - added} duplicate(s) skipped)`);
    }
  }

  return backends;
}
