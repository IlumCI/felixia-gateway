import { describe, expect, it } from 'vitest';
import { DispatcherPool, matchesNoProxy } from '../src/dispatchers.js';

describe('matchesNoProxy', () => {
  it('matches exact hosts, suffixes and wildcards', () => {
    expect(matchesNoProxy('example.com', ['example.com'])).toBe(true);
    expect(matchesNoProxy('api.example.com', ['example.com'])).toBe(true);
    expect(matchesNoProxy('api.example.com', ['.example.com'])).toBe(true);
    expect(matchesNoProxy('api.example.com', ['*.example.com'])).toBe(true);
    expect(matchesNoProxy('127.0.0.1', ['127.0.0.1'])).toBe(true);
    expect(matchesNoProxy('anything', ['*'])).toBe(true);
    expect(matchesNoProxy('example.org', ['example.com'])).toBe(false);
    expect(matchesNoProxy('notexample.com', ['example.com'])).toBe(false);
  });
});

describe('DispatcherPool', () => {
  it('shares one dispatcher per proxy', async () => {
    const pool = new DispatcherPool({
      connectTimeoutMs: 1000,
      proxyUrl: 'http://127.0.0.1:9',
    });
    expect(pool.get('a.example')).toBe(pool.get('b.example'));
    await pool.closeAll();
  });

  it('uses the direct agent for noProxy hosts', async () => {
    const pool = new DispatcherPool({
      connectTimeoutMs: 1000,
      proxyUrl: 'http://127.0.0.1:9',
      noProxy: ['localhost', '127.0.0.1'],
    });
    const proxied = pool.get('example.com');
    const direct = pool.get('localhost');
    expect(direct).not.toBe(proxied);
    expect(pool.get('127.0.0.1')).toBe(direct);
    await pool.closeAll();
  });

  it('honours a per-backend proxy override', async () => {
    const pool = new DispatcherPool({ connectTimeoutMs: 1000 });
    const direct = pool.get('example.com');
    const proxied = pool.get('example.com', 'socks5://127.0.0.1:9050');
    expect(proxied).not.toBe(direct);
    await pool.closeAll();
  });
});
