import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import * as p from '@clack/prompts';
import { stringify } from 'yaml';
import { ConfigSchema, loadConfig, type FelixiaConfig } from '../config.js';
import { collectBackends, type BackendDraft } from './backends.js';
import { discoverModels } from './detect.js';
import { integrations } from './integrations/index.js';
import { ensure } from './prompts.js';

function randomKey(): string {
  return randomBytes(24).toString('hex');
}

function splitModels(value: string): string[] {
  return [...new Set(value.split(',').map((part) => part.trim()).filter(Boolean))];
}

function pruneUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => pruneUndefined(item)) as T;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, pruneUndefined(item)]);
    return Object.fromEntries(entries) as T;
  }
  return value;
}

async function chooseModels(available: string[]): Promise<string[]> {
  if (available.length === 0) {
    const manual = ensure(
      await p.text({ message: 'Model ids (comma separated, empty to skip)', defaultValue: '' }),
    ) as string;
    return splitModels(manual);
  }

  const choice = ensure(
    await p.select({
      message: `${available.length} model(s) available for integrations`,
      options: [
        { value: 'all', label: `Use all ${available.length}` },
        { value: 'filter', label: 'Filter by text' },
        { value: 'pick', label: 'Pick from list' },
        { value: 'manual', label: 'Type manually' },
      ],
    }),
  );

  if (choice === 'all') return available;
  if (choice === 'filter') {
    const needle = ensure(await p.text({ message: 'Filter models containing', defaultValue: '' })) as string;
    const matches = available.filter((model) => model.toLowerCase().includes(needle.toLowerCase()));
    if (matches.length === 0) return [];
    return ensure(
      await p.multiselect({
        message: `${matches.length} match(es)`,
        options: matches.map((model) => ({ value: model, label: model })),
        required: true,
      }),
    ) as string[];
  }
  if (choice === 'pick') {
    return ensure(
      await p.multiselect({
        message: 'Pick models',
        options: available.map((model) => ({ value: model, label: model })),
        required: true,
      }),
    ) as string[];
  }
  const manual = ensure(await p.text({ message: 'Model ids (comma separated)', defaultValue: '' })) as string;
  return splitModels(manual);
}

export interface SetupOptions {
  configPath?: string;
}

