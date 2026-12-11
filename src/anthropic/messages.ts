import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ProxyDeps } from '../proxy/upstream.js';
import { forwardRequest } from '../proxy/upstream.js';
import {
  AnthropicStreamTranslator,
  translateAnthropicRequest,
  translateAnthropicResponse,
} from './translate.js';

function anthropicError(status: number, message: string): unknown {
  const type =
    status === 400
      ? 'invalid_request_error'
      : status === 401
        ? 'authentication_error'
        : status === 404
          ? 'not_found_error'
          : status === 429
            ? 'rate_limit_error'
            : status >= 500
              ? 'api_error'
              : 'invalid_request_error';
  return { type: 'error', error: { type, message } };
}

/**
 * Anthropic Messages API compatibility (`POST /v1/messages`), translated to
 * OpenAI chat completions on the backends. Lets Claude Code point at Felixia.
 */
export async function handleAnthropicMessages(
  deps: ProxyDeps,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const wantsStream = body.stream === true;
  const requestedModel = typeof body.model === 'string' ? body.model : '';

  await forwardRequest(deps, req, reply, {
    path: '/v1/chat/completions',
    errorBody: (status, message) => anthropicError(status, message),
    buildBody: (nativeModelId) => translateAnthropicRequest(body, nativeModelId),
    onSuccess: async (res, { reply: target }) => {
      if (wantsStream) {
        target.raw.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const translator = new AnthropicStreamTranslator((event, data) => {
          target.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        });
        for await (const chunk of parseOpenAiSse(res.body)) {
          translator.onOpenAiChunk(chunk);
        }
        translator.finish();
        target.raw.end();
        return;
      }

      const text = await res.body.text();
      let openai: Record<string, unknown> = {};
      try {
        openai = JSON.parse(text) as Record<string, unknown>;
      } catch {
        target.raw.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        target.raw.end(
          JSON.stringify(anthropicError(502, 'backend returned a non-JSON response')),
        );
        return;
      }
      const translated = translateAnthropicResponse(openai, requestedModel);
      target.raw.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      target.raw.end(JSON.stringify(translated));
    },
  });
}

async function* parseOpenAiSse(
  body: AsyncIterable<Buffer | string>,
): AsyncGenerator<Record<string, unknown>> {
  let buffer = '';
  for await (const chunk of body) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data.length === 0 || data === '[DONE]') continue;
      try {
        yield JSON.parse(data) as Record<string, unknown>;
      } catch {
        // ignore malformed keep-alive fragments
      }
    }
  }
}
