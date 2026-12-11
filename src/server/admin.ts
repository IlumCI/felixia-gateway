import type { FastifyInstance } from 'fastify';
import type { BackendRegistry, BackendRuntime } from '../backends/registry.js';
import type { Catalog } from '../catalog/catalog.js';
import type { ProbeResult } from '../backends/adapter.js';
import { BackendConfigSchema } from '../config.js';
import { VERSION } from '../version.js';

export interface AdminDeps {
  registry: BackendRegistry;
  catalog: Catalog;
  probeNow: (name: string) => Promise<ProbeResult | undefined>;
  scheduleProbe: (name: string) => void;
  runCheck: (name: string) => Promise<void>;
  persist: () => void;
  startedAt: number;
  storeKind: () => string;
}

function describe(backend: BackendRuntime) {
  return {
    name: backend.name,
    type: backend.config.type,
    url: backend.config.url,
    enabled: backend.config.enabled,
    health: backend.health,
    functional: backend.functional ?? null,
    breaker: backend.breaker.state(),
    consecutiveFailures: backend.breaker.consecutiveFailures,
    pending: backend.pending,
  };
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): void {
  app.get('/admin/backends', async () => deps.registry.list().map(describe));

  app.post('/admin/backends', async (req, reply) => {
    const parsed = BackendConfigSchema.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({
        error: {
          message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
          type: 'felixia_error',
          code: 'invalid_backend',
          param: null,
        },
      });
      return;
    }
    try {
      const runtime = deps.registry.add(parsed.data);
      deps.scheduleProbe(runtime.name);
      deps.persist();
      reply.code(201).send(describe(runtime));
    } catch (err) {
      reply.code(409).send({
        error: { message: (err as Error).message, type: 'felixia_error', code: 'backend_exists', param: null },
      });
    }
  });

  app.patch('/admin/backends/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!deps.registry.get(name)) {
      reply.code(404).send({
        error: { message: `unknown backend: ${name}`, type: 'felixia_error', code: 'backend_not_found', param: null },
      });
      return;
    }
    const parsed = BackendConfigSchema.omit({ name: true }).partial().safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({
        error: {
          message: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
          type: 'felixia_error',
          code: 'invalid_backend',
          param: null,
        },
      });
      return;
    }
    const runtime = deps.registry.update(name, parsed.data);
    deps.scheduleProbe(runtime.name);
    deps.persist();
    reply.send(describe(runtime));
  });

  app.delete('/admin/backends/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!deps.registry.remove(name)) {
      reply.code(404).send({
        error: { message: `unknown backend: ${name}`, type: 'felixia_error', code: 'backend_not_found', param: null },
      });
      return;
    }
    deps.catalog.removeBackend(name);
    deps.persist();
    reply.code(204).send();
  });

  app.post('/admin/backends/:name/probe', async (req, reply) => {
    const { name } = req.params as { name: string };
    if (!deps.registry.get(name)) {
      reply.code(404).send({
        error: { message: `unknown backend: ${name}`, type: 'felixia_error', code: 'backend_not_found', param: null },
      });
      return;
    }
    const result = await deps.probeNow(name);
    reply.send(result ?? { healthy: false, models: [], latencyMs: 0, error: 'probe did not run' });
  });

  app.post('/admin/backends/:name/check', async (req, reply) => {
    const { name } = req.params as { name: string };
    const backend = deps.registry.get(name);
    if (!backend) {
      reply.code(404).send({
        error: { message: `unknown backend: ${name}`, type: 'felixia_error', code: 'backend_not_found', param: null },
      });
      return;
    }
    await deps.runCheck(name);
    reply.send(backend.functional ?? { results: [] });
  });

  app.get('/admin/models', async () =>
    deps.catalog.list().map((entry) => ({
      id: entry.id,
      replicas: [...entry.replicas.values()].map((replica) => ({
        backend: replica.backend,
        modelId: replica.modelId,
        capabilities: [...replica.capabilities],
        contextLength: replica.contextLength,
        lastSeen: replica.lastSeen,
      })),
    })),
  );

  app.get('/admin/status', async () => {
    const modelCounts = new Map<string, number>();
    for (const entry of deps.catalog.list()) {
      for (const replica of entry.replicas.values()) {
        modelCounts.set(replica.backend, (modelCounts.get(replica.backend) ?? 0) + 1);
      }
    }
    return {
      version: VERSION,
      uptimeMs: Date.now() - deps.startedAt,
      store: deps.storeKind(),
      models: deps.catalog.list().length,
      backends: deps.registry.list().map((backend) => ({
        name: backend.name,
        healthy: backend.health.healthy,
        breaker: backend.breaker.state(),
        pending: backend.pending,
        models: modelCounts.get(backend.name) ?? 0,
        lastProbeAt: backend.health.lastProbeAt,
        error: backend.health.error,
        functional: backend.functional ?? null,
      })),
    };
  });

  app.get('/admin/aliases', async () => deps.catalog.aliasEntries());

  app.put('/admin/aliases', async (req, reply) => {
    const body = req.body as { aliases?: Record<string, string> } | undefined;
    if (!body || typeof body.aliases !== 'object' || body.aliases === null) {
      reply.code(400).send({
        error: { message: 'body must be {"aliases": {"alias": "target"}}', type: 'felixia_error', code: 'invalid_aliases', param: null },
      });
      return;
    }
    for (const [alias, target] of Object.entries(body.aliases)) {
      if (typeof target !== 'string') continue;
      deps.catalog.setAlias(alias, target);
    }
    deps.persist();
    reply.send(deps.catalog.aliasEntries());
  });

  app.delete('/admin/aliases/:alias', async (req, reply) => {
    const { alias } = req.params as { alias: string };
    if (!deps.catalog.deleteAlias(alias)) {
      reply.code(404).send({
        error: { message: `unknown alias: ${alias}`, type: 'felixia_error', code: 'alias_not_found', param: null },
      });
      return;
    }
    deps.persist();
    reply.code(204).send();
  });
}
