import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { FelixiaService } from '../src/service.js';
import { sanitizeRequestBody } from '../src/proxy/upstream.js';

interface FakeBackend {
  url: string;
  readonly chatCalls: number;
  close: () => Promise<void>;
}

async function startFakeBackend(
  options: { models?: string[]; failChat?: boolean } = {},
): Promise<FakeBackend> {
  const state = { chatCalls: 0 };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: (options.models ?? ['test-model']).map((id) => ({ id, object: 'model' })),
        }),
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      state.chatCalls += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        model?: string;
      };
      if (options.failChat) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello ' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-fake',
            choices: [{ message: { role: 'assistant', content: `served by ${body.model}` } }],
          }),
        );
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    get chatCalls() {
      return state.chatCalls;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startService(
  backends: Array<{ name: string; url: string }>,
  extra: { apiKeys?: string[]; adminApiKey?: string } = {},
): Promise<{ service: FelixiaService; url: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-svc-'));
  const config = ConfigSchema.parse({
    server: {
      host: '127.0.0.1',
      port: 0,
      ...(extra.apiKeys ? { apiKeys: extra.apiKeys } : {}),
      ...(extra.adminApiKey ? { adminApiKey: extra.adminApiKey } : {}),
    },
    storage: { driver: 'json', dir },
    polling: { intervalMs: 60_000 },
    routing: { connectTimeoutMs: 1000 },
    backends,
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

function chatBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }], ...overrides });
}

describe('felixia proxy', () => {
  it('strips the OpenAI user field unless forwarding is enabled', () => {
    const config = ConfigSchema.parse({});
    expect(sanitizeRequestBody({ model: 'm', user: 'abc' }, config)).toEqual({ model: 'm' });
    const forward = ConfigSchema.parse({ privacy: { forwardUserField: true } });
    expect(sanitizeRequestBody({ model: 'm', user: 'abc' }, forward)).toEqual({
      model: 'm',
      user: 'abc',
    });
  });

  it('lists aggregated models', async () => {
    const backend = await startFakeBackend({ models: ['test-model', 'other-model'] });
    cleanups.push(backend.close);
    const { url } = await startService([{ name: 'a', url: backend.url }]);
    const res = await fetch(`${url}/v1/models`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((model) => model.id).sort()).toEqual(['other-model', 'test-model']);
  });

  it('proxies a non-streaming chat completion', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const { url } = await startService([{ name: 'a', url: backend.url }]);
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]?.message.content).toBe('served by test-model');
  });

  it('streams SSE through untouched', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const { url } = await startService([{ name: 'a', url: backend.url }]);
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody({ stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('hello ');
    expect(text).toContain('world');
    expect(text).toContain('[DONE]');
  });

  it('fails over to another replica when a backend errors', async () => {
    const bad = await startFakeBackend({ failChat: true });
    const good = await startFakeBackend();
    cleanups.push(bad.close, good.close);
    const { url } = await startService([
      { name: 'a-bad', url: bad.url },
      { name: 'b-good', url: good.url },
    ]);
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody(),
    });
    expect(res.status).toBe(200);
    expect(bad.chatCalls).toBe(1);
    expect(good.chatCalls).toBe(1);
  });

  it('returns 503 when every replica fails', async () => {
    const bad = await startFakeBackend({ failChat: true });
    cleanups.push(bad.close);
    const { url } = await startService([{ name: 'a', url: bad.url }]);
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody(),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('backend_unavailable');
  });

  it('returns 404 for an unknown model', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const { url } = await startService([{ name: 'a', url: backend.url }]);
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nope', messages: [] }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('model_not_found');
  });

  it('enforces API keys when configured', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const { url } = await startService([{ name: 'a', url: backend.url }], { apiKeys: ['secret'] });
    const unauthorized = await fetch(`${url}/v1/models`);
    expect(unauthorized.status).toBe(401);
    const authorized = await fetch(`${url}/v1/models`, {
      headers: { authorization: 'Bearer secret' },
    });
    expect(authorized.status).toBe(200);
  });

  it('exposes the admin API and probes on demand', async () => {
    const first = await startFakeBackend();
    cleanups.push(first.close);
    const { url } = await startService([{ name: 'a', url: first.url }], { adminApiKey: 'admin' });

    const status = await fetch(`${url}/admin/status`, { headers: { authorization: 'Bearer admin' } });
    expect(status.status).toBe(200);

    const second = await startFakeBackend({ models: ['second-model'] });
    cleanups.push(second.close);
    const created = await fetch(`${url}/admin/backends`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer admin' },
      body: JSON.stringify({ name: 'b', type: 'openai', url: second.url }),
    });
    expect(created.status).toBe(201);

    const probe = await fetch(`${url}/admin/backends/b/probe`, {
      method: 'POST',
      headers: { authorization: 'Bearer admin' },
    });
    expect(probe.status).toBe(200);
    const probeBody = (await probe.json()) as { healthy: boolean; models: unknown[] };
    expect(probeBody.healthy).toBe(true);
    expect(probeBody.models).toHaveLength(1);

    const models = await fetch(`${url}/v1/models`);
    const modelBody = (await models.json()) as { data: Array<{ id: string }> };
    expect(modelBody.data.map((model) => model.id)).toContain('second-model');

    const chat = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody(),
    });
    expect(chat.status).toBe(200);

    const metrics = await fetch(`${url}/metrics`, {
      headers: { authorization: 'Bearer admin' },
    });
    expect(metrics.status).toBe(200);
    const text = await metrics.text();
    expect(text).toContain('felixia_backend_up{backend="a"} 1');
    expect(text).toContain('felixia_models 2');
    expect(text).toContain('felixia_requests_total{backend="a",outcome="success"} 1');
  });
});