/** Interactive TUI wizard: builds felixia.yaml and configures client integrations. */
export async function runSetup(options: SetupOptions = {}): Promise<void> {
  p.intro('Felixia setup');

  const configPath =
    options.configPath ??
    (ensure(
      await p.text({ message: 'Config file', defaultValue: 'felixia.yaml', placeholder: 'felixia.yaml' }),
    ) as string);

  let existing: FelixiaConfig | undefined;
  try {
    existing = await loadConfig(configPath);
    p.note(
      `${existing.backends.length} backend(s), listen ${existing.server.host}:${existing.server.port}`,
      `Existing config: ${configPath}`,
    );
  } catch {
    // fresh setup
  }

  const host = ensure(
    await p.text({ message: 'Listen host', defaultValue: existing?.server.host ?? '0.0.0.0' }),
  ) as string;
  const port = Number(
    ensure(
      await p.text({
        message: 'Listen port',
        defaultValue: String(existing?.server.port ?? 7070),
        validate: (value) => {
          const parsed = Number(value);
          return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535
            ? undefined
            : 'Enter a port between 0 and 65535';
        },
      }),
    ),
  );

  let apiKey = existing?.server.apiKeys[0];
  const requireAuth = ensure(
    await p.confirm({
      message: 'Require an API key from clients?',
      initialValue:
        apiKey !== undefined || (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1'),
    }),
  );
  if (requireAuth) {
    const generated = randomKey();
    apiKey = ensure(
      await p.text({ message: 'Client API key', defaultValue: apiKey ?? generated, placeholder: generated }),
    ) as string;
  } else {
    apiKey = undefined;
  }

  let adminKey = existing?.server.adminApiKey;
  const protectAdmin = ensure(
    await p.confirm({ message: 'Protect the admin API with a key?', initialValue: adminKey !== undefined }),
  );
  if (protectAdmin) {
    const generated = randomKey();
    adminKey = ensure(
      await p.text({ message: 'Admin API key', defaultValue: adminKey ?? generated, placeholder: generated }),
    ) as string;
  } else {
    adminKey = undefined;
  }

  const drafts: BackendDraft[] = await collectBackends(
    (existing?.backends ?? []).map((backend) => ({
      name: backend.name,
      type: backend.type,
      url: backend.url,
      apiKey: backend.apiKey,
    })),
  );
  const backendConfigs = drafts.map((draft) => ({
    name: draft.name,
    type: draft.type,
    url: draft.url,
    ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
    enabled: true,
  }));

  let proxyUrl = existing?.proxy.url;
  const configureProxy = ensure(
    await p.confirm({
      message: 'Route backend traffic through an egress proxy?',
      initialValue: proxyUrl !== undefined,
    }),
  );
  if (configureProxy) {
    proxyUrl = ensure(
      await p.text({
        message: 'Proxy URL',
        defaultValue: proxyUrl ?? 'socks5://127.0.0.1:9050',
        placeholder: 'socks5://127.0.0.1:9050',
        validate: (value) => {
          try {
            const parsed = new URL(value ?? '');
            return ['http:', 'https:', 'socks5:', 'socks5h:', 'socks:'].includes(parsed.protocol)
              ? undefined
              : 'Use http(s):// or socks5://';
          } catch {
            return 'Enter a valid URL';
          }
        },
      }),
    ) as string;
  } else {
    proxyUrl = undefined;
  }

  const chosenIntegrations = ensure(
    await p.multiselect({
      message: 'Configure client integrations',
      required: false,
      options: integrations.map((integration) => ({
        value: integration.id,
        label: integration.label,
        hint: integration.hint,
      })),
    }),
  ) as string[];

  let models: string[] = [];
  if (chosenIntegrations.length > 0) {
    const shouldDiscover =
      backendConfigs.length > 0 &&
      (ensure(
        await p.confirm({
          message: `Probe ${backendConfigs.length} backend(s) now to discover models?`,
          initialValue: true,
        }),
      ) as boolean);
    if (shouldDiscover) {
      const spinner = p.spinner();
      spinner.start('Probing backends');
      models = await discoverModels(backendConfigs, proxyUrl ? { url: proxyUrl } : {});
      spinner.stop(`Discovered ${models.length} model(s)`);
    }
    models = await chooseModels(models);
  }

  const clientHost = ['0.0.0.0', '::', '[::]', ''].includes(host) ? '127.0.0.1' : host;
  const baseUrl = `http://${clientHost}:${port}`;
  const summaries: string[] = [];
  for (const id of chosenIntegrations) {
    const integration = integrations.find((entry) => entry.id === id);
    if (!integration) continue;
    const summary = await integration.configure({
      baseUrl,
      apiKey,
      models,
      projectDir: process.cwd(),
    });
    if (summary) summaries.push(summary);
  }

  const merged = ConfigSchema.parse({
    ...existing,
    server: {
      ...existing?.server,
      host,
      port,
      apiKeys: apiKey ? [apiKey] : [],
      adminApiKey: adminKey,
    },
    proxy: {
      ...existing?.proxy,
      url: proxyUrl,
    },
    backends: backendConfigs,
  });
  await writeFile(configPath, stringify(pruneUndefined(merged)), { encoding: 'utf8', mode: 0o600 });

  const lines = [
    `Config:   ${resolve(configPath)}`,
    `Listen:   ${host}:${port}`,
    `Backends: ${backendConfigs.length}`,
    apiKey ? `Client API key: ${apiKey}` : 'Client auth: disabled',
    ...(adminKey ? [`Admin API key:  ${adminKey}`] : []),
    ...(proxyUrl ? [`Proxy:    ${proxyUrl}`] : []),
    ...summaries,
  ];
  p.note(lines.join('\n'), 'Setup complete');
  p.outro('Start it with: felixia start');
}
