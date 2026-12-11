import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, fetch as undiciFetch } from 'undici';
import selfsigned from 'selfsigned';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { FelixiaService } from '../src/service.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('inbound TLS', () => {
  it('serves the API over HTTPS when TLS is configured', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'felixia-tls-'));
    const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }]);
    const keyFile = join(dir, 'key.pem');
    const certFile = join(dir, 'cert.pem');
    await writeFile(keyFile, pems.private);
    await writeFile(certFile, pems.cert);

    const config = ConfigSchema.parse({
      server: { host: '127.0.0.1', port: 0, tls: { keyFile, certFile } },
      storage: { driver: 'json', dir },
      backends: [],
    });
    const service = new FelixiaService(config, { logger: false, polling: false });
    await service.start();
    const address = service.address() as AddressInfo;
    const dispatcher = new Agent({ connect: { rejectUnauthorized: false } });
    cleanups.push(async () => {
      await dispatcher.close();
      await service.stop();
      await rm(dir, { recursive: true, force: true });
    });

    expect(service.isTls).toBe(true);
    const res = await undiciFetch(`https://127.0.0.1:${address.port}/health`, { dispatcher });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe('ok');
  });

  it('fails clearly when the certificate files are missing', async () => {
    const config = ConfigSchema.parse({
      server: {
        host: '127.0.0.1',
        port: 0,
        tls: { keyFile: 'does-not-exist-key.pem', certFile: 'does-not-exist-cert.pem' },
      },
    });
    const service = new FelixiaService(config, { logger: false, polling: false });
    await expect(service.start()).rejects.toThrow();
  });
});
