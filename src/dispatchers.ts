import {
  Agent,
  ProxyAgent,
  Socks5ProxyAgent,
  type Dispatcher,
} from 'undici';

/**
 * NO_PROXY-style matching: exact host, parent domain ("example.com" matches
 * "a.example.com"), leading-dot or wildcard suffix, or "*" for everything.
 */
export function matchesNoProxy(hostname: string, patterns: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern === host) return true;
    const normalized = pattern.startsWith('*.') ? pattern.slice(1) : pattern;
    const suffix = normalized.startsWith('.') ? normalized : `.${normalized}`;
    if (host.endsWith(suffix)) return true;
  }
  return false;
}

export interface DispatcherPoolOptions {
  connectTimeoutMs: number;
  proxyUrl?: string;
  noProxy?: readonly string[];
}

/**
 * Shares one undici dispatcher per proxy (or one direct agent), so hundreds
 * of backends do not open hundreds of connection pools. Supports HTTP(S)
 * CONNECT proxies and SOCKS5 (including Tor at socks5://127.0.0.1:9050).
 */
export class DispatcherPool {
  private readonly pool = new Map<string, Dispatcher>();

  constructor(private readonly options: DispatcherPoolOptions) {}

  get(hostname: string, backendProxy?: string): Dispatcher {
    const proxyUrl = backendProxy ?? this.options.proxyUrl;
    const proxied =
      proxyUrl !== undefined &&
      proxyUrl !== '' &&
      !matchesNoProxy(hostname, this.options.noProxy ?? []);
    const key = proxied ? proxyUrl : 'direct';
    let dispatcher = this.pool.get(key);
    if (!dispatcher) {
      dispatcher = this.create(proxied ? proxyUrl : undefined);
      this.pool.set(key, dispatcher);
    }
    return dispatcher;
  }

  private create(proxyUrl?: string): Dispatcher {
    const timeout = this.options.connectTimeoutMs;
    if (!proxyUrl) {
      return new Agent({
        connections: 32,
        keepAliveTimeout: 60_000,
        connect: { timeout },
      });
    }
    const url = new URL(proxyUrl);
    if (url.protocol === 'socks5:' || url.protocol === 'socks5h:' || url.protocol === 'socks:') {
      return new Socks5ProxyAgent(url, {
        connections: 32,
        ...(url.username ? { username: decodeURIComponent(url.username) } : {}),
        ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
      });
    }
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      return new ProxyAgent({
        uri: proxyUrl,
        proxyTunnel: true,
        connections: 32,
        connect: { timeout },
      });
    }
    throw new Error(
      `unsupported proxy protocol "${url.protocol}" (use http://, https:// or socks5://)`,
    );
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.pool.values()].map((dispatcher) => dispatcher.close()));
    this.pool.clear();
  }
}
