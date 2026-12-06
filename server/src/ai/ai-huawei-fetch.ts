import { AI_RESPONSE_BYTES, ModelResponseLimit, parseUniqueJson, readModelJson } from './ai-json.js';

export const HUAWEI_CHAT_ENDPOINT = 'https://api.modelarts-maas.com/openai/v1/chat/completions';

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function messagesOf(body: Json): Json[] {
  const messages: Json[] = [];
  const instructions = text(body.instructions);
  if (instructions) messages.push({ role: 'system', content: instructions });
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
    return messages;
  }
  for (const raw of array(body.input)) {
    const item = record(raw);
    if (!item) continue;
    const content = array(item.content).flatMap(part => {
      const value = record(part);
      return value?.type === 'input_text' || value?.type === 'output_text' ? [text(value.text) ?? ''] : [];
    }).join('\n');
    if (content) messages.push({ role: item.role === 'assistant' ? 'assistant' : 'user', content });
  }
  return messages;
}

function chatRequest(body: Json): Json {
  const stream = body.stream === true;
  return {
    model: text(body.model) ?? '',
    messages: messagesOf(body),
    stream,
    ...(stream && { stream_options: { include_usage: true } }),
    ...(count(body.max_output_tokens) !== undefined && { max_tokens: body.max_output_tokens }),
    chat_template_kwargs: { thinking: false },
  };
}

function chatUsage(value: unknown): unknown {
  const usage = record(value);
  if (!usage) return value;
  const input = record(usage.prompt_tokens_details);
  const output = record(usage.completion_tokens_details);
  return {
    input_tokens: usage.prompt_tokens,
    output_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
    input_tokens_details: input ? { cached_tokens: input.cached_tokens } : usage.prompt_tokens_details,
    output_tokens_details: output ? { reasoning_tokens: output.reasoning_tokens } : usage.completion_tokens_details,
  };
}

function responsesBody(model: string | undefined, status: string, content: string, usage: unknown): Json {
  const output = status === 'failed' && !content ? [] : [{
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }],
  }];
  return {
    model, status,
    ...(status === 'incomplete' && { incomplete_details: { reason: 'max_output_tokens' } }),
    output,
    usage: chatUsage(usage),
  };
}

async function chatJson(response: Response): Promise<Response> {
  const payload = record(await readModelJson(response));
  if (!payload) throw new Error('Invalid MaaS JSON response');
  const choice = record(array(payload.choices)[0]) ?? {};
  const message = record(choice.message) ?? {};
  const content = text(message.content) ?? '';
  const finish = text(choice.finish_reason);
  const status = finish === 'stop' ? 'completed' : finish === 'length' ? 'incomplete' : 'failed';
  const body = responsesBody(text(payload.model), status, content, payload.usage);
  return Response.json(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

function chatStream(response: Response): Response {
  if (!response.body) return response;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let usage: unknown;
  let size = 0;
  let buffer = '';
  let model: string | undefined;
  let created = false;
  let content = '';
  let finish: string | undefined;
  let done = false;

  const emit = (controller: TransformStreamDefaultController<Uint8Array>, event: Json) => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  };

  const begin = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (created) return;
    created = true;
    emit(controller, { type: 'response.created', response: { model } });
    emit(controller, { type: 'response.output_item.added', item: { type: 'message', role: 'assistant', id: 'msg_huawei' } });
  };

  const frame = (controller: TransformStreamDefaultController<Uint8Array>, value: string) => {
    const data = value.split(/\r?\n/).filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data || done) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    const event = record(parseUniqueJson(data));
    if (!event || event.error != null) throw new Error('Invalid MaaS stream event');
    const eventModel = text(event.model);
    if (eventModel && model && eventModel !== model) throw new Error('MaaS model changed midstream');
    model ??= eventModel;
    begin(controller);
    const choice = record(array(event.choices)[0]);
    const delta = record(choice?.delta);
    const reasoning = text(delta?.reasoning_content);
    if (reasoning) emit(controller, { type: 'response.reasoning_text.delta', item_id: 'msg_huawei', delta: reasoning });
    const piece = text(delta?.content);
    if (piece) {
      content += piece;
      emit(controller, { type: 'response.output_text.delta', item_id: 'msg_huawei', delta: piece });
    }
    finish = text(choice?.finish_reason) ?? finish;
    usage = event.usage ?? usage;
  };

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > AI_RESPONSE_BYTES) throw new ModelResponseLimit();
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const value of frames) frame(controller, value);
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) frame(controller, buffer);
      if (!done || !finish) throw new Error('MaaS stream ended before completion');
      const status = finish === 'stop' ? 'completed' : finish === 'length' ? 'incomplete' : 'failed';
      const body = responsesBody(model, status, content, usage);
      emit(controller, { type: status === 'completed' ? 'response.completed'
        : status === 'incomplete' ? 'response.incomplete' : 'response.failed', response: body });
    },
  });

  return new Response(response.body.pipeThrough(transform), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
}

export function createHuaweiFetch(upstream: typeof fetch = globalThis.fetch): typeof fetch {
  return async (_input, init) => {
    if (typeof init?.body !== 'string') throw new Error('Missing MaaS request body');
    const request = record(parseUniqueJson(init.body));
    if (!request) throw new Error('Invalid MaaS request body');
    const chat = chatRequest(request);
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json');
    const response = await upstream(HUAWEI_CHAT_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify(chat),
      signal: init?.signal ?? undefined,
      redirect: 'error',
    });
    if (!response.ok) return response;
    const streaming = chat.stream === true &&
      response.headers.get('content-type')?.split(';')[0] === 'text/event-stream';
    return streaming ? chatStream(response) : chatJson(response);
  };
}
