import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FelixiaConfig } from '../config.js';

function bearer(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

/** Accept both OpenAI-style bearer auth and Anthropic-style x-api-key. */
function presentedKey(req: FastifyRequest): string | undefined {
  const apiKey = req.headers['x-api-key'];
  return bearer(req) ?? (typeof apiKey === 'string' && apiKey.length > 0 ? apiKey : undefined);
}

/** Compare secrets in constant time (hash first so lengths do not leak). */
function secretMatches(presented: string | undefined, expected: string): boolean {
  if (presented === undefined) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

export function isLoopback(ip: string | undefined): boolean {
  if (!ip) return false;
  const normalized = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  return normalized === '127.0.0.1' || normalized === '::1';
}

function reject(reply: FastifyReply, status: number, message: string, code: string): void {
  reply.code(status).send({
    error: { message, type: 'felixia_error', code, param: null },
  });
}

export function apiKeyHook(config: FelixiaConfig) {
  const keys = config.server.apiKeys;
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (keys.length === 0) return;
    const presented = presentedKey(req);
    let ok = false;
    // Compare against every key so the work does not depend on which one matched.
    for (const key of keys) ok = secretMatches(presented, key) || ok;
    if (!ok) reject(reply, 401, 'missing or invalid API key', 'invalid_api_key');
  };
}

export function adminGuard(config: FelixiaConfig) {
  const expected = config.server.adminApiKey;
  const localOnly = config.server.adminLocalOnly;
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (localOnly && !isLoopback(req.ip)) {
      reject(reply, 403, 'admin API is local-only', 'admin_forbidden');
      return;
    }
    if (expected && !secretMatches(bearer(req), expected)) {
      reject(reply, 401, 'missing or invalid admin API key', 'invalid_admin_api_key');
    }
  };
}
