import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { FelixiaService } from '../src/service.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startFakeOllama() {
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'tiny:latest' }, { name: 'cloud-model:cloud' }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/generate' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
      if (body.model.endsWith(':cloud')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ response: 'ok', done: true }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startService(ollamaUrl: string): Promise<{ service: FelixiaService; url: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-check-'));
  const config = ConfigSchema.parse({
    server: { host: '127.0.0.1', port: 0 },
    storage: { driver: 'json', dir },
    polling: { intervalMs: 60_000 },
    health: { functional: { enabled: true, timeoutMs: 5_000 } },
    backends: [{ name: 'ollama-a', type: 'ollama', url: ollamaUrl }],
  });
  const service = new FelixiaService(config, { logger: false, polling: false });
  await service.start();
  await service.probeOnce();
  const address = service.address() as AddressInfo;
  cleanups.push(async () => {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return { service, url: `http://127.0.0.1:${address.port}` };
}

describe('functional health check', () => {
  it('runs a real generation and reports cloud support through the admin API', async () => {
    const ollama = await startFakeOllama();
    cleanups.push(ollama.close);
    const { url } = await startService(ollama.url);

    const check = await fetch(`${url}/admin/backends/ollama-a/check`, { method: 'POST' });
    expect(check.status).toBe(200);
    const body = (await check.json()) as {
      lastRunAt?: number;
      results: Array<{ kind: string; ok: boolean; error?: string }>;
    };
    expect(body.lastRunAt).toBeTypeOf('number');
    expect(body.results.find((result) => result.kind === 'local')?.ok).toBe(true);
    const cloud = body.results.find((result) => result.kind === 'cloud');
    expect(cloud?.ok).toBe(false);
    expect(cloud?.error).toContain('401');

    const status = await fetch(`${url}/admin/status`);
    const statusBody = (await status.json()) as {
      backends: Array<{ functional: { results: unknown[] } | null }>;
    };
    expect(statusBody.backends[0]?.functional?.results).toHaveLength(2);

    const metrics = await fetch(`${url}/metrics`);
    const text = await metrics.text();
    expect(text).toContain('felixia_functional_check_ok{backend="ollama-a",kind="local"} 1');
    expect(text).toContain('felixia_functional_check_ok{backend="ollama-a",kind="cloud"} 0');
  });
});
