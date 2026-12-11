import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import {
  connect as netConnect,
  createServer as createNetServer,
  type Socket,
} from 'node:net';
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

async function startBackend() {
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model: string };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: `served by ${body.model}` } }],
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
    port: address.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal HTTP CONNECT proxy; maps backend.invalid to loopback. */
async function startConnectProxy(options: { reject?: boolean } = {}) {
  const connects: string[] = [];
  const server = createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket: Socket, head: Buffer) => {
    const target = req.url ?? '';
    connects.push(target);
    if (options.reject) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const [host, port] = target.split(':');
    const targetHost = host === 'backend.invalid' ? '127.0.0.1' : host;
    const upstream = netConnect(Number(port), targetHost, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    connects,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Minimal no-auth SOCKS5 server; maps backend.invalid to loopback. */
async function startSocks5Proxy() {
  const targets: string[] = [];
  const server = createNetServer((socket) => {
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'request' | 'pipe' = 'greeting';
    socket.on('error', () => socket.destroy());
    socket.on('data', (chunk) => {
      if (stage === 'pipe') return;
      buffer = Buffer.concat([buffer, chunk]);

      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const methods = buffer[1]!;
        if (buffer.length < 2 + methods) return;
        buffer = buffer.subarray(2 + methods);
        socket.write(Buffer.from([0x05, 0x00])); // no auth
        stage = 'request';
      }

      if (stage === 'request') {
        if (buffer.length < 5) return;
        const atyp = buffer[3]!;
        let host: string;
        let offset: number;
        if (atyp === 0x01) {
          if (buffer.length < 10) return;
          host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
          offset = 8;
        } else if (atyp === 0x03) {
          const length = buffer[4]!;
          if (buffer.length < 5 + length + 2) return;
          host = buffer.subarray(5, 5 + length).toString('utf8');
          offset = 5 + length;
        } else {
          socket.destroy();
          return;
        }
        const port = buffer.readUInt16BE(offset);
        targets.push(`${host}:${port}`);
        const targetHost = host === 'backend.invalid' ? '127.0.0.1' : host;
        stage = 'pipe';
        const upstream = netConnect(port, targetHost, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          const rest = buffer.subarray(offset + 2);
          if (rest.length > 0) upstream.write(rest);
          buffer = Buffer.alloc(0);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on('error', () => socket.destroy());
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  return {
    url: `socks5://127.0.0.1:${address.port}`,
    targets,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startService(
  backends: Array<{ name: string; url: string }>,
  proxy?: { url: string; noProxy?: string[] },
): Promise<{ service: FelixiaService; url: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'felixia-fwd-'));
  const config = ConfigSchema.parse({
    server: { host: '127.0.0.1', port: 0 },
    storage: { driver: 'json', dir },
    polling: { intervalMs: 60_000 },
    routing: { connectTimeoutMs: 1000 },
    ...(proxy ? { proxy } : {}),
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

function chat(url: string): Promise<Response> {
  return fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', messages: [] }),
  });
}

describe('egress proxy support', () => {
  it('routes probes and inference through an HTTP CONNECT proxy', async () => {
    const backend = await startBackend();
    cleanups.push(backend.close);
    const proxy = await startConnectProxy();
    cleanups.push(proxy.close);
    const { url } = await startService(
      [{ name: 'a', url: `http://backend.invalid:${backend.port}` }],
      { url: proxy.url },
    );

    const res = await chat(url);
    expect(res.status).toBe(200);
    expect(proxy.connects).toContain(`backend.invalid:${backend.port}`);
  });

  it('bypasses the proxy for noProxy hosts', async () => {
    const backend = await startBackend();
    cleanups.push(backend.close);
    const proxy = await startConnectProxy({ reject: true });
    cleanups.push(proxy.close);
    const { url } = await startService(
      [{ name: 'a', url: `http://127.0.0.1:${backend.port}` }],
      { url: proxy.url, noProxy: ['127.0.0.1'] },
    );

    const res = await chat(url);
    expect(res.status).toBe(200);
    expect(proxy.connects).toHaveLength(0);
  });

  it('routes probes and inference through a SOCKS5 proxy', async () => {
    const backend = await startBackend();
    cleanups.push(backend.close);
    const socks = await startSocks5Proxy();
    cleanups.push(socks.close);
    const { url } = await startService(
      [{ name: 'a', url: `http://backend.invalid:${backend.port}` }],
      { url: socks.url },
    );

    const res = await chat(url);
    expect(res.status).toBe(200);
    expect(socks.targets).toContain(`backend.invalid:${backend.port}`);
  });
});
