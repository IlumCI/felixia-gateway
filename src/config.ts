import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const urlSchema = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }, 'must be a valid URL');

const proxyUrlSchema = urlSchema.refine((value) => {
  const protocol = new URL(value).protocol;
  return ['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'].includes(protocol);
}, 'proxy must use http(s):// or socks5://');

export const BackendConfigSchema = z.object({
  name: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9._-]+$/, 'backend name may only contain letters, digits, dot, underscore or dash'),
  type: z.enum(['llama.cpp', 'ollama', 'openai']).default('openai'),
  url: urlSchema,
  apiKey: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Per-backend proxy override, e.g. socks5://127.0.0.1:9050 */
  proxy: proxyUrlSchema.optional(),
  enabled: z.boolean().default(true),
});
export type BackendConfig = z.infer<typeof BackendConfigSchema>;
export type BackendType = BackendConfig['type'];

export const ConfigSchema = z.object({
  server: z
    .object({
      host: z.string().default('0.0.0.0'),
      port: z.number().int().min(0).max(65535).default(7070),
      apiKeys: z.array(z.string()).default([]),
      adminApiKey: z.string().optional(),
      /** Reject /admin/* requests that do not come from loopback. */
      adminLocalOnly: z.boolean().default(false),
      /** Trust X-Forwarded-For; only enable behind a reverse proxy you control. */
      trustProxy: z.boolean().default(false),
      /** Maximum request body size in bytes. */
      bodyLimitBytes: z.number().int().positive().default(100 * 1024 * 1024),
      /** Serve the API over HTTPS. */
      tls: z
        .object({
          keyFile: z.string().min(1),
          certFile: z.string().min(1),
          caFile: z.string().optional(),
          passphrase: z.string().optional(),
        })
        .optional(),
    })
    .prefault({}),
  storage: z
    .object({
      driver: z.enum(['auto', 'sqlite', 'json']).default('auto'),
      dir: z.string().default('./data'),
    })
    .prefault({}),
  polling: z
    .object({
      intervalMs: z.number().int().positive().default(10_000),
      jitter: z.number().min(0).max(0.9).default(0.2),
      timeoutMs: z.number().int().positive().default(3_000),
      concurrency: z.number().int().positive().default(20),
    })
    .prefault({}),
  routing: z
    .object({
      retries: z.number().int().min(0).default(2),
      connectTimeoutMs: z.number().int().positive().default(2_000),
      headersTimeoutMs: z.number().int().positive().default(300_000),
      bodyTimeoutMs: z.number().int().positive().default(300_000),
      breakerFailures: z.number().int().positive().default(3),
      breakerCooldownMs: z.number().int().positive().default(30_000),
    })
    .prefault({}),
  health: z
    .object({
      functional: z
        .object({
          /** Actually run a tiny generation instead of only listing models. */
          enabled: z.boolean().default(false),
          intervalMs: z.number().int().positive().default(300_000),
          timeoutMs: z.number().int().positive().default(120_000),
          prompt: z.string().default('Reply with the single word: ok'),
          numPredict: z.number().int().positive().default(1),
          /** Also try a cloud model to verify the server supports cloud models. */
          cloud: z.boolean().default(true),
          /** Optional Ollama keep_alive for the check, e.g. "30s". */
          keepAlive: z.string().optional(),
        })
        .prefault({}),
    })
    .prefault({}),
  proxy: z
    .object({
      /** Egress proxy for all backend traffic: http(s):// or socks5://. */
      url: proxyUrlSchema.optional(),
      /** Hosts that bypass the proxy (exact, suffix, or "*"). */
      noProxy: z.array(z.string()).default([]),
    })
    .prefault({}),
  privacy: z
    .object({
      /**
       * Forward the OpenAI "user" field to backends. Off by default so client
       * identifiers are not leaked to every inference server.
       */
      forwardUserField: z.boolean().default(false),
    })
    .prefault({}),
  backends: z.array(BackendConfigSchema).default([]),
  aliases: z.record(z.string(), z.string()).prefault({}),
});
export type FelixiaConfig = z.infer<typeof ConfigSchema>;

function expandEnvValue(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const resolved = env[name];
      if (resolved === undefined) {
        throw new Error(`environment variable ${name} referenced in config is not set`);
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvValue(item, env));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, expandEnvValue(item, env)]),
    );
  }
  return value;
}

export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): FelixiaConfig {
  // Expand ${VAR} after YAML parsing so comments are ignored and env content
  // can never change the YAML structure.
  const doc = expandEnvValue(parseYaml(text) ?? {}, env);
  const result = ConfigSchema.safeParse(doc);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return `${path}: ${issue.message}`;
    });
    throw new Error(`invalid configuration: ${issues.join('; ')}`);
  }
  const config = result.data;
  const names = new Set<string>();
  for (const backend of config.backends) {
    if (names.has(backend.name)) {
      throw new Error(`invalid configuration: duplicate backend name "${backend.name}"`);
    }
    names.add(backend.name);
  }
  return config;
}

export async function loadConfig(path: string): Promise<FelixiaConfig> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    throw new Error(`cannot read config file ${path}: ${(err as Error).message}`);
  }
  return parseConfig(text);
}
