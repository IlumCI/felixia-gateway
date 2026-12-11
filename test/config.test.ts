import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigSchema, loadConfig, parseConfig } from '../src/config.js';

describe('config', () => {
  it('applies defaults', () => {
    const config = parseConfig('backends: []');
    expect(config.server.port).toBe(7070);
    expect(config.server.host).toBe('0.0.0.0');
    expect(config.storage.driver).toBe('auto');
    expect(config.polling.intervalMs).toBe(10_000);
    expect(config.routing.retries).toBe(2);
    expect(config.aliases).toEqual({});
  });

  it('parses a full config', () => {
    const config = parseConfig(`
server:
  port: 8080
  apiKeys: [secret]
backends:
  - name: llama-a
    type: llama.cpp
    url: http://10.0.0.2:8080
  - name: ollama-b
    type: ollama
    url: http://10.0.0.3:11434
aliases:
  fast: llama3.2
`);
    expect(config.server.port).toBe(8080);
    expect(config.backends).toHaveLength(2);
    expect(config.backends[0]?.type).toBe('llama.cpp');
    expect(config.aliases.fast).toBe('llama3.2');
  });

  it('rejects invalid urls', () => {
    expect(() =>
      ConfigSchema.parse({ backends: [{ name: 'x', url: 'not a url' }] }),
    ).toThrow();
  });

  it('rejects duplicate backend names', () => {
    expect(() =>
      parseConfig(`
backends:
  - name: dup
    url: http://127.0.0.1:8080
  - name: dup
    url: http://127.0.0.1:8081
`),
    ).toThrow(/duplicate backend name/);
  });

  it('parses proxy and privacy settings', () => {
    const config = parseConfig(`
proxy:
  url: socks5://127.0.0.1:9050
  noProxy: [localhost]
privacy:
  forwardUserField: true
backends:
  - name: proxied
    url: http://10.0.0.2:8080
    proxy: http://127.0.0.1:8080
`);
    expect(config.proxy.url).toBe('socks5://127.0.0.1:9050');
    expect(config.proxy.noProxy).toEqual(['localhost']);
    expect(config.privacy.forwardUserField).toBe(true);
    expect(config.backends[0]?.proxy).toBe('http://127.0.0.1:8080');
  });

  it('rejects unsupported proxy protocols', () => {
    expect(() => parseConfig('proxy:\n  url: ftp://127.0.0.1:21\n')).toThrow(/proxy must use/);
  });

  it('parses inbound TLS settings', () => {
    const config = parseConfig(`
server:
  tls:
    keyFile: ./certs/key.pem
    certFile: ./certs/cert.pem
`);
    expect(config.server.tls?.keyFile).toBe('./certs/key.pem');
    expect(config.server.tls?.certFile).toBe('./certs/cert.pem');
  });

  it('expands ${ENV} variables when loading a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'felixia-config-'));
    const file = join(dir, 'felixia.yaml');
    await writeFile(file, 'server:\n  apiKeys: ["${FELIXIA_TEST_KEY}"]\n');
    process.env.FELIXIA_TEST_KEY = 'sekret';
    try {
      const config = await loadConfig(file);
      expect(config.server.apiKeys).toEqual(['sekret']);
    } finally {
      delete process.env.FELIXIA_TEST_KEY;
    }
    await expect(loadConfig(file)).rejects.toThrow(/FELIXIA_TEST_KEY/);
    await rm(dir, { recursive: true, force: true });
  });
});
