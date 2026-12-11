import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AnthropicStreamTranslator,
  translateAnthropicRequest,
  translateAnthropicResponse,
} from '../src/anthropic/translate.js';
import { ConfigSchema } from '../src/config.js';
import { FelixiaService } from '../src/service.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('translateAnthropicRequest', () => {
  it('converts system, messages and sampling params', () => {
    const out = translateAnthropicRequest(
      {
        model: 'claude-x',
        max_tokens: 100,
        temperature: 0.2,
        system: [{ type: 'text', text: 'be nice' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        stop_sequences: ['END'],
      },
      'native-model',
    );
    expect(out.model).toBe('native-model');
    expect(out.messages).toEqual([
      { role: 'system', content: 'be nice' },
      { role: 'user', content: 'hello' },
    ]);
    expect(out.max_tokens).toBe(100);
    expect(out.temperature).toBe(0.2);
    expect(out.stop).toEqual(['END']);
  });

  it('converts tools, tool_use and tool_result', () => {
    const out = translateAnthropicRequest(
      {
        model: 'm',
        max_tokens: 10,
        tools: [
          {
            name: 'read_file',
            description: 'read',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        tool_choice: { type: 'tool', name: 'read_file' },
        messages: [
          { role: 'user', content: 'read a.txt' },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: 'reading' },
              { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.txt' } },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file contents' }],
          },
        ],
      },
      'native',
    );
    expect(out.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'read',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ]);
    expect(out.tool_choice).toEqual({ type: 'function', function: { name: 'read_file' } });
    expect(out.messages[1]).toMatchObject({
      role: 'assistant',
      tool_calls: [
        {
          id: 'toolu_1',
          type: 'function',
          function: { name: 'read_file', arguments: '{"path":"a.txt"}' },
        },
      ],
    });
    expect(out.messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_1',
      content: 'file contents',
    });
  });
});

describe('translateAnthropicResponse', () => {
  it('maps text, tool calls, stop reason and usage', () => {
    const out = translateAnthropicResponse(
      {
        id: 'chatcmpl-1',
        choices: [
          {
            message: {
              content: 'hi',
              tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"x":1}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 3 },
      },
      'claude-x',
    );
    expect(out.type).toBe('message');
    expect(out.stop_reason).toBe('tool_use');
    expect(out.content).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'tool_use', id: 'call_1', name: 'f', input: { x: 1 } },
    ]);
    expect(out.usage).toEqual({ input_tokens: 7, output_tokens: 3 });
  });
});

describe('AnthropicStreamTranslator', () => {
  it('emits the Anthropic text event sequence', () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const translator = new AnthropicStreamTranslator((event, data) => events.push([event, data]));
    translator.onOpenAiChunk({ id: 'x', model: 'm', choices: [{ delta: { content: 'Hel' } }] });
    translator.onOpenAiChunk({
      id: 'x',
      model: 'm',
      choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    });
    translator.finish();

    expect(events.map(([name]) => name)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    const deltas = events
      .filter(([name]) => name === 'content_block_delta')
      .map(([, data]) => (data.delta as { text: string }).text);
    expect(deltas.join('')).toBe('Hello');
    expect(events.at(-2)?.[1]).toMatchObject({
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 2 },
    });
  });

  it('emits tool_use blocks with input_json_delta', () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const translator = new AnthropicStreamTranslator((event, data) => events.push([event, data]));
    translator.onOpenAiChunk({
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '' } }],
          },
        },
      ],
    });
    translator.onOpenAiChunk({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
    });
    translator.finish();

    const start = events.find(([name]) => name === 'content_block_start')?.[1];
    expect(start).toMatchObject({
      content_block: { type: 'tool_use', id: 'call_1', name: 'f' },
    });
    const delta = events.find(([name]) => name === 'content_block_delta')?.[1];
    expect(delta).toMatchObject({
      delta: { type: 'input_json_delta', partial_json: '{"a":1}' },
    });
    const messageDelta = events.find(([name]) => name === 'message_delta')?.[1];
    expect(messageDelta).toMatchObject({ delta: { stop_reason: 'tool_use' } });
  });
});

async function startFakeBackend() {
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        stream?: boolean;
        model: string;
      };
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({ id: 'chatcmpl-1', model: body.model, choices: [{ delta: { content: 'Hello' } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ id: 'chatcmpl-1', model: body.model, choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })}\n\n`,
        );
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'Hello there' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startService(backendUrl: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-anthropic-'));
  const config = ConfigSchema.parse({
    server: { host: '127.0.0.1', port: 0 },
    storage: { driver: 'json', dir },
    polling: { intervalMs: 60_000 },
    backends: [{ name: 'a', url: backendUrl }],
  });
  const service = new FelixiaService(config, { logger: false, polling: false });
  await service.start();
  await service.probeOnce();
  const address = service.address() as AddressInfo;
  cleanups.push(async () => {
    await service.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${address.port}`;
}

function anthropicBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: 'test-model',
    max_tokens: 16,
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  });
}

describe('/v1/messages compatibility', () => {
  it('translates a non-streaming completion', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const url = await startService(backend.url);
    const res = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: anthropicBody(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.type).toBe('message');
    expect(body.role).toBe('assistant');
    expect(body.content).toEqual([{ type: 'text', text: 'Hello there' }]);
    expect(body.stop_reason).toBe('end_turn');
    expect(body.usage).toEqual({ input_tokens: 3, output_tokens: 2 });
  });

  it('translates a streaming completion into Anthropic SSE', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const url = await startService(backend.url);
    const res = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: anthropicBody({ stream: true }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: message_start');
    expect(text).toContain('event: content_block_start');
    expect(text).toContain('"text":"Hello"');
    expect(text).toContain('event: message_delta');
    expect(text).toContain('event: message_stop');
  });

  it('accepts x-api-key authentication', async () => {
    const backend = await startFakeBackend();
    cleanups.push(backend.close);
    const dir = await mkdtemp(join(tmpdir(), 'felixia-anthropic-auth-'));
    const config = ConfigSchema.parse({
      server: { host: '127.0.0.1', port: 0, apiKeys: ['secret'] },
      storage: { driver: 'json', dir },
      polling: { intervalMs: 60_000 },
      backends: [{ name: 'a', url: backend.url }],
    });
    const service = new FelixiaService(config, { logger: false, polling: false });
    await service.start();
    await service.probeOnce();
    const address = service.address() as AddressInfo;
    cleanups.push(async () => {
      await service.stop();
      await rm(dir, { recursive: true, force: true });
    });
    const url = `http://127.0.0.1:${address.port}`;

    const unauthorized = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: anthropicBody(),
    });
    expect(unauthorized.status).toBe(401);

    const authorized = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'secret' },
      body: anthropicBody(),
    });
    expect(authorized.status).toBe(200);
  });
});
