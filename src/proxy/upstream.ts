import { request, type Dispatcher } from 'undici';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { BackendRegistry, BackendRuntime } from '../backends/registry.js';
import type { Catalog } from '../catalog/catalog.js';
import type { FelixiaConfig } from '../config.js';
import { errorMessage } from '../backends/adapter.js';
import type { Metrics } from '../metrics.js';
import type { LogLike } from '../store/snapshotter.js';
import type { RoutableReplica, Scheduler } from '../routing/scheduler.js';

export interface ProxyDeps {
  registry: BackendRegistry;
  catalog: Catalog;
  scheduler: Scheduler;
  config: FelixiaConfig;
  log: LogLike;
  metrics: Metrics;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
]);

export function filterResponseHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

export function sendError(
  reply: FastifyReply,
  status: number,
  message: string,
  code = 'felixia_error',
): void {
  reply.code(status).send({
    error: { message, type: 'felixia_error', code, param: null },
  });
}

function isRetryable(status: number): boolean {
  return status >= 500 || status === 404 || status === 408 || status === 429;
}

function sendUpstreamError(reply: FastifyReply, status: number, text: string): void {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (payload && typeof payload === 'object' && 'error' in payload) {
    reply.code(status).send(payload);
    return;
  }
  sendError(reply, status, text.slice(0, 500) || `upstream returned HTTP ${status}`, 'upstream_error');
}

export function sanitizeRequestBody(
  body: Record<string, unknown>,
  config: FelixiaConfig,
): Record<string, unknown> {
  if (config.privacy.forwardUserField || !('user' in body)) return body;
  const { user: _user, ...rest } = body;
  return rest;
}

export interface ForwardContext {
  reply: FastifyReply;
  backend: BackendRuntime;
}

export interface ForwardPlan {
  /** Path (and query) on the upstream server, e.g. "/v1/chat/completions". */
  path: string;
  /** Build the upstream JSON body for the chosen replica. */
  buildBody: (nativeModelId: string) => Record<string, unknown>;
  /**
   * Consume a successful upstream response. The reply is already hijacked.
   * Return when the response is fully handed off (or fully consumed).
   */
  onSuccess: (res: Dispatcher.ResponseData, context: ForwardContext) => Promise<void> | void;
  /** Optional custom error envelope (e.g. Anthropic-style errors). */
  errorBody?: (status: number, message: string, code: string) => unknown;
}

/**
 * Shared routing engine: picks a replica, forwards the request, retries other
 * replicas only while nothing has been written to the client, and hands a
 * successful response to the plan.
 */
export async function forwardRequest(
  deps: ProxyDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  plan: ForwardPlan,
): Promise<void> {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendError(reply, 400, 'request body must be a JSON object', 'invalid_request');
    return;
  }
  const modelName = (body as Record<string, unknown>).model;
  if (typeof modelName !== 'string' || modelName.length === 0) {
    sendError(reply, 400, 'model is required', 'invalid_request');
    return;
  }
  const entry = deps.catalog.resolve(modelName);
  if (!entry || entry.replicas.size === 0) {
    sendError(reply, 404, `model not found: ${modelName}`, 'model_not_found');
    return;
  }

  const fail = (status: number, message: string, code: string): void => {
    if (plan.errorBody) reply.code(status).send(plan.errorBody(status, message, code));
    else sendError(reply, status, message, code);
  };

  const candidates: RoutableReplica[] = [];
  for (const replica of entry.replicas.values()) {
    const backend = deps.registry.get(replica.backend);
    if (backend) candidates.push({ replica, backend });
  }

  const attempted = new Set<string>();
  const maxAttempts = 1 + deps.config.routing.retries;
  let lastError = 'no backend available';

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const remaining = candidates.filter((candidate) => !attempted.has(candidate.backend.name));
    const picked = deps.scheduler.pick(entry, remaining);
    if (!picked) break;
    attempted.add(picked.backend.name);
    if (!picked.backend.breaker.acquire()) continue;
    picked.backend.pending += 1;

    const controller = new AbortController();
    const onClientClose = (): void => controller.abort();
    reply.raw.on('close', onClientClose);
    let pendingReleased = false;
    const releasePending = (): void => {
      if (pendingReleased) return;
      pendingReleased = true;
      picked.backend.pending = Math.max(0, picked.backend.pending - 1);
      reply.raw.off('close', onClientClose);
    };

    try {
      const url = new URL(picked.backend.config.url.replace(/\/+$/, '') + plan.path);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'user-agent': 'felixia',
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : 'application/json',
        ...picked.backend.config.headers,
      };
      if (picked.backend.config.apiKey) {
        headers.authorization = `Bearer ${picked.backend.config.apiKey}`;
      }

      const res = await request(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(plan.buildBody(picked.replica.modelId)),
        dispatcher: picked.backend.dispatcher,
        signal: controller.signal,
        headersTimeout: deps.config.routing.headersTimeoutMs,
        bodyTimeout: deps.config.routing.bodyTimeoutMs,
      });

      if (res.statusCode >= 400) {
        const text = await res.body.text().catch(() => '');
        picked.backend.breaker.failure();
        deps.metrics.increment('felixia_requests_total', {
          backend: picked.backend.name,
          outcome: 'error',
        });
        lastError = `backend ${picked.backend.name} returned HTTP ${res.statusCode}`;
        deps.log.warn(
          { backend: picked.backend.name, status: res.statusCode },
          'upstream request failed',
        );
        releasePending();
        if (isRetryable(res.statusCode)) {
          deps.metrics.increment('felixia_retries_total', { backend: picked.backend.name });
          continue;
        }
        sendUpstreamError(reply, res.statusCode, text);
        return;
      }

      picked.backend.breaker.success();
      deps.metrics.increment('felixia_requests_total', {
        backend: picked.backend.name,
        outcome: 'success',
      });

      res.body.once('end', releasePending);
      res.body.once('error', (err: unknown) => {
        deps.log.warn({ backend: picked.backend.name, err }, 'upstream stream error');
        reply.raw.destroy(err instanceof Error ? err : undefined);
        releasePending();
      });
      reply.raw.once('close', releasePending);
      reply.hijack();
      try {
        await plan.onSuccess(res, { reply, backend: picked.backend });
      } catch (err) {
        deps.log.warn({ backend: picked.backend.name, err }, 'failed to handle upstream response');
        reply.raw.destroy();
        releasePending();
      }
      return;
    } catch (err) {
      picked.backend.breaker.failure();
      deps.metrics.increment('felixia_requests_total', {
        backend: picked.backend.name,
        outcome: 'network_error',
      });
      releasePending();
      if (controller.signal.aborted) return;
      lastError = errorMessage(err);
      deps.log.warn({ backend: picked.backend.name, err }, 'backend request failed');
    }
  }

  deps.metrics.increment('felixia_requests_failed_total', { reason: 'no_backend' });
  fail(503, `no healthy backend for model ${modelName}: ${lastError}`, 'backend_unavailable');
}

/** OpenAI-compatible passthrough used by /v1/chat/completions, /completions and /embeddings. */
export async function handleProxy(
  deps: ProxyDeps,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  await forwardRequest(deps, req, reply, {
    path: req.url,
    buildBody: (nativeModelId) => ({
      ...sanitizeRequestBody(req.body as Record<string, unknown>, deps.config),
      model: nativeModelId,
    }),
    onSuccess: (res, { reply: target }) => {
      target.raw.writeHead(res.statusCode, filterResponseHeaders(res.headers));
      res.body.pipe(target.raw);
    },
  });
}
