import type { FastifyInstance } from 'fastify';
import { handleAnthropicMessages } from '../anthropic/messages.js';
import type { Catalog } from '../catalog/catalog.js';
import { handleProxy, type ProxyDeps } from '../proxy/upstream.js';

const PROXY_PATHS = ['/v1/chat/completions', '/v1/completions', '/v1/embeddings'] as const;

export function registerApiRoutes(
  app: FastifyInstance,
  catalog: Catalog,
  proxy: ProxyDeps,
): void {
  app.get('/v1/models', async () => ({
    object: 'list',
    data: catalog.list().map((entry) => ({
      id: entry.id,
      object: 'model',
      created: 0,
      owned_by: 'felixia',
      felixia: { replicas: entry.replicas.size },
    })),
  }));

  for (const path of PROXY_PATHS) {
    app.post(path, (req, reply) => handleProxy(proxy, req, reply));
  }

  // Anthropic Messages API compatibility (used by Claude Code).
  app.post('/v1/messages', (req, reply) => handleAnthropicMessages(proxy, req, reply));
  app.post('/v1/messages/count_tokens', async (req) => {
    const chars = JSON.stringify(req.body ?? {}).length;
    return { input_tokens: Math.max(1, Math.ceil(chars / 4)) };
  });
}
