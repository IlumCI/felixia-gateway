import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OllamaAdapter } from '../src/backends/ollama.js';
import type { BackendConfig } from '../src/config.js';

interface FakeOllamaOptions {
  models: string[];
  /** Return an HTTP error for cloud models to simulate missing cloud support. */
  cloudFails?: boolean;
  generateDelayMs?: number;
}

async function startFakeOllama(options: FakeOllamaOptions) {
  const generateCalls: Array<{ model: string; stream: boolean; numPredict: number }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: options.models.map((name) => ({ name })) }));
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
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        stream?: boolean;
        options?: { num_predict?: number };
      };
      generateCalls.push({
        model: body.model,
        stream: body.stream ?? false,
        numPredict: body.options?.num_predict ?? 0,
      });
      if (options.generateDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.generateDelayMs));
      }
      if (options.cloudFails && body.model.endsWith(':cloud')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized: cloud models require an account' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: body.model, response: 'ok', done: true }));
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
    generateCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function adapterFor(url: string): OllamaAdapter {
  const config: BackendConfig = { name: 'fake', type: 'ollama', url, enabled: true };
  return new OllamaAdapter(config);
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const options = {
  prompt: 'ping',
  numPredict: 1,
  cloud: true,
  timeoutMs: 5_000,
};

describe('OllamaAdapter.functionalProbe', () => {
  it('generates with a random local model and reports cloud support', async () => {
    const fake = await startFakeOllama({ models: ['llama3.2:latest', 'qwen2.5:7b', 'glm-5.3:cloud'] });
    cleanups.push(fake.close);
    const results = await adapterFor(fake.url).functionalProbe(AbortSignal.timeout(5_000), options);

    expect(results).toHaveLength(2);
    const local = results.find((result) => result.kind === 'local');
    const cloud = results.find((result) => result.kind === 'cloud');
    expect(local?.ok).toBe(true);
    expect(['llama3.2:latest', 'qwen2.5:7b']).toContain(local?.modelId);
    expect(cloud?.ok).toBe(true);
    expect(cloud?.modelId).toBe('glm-5.3:cloud');

    for (const call of fake.generateCalls) {
      expect(call.stream).toBe(false);
      expect(call.numPredict).toBe(1);
    }
  });

  it('marks cloud as unsupported when generation is rejected', async () => {
    const fake = await startFakeOllama({ models: ['llama3.2:latest', 'glm-5.3:cloud'], cloudFails: true });
    cleanups.push(fake.close);
    const results = await adapterFor(fake.url).functionalProbe(AbortSignal.timeout(5_000), options);

    expect(results.find((result) => result.kind === 'local')?.ok).toBe(true);
    const cloud = results.find((result) => result.kind === 'cloud');
    expect(cloud?.ok).toBe(false);
    expect(cloud?.error).toContain('401');
  });

  it('reports no cloud models advertised', async () => {
    const fake = await startFakeOllama({ models: ['llama3.2:latest'] });
    cleanups.push(fake.close);
    const results = await adapterFor(fake.url).functionalProbe(AbortSignal.timeout(5_000), options);

    expect(results.find((result) => result.kind === 'local')?.ok).toBe(true);
    const cloud = results.find((result) => result.kind === 'cloud');
    expect(cloud?.ok).toBe(false);
    expect(cloud?.error).toContain('no cloud models');
  });

  it('skips the cloud check when disabled', async () => {
    const fake = await startFakeOllama({ models: ['llama3.2:latest', 'glm-5.3:cloud'] });
    cleanups.push(fake.close);
    const results = await adapterFor(fake.url).functionalProbe(AbortSignal.timeout(5_000), {
      ...options,
      cloud: false,
    });
    expect(results.map((result) => result.kind)).toEqual(['local']);
  });

  it('reports a timeout as a failed check', async () => {
    const fake = await startFakeOllama({ models: ['llama3.2:latest'], generateDelayMs: 500 });
    cleanups.push(fake.close);
    const results = await adapterFor(fake.url).functionalProbe(AbortSignal.timeout(50), {
      ...options,
      cloud: false,
    });
    expect(results[0]?.ok).toBe(false);
    expect(results[0]?.error).toBe('probe timed out');
  });
});
