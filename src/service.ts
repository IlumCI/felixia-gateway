import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import type { ServerOptions as HttpsServerOptions } from 'node:https';
import type { FastifyInstance } from 'fastify';
import { BackendRegistry } from './backends/registry.js';
import { Catalog } from './catalog/catalog.js';
import type { FelixiaConfig } from './config.js';
import { FunctionalChecker } from './healthcheck.js';
import { Metrics } from './metrics.js';
import { Poller } from './poller.js';
import { Scheduler } from './routing/scheduler.js';
import { openStore } from './store/index.js';
import { Snapshotter, type LogLike } from './store/snapshotter.js';
import { SCHEMA_VERSION, type PersistedState, type Store } from './store/store.js';
import { createApp } from './server/app.js';
import type { ProbeResult } from './backends/adapter.js';

export interface ServiceOptions {
  logger?: boolean;
  /** Bind an HTTP listener. Tests can disable this and use `app` directly. */
  listen?: boolean;
  /** Start the background probe loop. Tests can probe manually instead. */
  polling?: boolean;
}

/**
 * Wires registry, catalog, scheduler, poller, persistence and the HTTP app
 * into one startable service.
 */
export class FelixiaService {
  readonly registry: BackendRegistry;
  readonly catalog: Catalog;
  readonly scheduler: Scheduler;
  readonly metrics = new Metrics();

  private readonly startedAt = Date.now();
  private readonly logProxy: LogLike = {
    warn: (obj, msg) => {
      if (this.appInstance) this.appInstance.log.warn(obj, msg);
      else console.warn(msg ?? '', obj);
    },
  };
  private poller: Poller | undefined;
  private checker: FunctionalChecker | undefined;
  private store: Store | undefined;
  private snapshotter: Snapshotter | undefined;
  private appInstance: FastifyInstance | undefined;

  constructor(
    readonly config: FelixiaConfig,
    private readonly options: ServiceOptions = {},
  ) {
    this.registry = new BackendRegistry({
      connectTimeoutMs: config.routing.connectTimeoutMs,
      breakerFailures: config.routing.breakerFailures,
      breakerCooldownMs: config.routing.breakerCooldownMs,
      proxyUrl: config.proxy.url,
      noProxy: config.proxy.noProxy,
    });
    this.catalog = new Catalog();
    this.scheduler = new Scheduler();
    for (const backend of config.backends) this.registry.add(backend);
  }

  async start(): Promise<void> {
    this.warnAboutExposure();
    this.store = await openStore(this.config.storage.driver, this.config.storage.dir);
    const persisted = await this.store.load();
    if (persisted) {
      for (const backend of persisted.backends) {
        if (!this.registry.get(backend.name)) this.registry.add(backend);
      }
      this.catalog.hydrate(
        persisted.models.map((model) => ({
          backend: model.backend,
          modelId: model.modelId,
          capabilities: model.capabilities,
          contextLength: model.contextLength,
          lastSeen: model.lastSeen,
        })),
      );
      for (const [alias, target] of Object.entries(persisted.aliases)) {
        this.catalog.setAlias(alias, target);
      }
    }
    for (const [alias, target] of Object.entries(this.config.aliases)) {
      this.catalog.setAlias(alias, target);
    }

    this.snapshotter = new Snapshotter(
      this.store,
      () => this.buildState(),
      this.logProxy,
    );

    this.poller = new Poller({
      registry: this.registry,
      catalog: this.catalog,
      config: this.config,
      log: this.logProxy,
      onCatalogChange: () => this.snapshotter?.schedule(),
    });

    this.checker = new FunctionalChecker({
      registry: this.registry,
      config: this.config,
      log: this.logProxy,
      metrics: this.metrics,
    });

    const https = await this.loadTlsOptions();

    this.appInstance = await createApp({
      config: this.config,
      registry: this.registry,
      catalog: this.catalog,
      scheduler: this.scheduler,
      metrics: this.metrics,
      https,
      probeNow: (name) => this.probeNow(name),
      scheduleProbe: (name) => {
        this.poller?.schedule(name, 0);
        this.checker?.schedule(name, 0);
      },
      runCheck: (name) => this.checker?.runNow(name) ?? Promise.resolve(),
      persist: () => this.snapshotter?.schedule(),
      startedAt: this.startedAt,
      storeKind: () => this.store?.kind ?? 'none',
      logger: this.options.logger ?? true,
    });

    if (this.options.polling !== false) {
      this.poller.start();
      this.checker.start();
    }

    if (this.options.listen !== false) {
      await this.appInstance.listen({
        host: this.config.server.host,
        port: this.config.server.port,
      });
    }
  }

  probeNow(name: string): Promise<ProbeResult | undefined> {
    if (!this.poller) return Promise.resolve(undefined);
    return this.poller.probeNow(name);
  }

  async probeOnce(): Promise<void> {
    for (const backend of this.registry.list()) {
      if (backend.config.enabled) await this.probeNow(backend.name);
    }
  }

  get app(): FastifyInstance {
    if (!this.appInstance) throw new Error('service not started');
    return this.appInstance;
  }

  get isTls(): boolean {
    return this.config.server.tls !== undefined;
  }

  address(): AddressInfo | string | null {
    return this.appInstance?.server.address() ?? null;
  }

  async stop(): Promise<void> {
    this.poller?.stop();
    this.checker?.stop();
    await this.appInstance?.close();
    // Flush the snapshot while the registry/catalog are still populated.
    await this.snapshotter?.close();
    await this.registry.closeAll();
    await this.store?.close();
    this.appInstance = undefined;
  }

  private async loadTlsOptions(): Promise<HttpsServerOptions | undefined> {
    const tls = this.config.server.tls;
    if (!tls) return undefined;
    const [key, cert, ca] = await Promise.all([
      readFile(tls.keyFile),
      readFile(tls.certFile),
      tls.caFile ? readFile(tls.caFile) : Promise.resolve(undefined),
    ]);
    return { key, cert, ca, passphrase: tls.passphrase };
  }

  private warnAboutExposure(): void {
    const plaintext = this.registry
      .list()
      .filter((backend) => backend.config.url.startsWith('http://'));
    if (plaintext.length > 0) {
      this.logProxy.warn(
        { count: plaintext.length },
        'some backends use plaintext http://; prompts and completions are sent unencrypted to them',
      );
    }
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(this.config.server.host);
    if (!loopback && this.config.server.apiKeys.length === 0) {
      this.logProxy.warn(
        { host: this.config.server.host },
        'the OpenAI API is unauthenticated; set server.apiKeys or bind to localhost',
      );
    }
    if (!loopback && !this.config.server.adminApiKey) {
      this.logProxy.warn(
        { host: this.config.server.host },
        'the admin API is unauthenticated; set server.adminApiKey',
      );
    }
  }

  private buildState(): PersistedState {
    return {
      schemaVersion: SCHEMA_VERSION,
      backends: this.registry.list().map((backend) => backend.config),
      models: this.catalog.snapshot(),
      aliases: this.catalog.aliasEntries(),
    };
  }
}
