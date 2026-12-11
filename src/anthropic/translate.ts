type AnyRecord = Record<string, unknown>;

function asRecord(value: unknown): AnyRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as AnyRecord)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function textFrom(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((block) => (asRecord(block).type === 'text' ? String(asRecord(block).text ?? '') : ''))
      .join('');
  }
  return '';
}

function safeJson(text: unknown): unknown {
  if (typeof text !== 'string') return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * Anthropic Messages request -> OpenAI chat completions request.
 * Handles system prompts, text/image content, tool_use and tool_result blocks.
 */
export function translateAnthropicRequest(body: AnyRecord, model: string): AnyRecord {
  const messages: AnyRecord[] = [];
  const systemText = textFrom(body.system);
  if (systemText) messages.push({ role: 'system', content: systemText });

  for (const raw of asArray(body.messages)) {
    const message = asRecord(raw);
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = message.content;

    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const parts: AnyRecord[] = [];
    const toolResults: AnyRecord[] = [];
    const toolCalls: AnyRecord[] = [];

    for (const blockRaw of content) {
      const block = asRecord(blockRaw);
      switch (block.type) {
        case 'text':
          parts.push({ type: 'text', text: String(block.text ?? '') });
          break;
        case 'image': {
          const source = asRecord(block.source);
          if (source.type === 'base64') {
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${source.media_type};base64,${String(source.data)}` },
            });
          }
          break;
        }
        case 'tool_use':
          toolCalls.push({
            id: block.id ?? `toolu_${toolCalls.length}`,
            type: 'function',
            function: {
              name: block.name ?? 'tool',
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
          break;
        case 'tool_result': {
          const resultContent = block.content;
          toolResults.push({
            role: 'tool',
            tool_call_id: block.tool_use_id ?? '',
            content:
              typeof resultContent === 'string'
                ? resultContent
                : JSON.stringify(resultContent ?? ''),
          });
          break;
        }
        default:
          break;
      }
    }

    if (role === 'assistant') {
      const text = parts.map((part) => String(part.text ?? '')).join('');
      const assistant: AnyRecord = { role: 'assistant', content: text.length > 0 ? text : null };
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
      if (assistant.content !== null || toolCalls.length > 0) messages.push(assistant);
    } else {
      const hasImage = parts.some((part) => part.type === 'image_url');
      if (parts.length > 0) {
        messages.push({
          role: 'user',
          content: hasImage ? parts : parts.map((part) => String(part.text ?? '')).join(''),
        });
      }
      messages.push(...toolResults);
    }
  }

  const out: AnyRecord = { model, messages };
  if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences)) out.stop = body.stop_sequences;
  if (body.stream === true) out.stream = true;

  if (Array.isArray(body.tools)) {
    out.tools = body.tools.map((toolRaw) => {
      const tool = asRecord(toolRaw);
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.input_schema ?? { type: 'object', properties: {} },
        },
      };
    });
  }

  const toolChoice = asRecord(body.tool_choice);
  if (toolChoice.type === 'auto') out.tool_choice = 'auto';
  else if (toolChoice.type === 'any') out.tool_choice = 'required';
  else if (toolChoice.type === 'tool' && toolChoice.name) {
    out.tool_choice = { type: 'function', function: { name: toolChoice.name } };
  }

  return out;
}

export function mapStopReason(reason: unknown): string {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    default:
      return 'end_turn';
  }
}

/** OpenAI chat completion response -> Anthropic Messages response. */
export function translateAnthropicResponse(openai: AnyRecord, requestedModel: string): AnyRecord {
  const choice = asRecord(asArray(openai.choices)[0]);
  const message = asRecord(choice.message);
  const content: AnyRecord[] = [];

  if (typeof message.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: message.content });
  }
  for (const callRaw of asArray(message.tool_calls)) {
    const call = asRecord(callRaw);
    const fn = asRecord(call.function);
    content.push({
      type: 'tool_use',
      id: call.id ?? `toolu_${content.length}`,
      name: fn.name ?? 'tool',
      input: safeJson(fn.arguments),
    });
  }
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const usage = asRecord(openai.usage);
  return {
    id: openai.id ?? `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content,
    stop_reason: mapStopReason(choice.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  };
}

type Emit = (event: string, data: AnyRecord) => void;

/**
 * Translates an OpenAI SSE stream into the Anthropic Messages event sequence
 * (message_start, content_block_*, message_delta, message_stop).
 */
export class AnthropicStreamTranslator {
  private messageStarted = false;
  private blockIndex = -1;
  private blockType: 'text' | 'tool' | null = null;
  private toolIndex: number | null = null;
  private inputTokens = 0;
  private outputTokens = 0;
  private finishReason: unknown;

  constructor(private readonly emit: Emit) {}

  onOpenAiChunk(chunk: AnyRecord): void {
    if (!this.messageStarted) {
      const usage = asRecord(chunk.usage);
      this.inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
      this.emit('message_start', {
        type: 'message_start',
        message: {
          id: chunk.id ?? `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          model: chunk.model ?? '',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: this.inputTokens, output_tokens: 0 },
        },
      });
      this.messageStarted = true;
    }

    const choice = asRecord(asArray(chunk.choices)[0]);
    if (Object.keys(choice).length === 0) {
      this.trackUsage(chunk);
      return;
    }

    const delta = asRecord(choice.delta);
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this.ensureTextBlock();
      this.emit('content_block_delta', {
        type: 'content_block_delta',
        index: this.blockIndex,
        delta: { type: 'text_delta', text: delta.content },
      });
    }

    for (const callRaw of asArray(delta.tool_calls)) {
      const call = asRecord(callRaw);
      const index = typeof call.index === 'number' ? call.index : 0;
      const fn = asRecord(call.function);
      if (this.blockType !== 'tool' || this.toolIndex !== index) {
        this.closeBlock();
        this.blockIndex += 1;
        this.blockType = 'tool';
        this.toolIndex = index;
        this.emit('content_block_start', {
          type: 'content_block_start',
          index: this.blockIndex,
          content_block: {
            type: 'tool_use',
            id: call.id ?? `toolu_${index}`,
            name: fn.name ?? '',
            input: {},
          },
        });
      }
      if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
        this.emit('content_block_delta', {
          type: 'content_block_delta',
          index: this.blockIndex,
          delta: { type: 'input_json_delta', partial_json: fn.arguments },
        });
      }
    }

    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      this.finishReason = choice.finish_reason;
    }
    this.trackUsage(chunk);
  }

  finish(): void {
    if (!this.messageStarted) {
      this.emit('message_start', {
        type: 'message_start',
        message: {
          id: `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          model: '',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      });
      this.messageStarted = true;
    }
    this.closeBlock();
    this.emit('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: mapStopReason(this.finishReason), stop_sequence: null },
      usage: { output_tokens: this.outputTokens },
    });
    this.emit('message_stop', { type: 'message_stop' });
  }

  private trackUsage(chunk: AnyRecord): void {
    const usage = asRecord(chunk.usage);
    if (typeof usage.prompt_tokens === 'number') this.inputTokens = usage.prompt_tokens;
    if (typeof usage.completion_tokens === 'number') this.outputTokens = usage.completion_tokens;
  }

  private ensureTextBlock(): void {
    if (this.blockType === 'text') return;
    this.closeBlock();
    this.blockIndex += 1;
    this.blockType = 'text';
    this.emit('content_block_start', {
      type: 'content_block_start',
      index: this.blockIndex,
      content_block: { type: 'text', text: '' },
    });
  }

  private closeBlock(): void {
    if (this.blockType === null) return;
    this.emit('content_block_stop', { type: 'content_block_stop', index: this.blockIndex });
    this.blockType = null;
    this.toolIndex = null;
  }
}
