import Fastify, { type FastifyInstance } from 'fastify';
import type { ServerOptions as HttpsServerOptions } from 'node:https';
import type { BackendRegistry } from '../backends/registry.js';
import type { Catalog } from '../catalog/catalog.js';
import type { FelixiaConfig } from '../config.js';
import type { Metrics } from '../metrics.js';
import type { Scheduler } from '../routing/scheduler.js';
import { VERSION } from '../version.js';
import { registerAdminRoutes, type AdminDeps } from './admin.js';
import { registerApiRoutes } from './api.js';
import { adminGuard, apiKeyHook } from './auth.js';

export interface AppDeps extends AdminDeps {
  config: FelixiaConfig;
  registry: BackendRegistry;
  catalog: Catalog;
  scheduler: Scheduler;
  metrics: Metrics;
  /** HTTPS server options when inbound TLS is configured. */
  https?: HttpsServerOptions;
  logger?: boolean;
}

export async function createApp(deps: AppDeps): Promise<FastifyInstance> {
  const options = {
    logger: deps.logger ?? true,
    bodyLimit: deps.config.server.bodyLimitBytes,
    trustProxy: deps.config.server.trustProxy,
  };
  const app: FastifyInstance = deps.https
    ? Fastify({ ...options, https: deps.https })
    : Fastify(options);

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    req.log.error({ err }, 'request error');
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    void reply.code(status).send({
      error: {
        message: err.message,
        type: 'felixia_error',
        code: 'request_error',
        param: null,
      },
    });
  });

  app.get('/health', async () => ({ status: 'ok', version: VERSION }));

  await app.register(async (scope) => {
    scope.addHook('onRequest', apiKeyHook(deps.config));
    registerApiRoutes(scope, deps.catalog, {
      registry: deps.registry,
      catalog: deps.catalog,
      scheduler: deps.scheduler,
      config: deps.config,
      log: scope.log,
      metrics: deps.metrics,
    });
  });

  await app.register(async (scope) => {
    scope.addHook('onRequest', adminGuard(deps.config));
    registerAdminRoutes(scope, deps);
    scope.get('/metrics', async (_req, reply) => {
      void reply.type('text/plain; version=0.0.4; charset=utf-8');
      return deps.metrics.render(deps.registry, deps.catalog);
    });
  });

  return app;
}
